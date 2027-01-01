import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as CheckBox from 'resource:///org/gnome/shell/ui/checkBox.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { registerClass } from '../../common/gjs.js';
import { ClipboardHistory } from '../../common/settings.js';

interface ClearStep {
	armedAt: number;
	justArmed: boolean;
	history: ClipboardHistory | null;
}

/** Milliseconds. The event time, so a busy frame cannot turn a double click into a clear. */
function pressTime(event?: Clutter.Event | null): number {
	const time = (event ?? Clutter.get_current_event())?.get_time();
	if (time) return time;
	return Math.floor(GLib.get_monotonic_time() / 1000);
}

/** The second press of a double click is still the press that armed, so it must not clear. */
function stepClear(armedAt: number, pinnedToo: boolean, now: number): ClearStep {
	if (armedAt === 0) return { armedAt: now, justArmed: true, history: null };

	const withinDoubleClick = now - armedAt < Clutter.Settings.get_default().double_click_time;
	if (withinDoubleClick) return { armedAt, justArmed: false, history: null };

	return {
		armedAt: 0,
		justArmed: false,
		history: pinnedToo ? ClipboardHistory.Clear : ClipboardHistory.KeepPinnedAndTagged,
	};
}

@registerClass({
	Signals: {
		'clear-history': { param_types: [GObject.TYPE_INT] },
	},
})
export class ClearHistoryControl extends St.BoxLayout {
	private readonly _checkbox: CheckBox.CheckBox;
	private readonly _button: St.Button;
	private _armedAt = 0;

	constructor(buttonStyle: string) {
		super({
			style_class: 'dialog-clear-box',
			x_expand: true,
			x_align: Clutter.ActorAlign.END,
			y_align: Clutter.ActorAlign.CENTER,
		});

		this._checkbox = new CheckBox.CheckBox(_('Pinned too'));
		this._checkbox.visible = false;
		this._checkbox.y_align = Clutter.ActorAlign.CENTER;
		this.add_child(this._checkbox);

		this._button = new St.Button({
			style_class: buttonStyle,
			label: _('Clear'),
			can_focus: true,
			y_align: Clutter.ActorAlign.CENTER,
		});
		this._button.connect('clicked', () => this._pressed());
		this.add_child(this._button);
	}

	/** Returns whether a confirmation was showing. */
	disarm(): boolean {
		if (this._armedAt === 0) return false;

		const checkboxFocused = this._checkbox.has_key_focus();
		this._armedAt = 0;
		this._showArmed(false);
		if (checkboxFocused) this._button.grab_key_focus();
		return true;
	}

	private _pressed() {
		const step = stepClear(this._armedAt, this._checkbox.checked, pressTime());
		this._armedAt = step.armedAt;
		if (step.justArmed) {
			this._showArmed(true);
			return;
		}
		if (step.history === null) return;

		this._showArmed(false);
		this.emit('clear-history', step.history);
	}

	private _showArmed(armed: boolean) {
		const text = armed ? _('Confirm') : _('Clear');
		this._button.set_label(text);
		if (armed) this._button.add_style_class_name('confirm');
		else this._button.remove_style_class_name('confirm');
		this._checkbox.checked = false;
		this._checkbox.visible = armed;
	}
}

@registerClass({
	Signals: {
		'clear-history': { param_types: [GObject.TYPE_INT] },
	},
})
export class ClearHistoryMenuItem extends PopupMenu.PopupMenuItem {
	private readonly _checkbox: CheckBox.CheckBox;
	private _armedAt = 0;

	constructor() {
		super(_('Clear History'));

		this._checkbox = new CheckBox.CheckBox(_('Pinned too'));
		this._checkbox.visible = false;
		this._checkbox.y_align = Clutter.ActorAlign.CENTER;
		this._checkbox.x_expand = true;
		this._checkbox.x_align = Clutter.ActorAlign.END;
		this.add_child(this._checkbox);

		this._checkbox.connect('key-press-event', (_actor: St.Widget, event: Clutter.Event) =>
			this._onCheckboxKey(event),
		);
	}

	disarm(): boolean {
		if (this._armedAt === 0) return false;
		this._armedAt = 0;
		this._showArmed(false);
		return true;
	}

	override activate(event: Clutter.Event): void {
		// The checkbox is a button of its own. Activating the row would also confirm.
		if (this._clickOnCheckbox(event)) return;

		const step = stepClear(this._armedAt, this._checkbox.checked, pressTime(event));
		this._armedAt = step.armedAt;
		if (step.justArmed) {
			this._showArmed(true);
			return;
		}
		if (step.history === null) return;

		this._showArmed(false);
		this.emit('clear-history', step.history);
		super.activate(event);
	}

	override vfunc_key_press_event(event: Clutter.Event): boolean {
		if (!this._checkbox.has_key_focus() && this._checkbox.visible && this._movesToCheckbox(event)) {
			this._checkbox.grab_key_focus();
			return Clutter.EVENT_STOP;
		}

		return super.vfunc_key_press_event(event);
	}

	private _onCheckboxKey(event: Clutter.Event): boolean {
		const symbol = event.get_key_symbol();
		const shift = event.has_shift_modifier();
		if (
			symbol === Clutter.KEY_Left ||
			symbol === Clutter.KEY_ISO_Left_Tab ||
			(symbol === Clutter.KEY_Tab && shift)
		) {
			this.grab_key_focus();
			return Clutter.EVENT_STOP;
		}

		if (symbol === Clutter.KEY_Up || symbol === Clutter.KEY_Down || symbol === Clutter.KEY_Tab) {
			return super.vfunc_key_press_event(event);
		}

		return Clutter.EVENT_PROPAGATE;
	}

	private _movesToCheckbox(event: Clutter.Event): boolean {
		const symbol = event.get_key_symbol();
		return symbol === Clutter.KEY_Right || (symbol === Clutter.KEY_Tab && !event.has_shift_modifier());
	}

	private _clickOnCheckbox(event: Clutter.Event | null): boolean {
		if (!event || !this._checkbox.visible) return false;

		const type = event.type();
		if (type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE) return false;

		const [x, y] = event.get_coords();
		return this._checkbox.get_transformed_extents().contains_point(new Graphene.Point({ x, y }));
	}

	private _showArmed(armed: boolean) {
		this._checkbox.checked = false;
		this._checkbox.visible = armed;
		this.label.text = armed ? _('Confirm') : _('Clear History');
	}
}
