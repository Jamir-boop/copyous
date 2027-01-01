import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import type CopyousExtension from '../../extension.js';
import { instanceofAction, instanceofActionSubmenu, loadConfig } from '../common/actions.js';
import { getActionsConfigPath } from '../common/constants.js';
import { registerClass } from '../common/gjs.js';
import type { SignalMethods } from '../common/gjs.js';

export const Shortcut = {
	Open: 'open-clipboard-dialog-shortcut',
	Incognito: 'toggle-incognito-mode-shortcut',

	Pin: 'pin-item-shortcut',
	Delete: 'delete-item-shortcut',
	Edit: 'edit-item-shortcut',
	EditTitle: 'edit-title-shortcut',
	Menu: 'open-menu-shortcut',
	TogglePinnedSearch: 'toggle-pinned-search-shortcut',
} as const;

export type Shortcut = (typeof Shortcut)[keyof typeof Shortcut];

/** The shortcuts that the dialog and its items look up, in this order */
const DIALOG_SHORTCUTS = [
	Shortcut.Pin,
	Shortcut.Delete,
	Shortcut.Edit,
	Shortcut.EditTitle,
	Shortcut.Menu,
	Shortcut.TogglePinnedSearch,
] as const;

const ShortcutManagerSignals = {
	'open-clipboard-dialog': {},
	'toggle-incognito-mode': {},
} as const;

@registerClass({
	Properties: {
		shift: GObject.ParamSpec.boolean('shift', null, null, GObject.ParamFlags.READABLE, false),
	},
	Signals: ShortcutManagerSignals,
})
export class ShortcutManager extends GObject.Object {
	declare emit: SignalMethods<this, typeof ShortcutManagerSignals>['emit'];

	private _actor: Clutter.Actor | null;

	private _actions: { [shortcut in string]: string } = {};
	private _shiftL: boolean = false;
	private _shiftR: boolean = false;

	private _monitor: Gio.FileMonitor;

	constructor(
		private ext: CopyousExtension,
		actor: Clutter.Actor,
	) {
		super();

		this.registerGlobalShortcut(Shortcut.Open, 'open-clipboard-dialog');
		this.registerGlobalShortcut(Shortcut.Incognito, 'toggle-incognito-mode');

		this._actor = actor;
		actor.connectObject(
			'key-press-event',
			this.keyPressEvent.bind(this),
			'key-release-event',
			this.keyReleaseEvent.bind(this),
			'hide',
			this.hideEvent.bind(this),
			'destroy',
			() => (this._actor = null),
			this,
		);

		this._monitor = getActionsConfigPath(ext).monitor(Gio.FileMonitorFlags.NONE, null);
		this._monitor.connectObject(
			'changed',
			async (_source: unknown, _file: unknown, _otherFile: unknown, eventType: Gio.FileMonitorEvent) => {
				if (eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT) {
					await this.updateActions();
				}
			},
			this,
		);
		this.updateActions(true).catch(() => {});
	}

	private registerGlobalShortcut(key: Shortcut, signal: keyof typeof ShortcutManagerSignals) {
		Main.wm.addKeybinding(
			key,
			this.ext.settings as Gio.Settings,
			Meta.KeyBindingFlags.NONE,
			Shell.ActionMode.ALL,
			() => this.emit(signal),
		);
	}

	private unregisterGlobalShortcut(key: Shortcut) {
		Main.wm.removeKeybinding(key);
	}

	private keyPressEvent(_actor: Clutter.Actor, event: Clutter.Event) {
		const key = event.get_key_symbol();
		if (key === Clutter.KEY_Shift_L) {
			this.setShift(true, this._shiftR);
		} else if (key === Clutter.KEY_Shift_R) {
			this.setShift(this._shiftL, true);
		}
	}

	private keyReleaseEvent(_actor: Clutter.Actor, event: Clutter.Event) {
		const key = event.get_key_symbol();
		if (key === Clutter.KEY_Shift_L) {
			this.setShift(false, this._shiftR);
		} else if (key === Clutter.KEY_Shift_R) {
			this.setShift(this._shiftL, false);
		}
	}

	private hideEvent(_actor: Clutter.Actor) {
		this.setShift(false, false);
	}

	// Every item listens to this property, so only notify when it changes
	private setShift(left: boolean, right: boolean) {
		const previous = this.shift;
		this._shiftL = left;
		this._shiftR = right;
		if (this.shift !== previous) this.notify('shift');
	}

	private async updateActions(save: boolean = false) {
		this._actions = {};

		const actions = await loadConfig(this.ext, save);
		for (const action of actions.actions) {
			if (instanceofActionSubmenu(action)) {
				for (const subAction of action.actions) {
					for (const shortcut of subAction.shortcut ?? []) {
						this._actions[shortcut] = subAction.id;
					}
				}
			} else if (instanceofAction(action)) {
				for (const shortcut of action.shortcut ?? []) {
					this._actions[shortcut] = action.id;
				}
			}
		}
	}

	get shift(): boolean {
		return this._shiftL || this._shiftR;
	}

	public getShortcutForKeyBinding(keyval: number, mask: Clutter.ModifierType): Shortcut | null {
		const accelerator = ShortcutManager.acceleratorName(mask, keyval);
		return DIALOG_SHORTCUTS.find((key) => this.ext.settings.get_strv(key).includes(accelerator)) ?? null;
	}

	public getActionForKeyBinding(keyval: number, mask: Clutter.ModifierType): string | null {
		const accelerator = ShortcutManager.acceleratorName(mask, keyval);
		return this._actions[accelerator] ?? null;
	}

	public destroy(): void {
		this.unregisterGlobalShortcut(Shortcut.Open);
		this.unregisterGlobalShortcut(Shortcut.Incognito);

		this._actor?.disconnectObject(this);
		this._monitor?.disconnectObject(this);
		this._monitor.cancel();
	}

	private static acceleratorName(mask: Clutter.ModifierType, keyval: number): string {
		const accelerator = Meta.accelerator_name(mask, keyval);
		return accelerator.replace(/Alt_[LR]|ISO_Level3_Shift$/g, 'Alt');
	}
}
