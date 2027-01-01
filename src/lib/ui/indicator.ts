import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { gettext as _, ngettext } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as animationUtils from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import type CopyousExtension from '../../extension.js';
import { Color } from '../common/color.js';
import { ItemType } from '../common/constants.js';
import { registerClass } from '../common/gjs.js';
import { Icon, loadIcon } from '../common/icons.js';
import { IndicatorDisplay } from '../common/settings.js';
import { ClipboardEntry } from '../database/database.js';
import { VERSION } from '../misc/compatibility.js';
import { ClearHistoryMenuItem } from './components/clearHistory.js';

/** Long text is cut before it reaches the panel, which would lay it out character by character */
const MAX_LABEL_LENGTH = 200;

@registerClass({
	Signals: {
		'open-dialog': {},
		'clear-history': {
			param_types: [GObject.TYPE_INT],
		},
	},
})
export class ClipboardIndicator extends PanelMenu.Button {
	declare menu: PopupMenu.PopupMenu;
	private readonly _box: St.BoxLayout;
	private readonly _icon: St.Icon;
	private readonly _incognitoSwitch: PopupMenu.PopupSwitchMenuItem;
	private readonly _clearItem: ClearHistoryMenuItem;
	private _previewWidget?: St.Widget;

	constructor(private ext: CopyousExtension) {
		super(0.5, ext.metadata.name, false);
		this.configurePanelMenuClickGesture();

		this._box = new St.BoxLayout({
			style_class: 'copyous-indicator-box',
			orientation: Clutter.Orientation.HORIZONTAL,
		});
		this.add_child(this._box);

		this._icon = new St.Icon({
			gicon: loadIcon(ext, Icon.Clipboard),
			style_class: 'system-status-icon',
		});
		this._box.add_child(this._icon);

		this._incognitoSwitch = new PopupMenu.PopupSwitchMenuItem(_('Incognito Mode'), false);
		this.menu.addMenuItem(this._incognitoSwitch);
		this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
		this._clearItem = new ClearHistoryMenuItem();
		this.menu.addMenuItem(this._clearItem);
		this._clearItem.connect('clear-history', (_item, history: number) => this.emit('clear-history', history));
		this.menu.connect('open-state-changed', (_menu, open: boolean) => {
			if (!open) this._clearItem.disarm();
		});
		this.menu.addAction(_('Settings'), () => ext.openPreferences());

		// Add to panel
		Main.panel.addToStatusArea(ext.uuid, this, 1, 'right');

		// Bind properties
		this.ext.settings.connectObject('changed::indicator-display', this.updateSettings.bind(this), this);
		this._incognitoSwitch.connect('notify::state', () => {
			this._icon.gicon = loadIcon(
				this.ext,
				this._incognitoSwitch.state ? Icon.ClipboardDisabled : Icon.Clipboard,
			);
		});
		this.ext.settings.bind('incognito', this._incognitoSwitch, 'state', Gio.SettingsBindFlags.DEFAULT);

		this.updateSettings();
	}

	private configurePanelMenuClickGesture() {
		if (VERSION < 50) return;

		this._clickGesture.set_required_button(Clutter.BUTTON_SECONDARY);
	}

	private set previewWidget(widget: St.Widget) {
		this._previewWidget?.destroy();
		this._previewWidget = widget;
		this._box.add_child(widget);
		this.updateSettings();
	}

	private updateSettings() {
		const indicatorDisplay = this.ext.settings.get_enum('indicator-display');
		const showContentIndicator =
			indicatorDisplay === IndicatorDisplay.ClipboardContentOnly ||
			indicatorDisplay === IndicatorDisplay.IconAndClipboardContent;
		const showIconIndicator =
			indicatorDisplay === IndicatorDisplay.IconOnly ||
			indicatorDisplay === IndicatorDisplay.IconAndClipboardContent ||
			(showContentIndicator && !this._previewWidget);

		this.visible = indicatorDisplay !== IndicatorDisplay.Hidden;
		this._icon.visible = showIconIndicator;
		if (this._previewWidget) this._previewWidget.visible = showContentIndicator;
	}

	toggleIncognito() {
		this._incognitoSwitch.toggle();
	}

	animate() {
		if (this._icon.visible && this.ext.settings.get_boolean('wiggle-indicator')) {
			animationUtils.wiggle(this._icon, { offset: 2, duration: 65, wiggleCount: 3 });
		}
	}

	showEntry(entry: ClipboardEntry) {
		switch (entry.type) {
			case ItemType.Text:
			case ItemType.Code:
			case ItemType.Link:
			case ItemType.Character:
				this.showText(entry.content);
				break;
			case ItemType.Image:
				this.showImageFile(Gio.File.new_for_uri(entry.content));
				break;
			case ItemType.File: {
				let name: string | null;
				try {
					name = Gio.File.new_for_uri(entry.content).get_basename();
				} catch {
					// The name is not valid UTF-8
					name = GLib.path_get_basename(entry.content);
				}
				this.showText(name ?? '', true);
				break;
			}
			case ItemType.Files: {
				const n = entry.content.split('\n').length;
				this.showText(ngettext('%d File', '%d Files', n).format(n));
				break;
			}
			case ItemType.Color: {
				const color = Color.parse(entry.content.trim())?.hex();
				if (!color) return;

				const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 32, 32);
				pixbuf.fill(parseInt(color.toString().padEnd(9, 'f').replace('#', '0x')));
				const [, buffer] = pixbuf.save_to_bufferv('png', null, null);
				this.showImageBytes(buffer);
				break;
			}
		}
	}

	showText(text: string, start: boolean = false) {
		const label = new St.Label({
			style_class: 'indicator-label',
			y_align: Clutter.ActorAlign.CENTER,
			text: text.split('\n', 1)[0]!.slice(0, MAX_LABEL_LENGTH),
		});
		label.clutter_text.ellipsize = start ? Pango.EllipsizeMode.START : Pango.EllipsizeMode.END;
		this.previewWidget = label;
	}

	showImageFile(file: Gio.File) {
		if (!file.query_exists(null)) return;
		this.previewWidget = new St.Icon({
			style_class: 'system-status-icon',
			gicon: Gio.FileIcon.new(file),
			y_align: Clutter.ActorAlign.CENTER,
		});
	}

	showImageBytes(bytes: Uint8Array) {
		this.previewWidget = new St.Icon({
			style_class: 'system-status-icon',
			gicon: Gio.BytesIcon.new(bytes),
			y_align: Clutter.ActorAlign.CENTER,
		});
	}

	override vfunc_button_press_event(event: Clutter.Event): boolean {
		if (event.get_button() === Clutter.BUTTON_PRIMARY) {
			this.emit('open-dialog');
			return Clutter.EVENT_STOP;
		}

		if (event.get_button() === Clutter.BUTTON_MIDDLE) {
			this.ext.openPreferences();
			return Clutter.EVENT_STOP;
		}

		return Clutter.EVENT_PROPAGATE;
	}

	override vfunc_touch_event(event: Clutter.Event): boolean {
		if (event.type() === Clutter.EventType.TOUCH_BEGIN) {
			this.emit('open-dialog');
			return Clutter.EVENT_STOP;
		}

		return Clutter.EVENT_PROPAGATE;
	}

	override destroy() {
		// The binding would otherwise keep writing to the destroyed switch
		Gio.Settings.unbind(this._incognitoSwitch, 'state');
		this.ext.settings.disconnectObject(this);

		super.destroy();
	}
}
