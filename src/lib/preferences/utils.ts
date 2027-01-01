import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { registerClass } from '../common/gjs.js';
import { Icon } from '../common/icons.js';
import { KeysWithValue, SettingsKeys, TypedSettings } from '../common/settings.js';

Gio._promisify(Adw.AlertDialog.prototype, 'choose');

/** Asks to confirm an action. Closing the dialog, for example with Escape, cancels the action. */
export async function confirmAction(
	window: Adw.PreferencesWindow,
	heading: string,
	body: string,
	label: string,
	appearance: Adw.ResponseAppearance = Adw.ResponseAppearance.DESTRUCTIVE,
): Promise<boolean> {
	const dialog = new Adw.AlertDialog({ heading, body, close_response: 'cancel', default_response: 'cancel' });
	dialog.add_response('cancel', _('Cancel'));
	dialog.add_response('confirm', label);
	dialog.set_response_appearance('confirm', appearance);

	return (await dialog.choose(window, null)) === 'confirm';
}

@registerClass({
	Properties: {
		listbox: GObject.ParamSpec.object('listbox', null, null, GObject.ParamFlags.READABLE, Gtk.ListBox),
	},
})
export class NestedListBox extends Adw.PreferencesRow {
	private readonly _listbox: Gtk.ListBox;

	constructor() {
		super({
			css_classes: ['nested-list-row'],
			focusable: false,
			activatable: false,
		});

		this._listbox = new Gtk.ListBox({
			css_classes: ['boxed-list', 'nested-list'],
			selection_mode: Gtk.SelectionMode.NONE,
		});
		this.child = this._listbox;

		this._listbox.connect('keynav-failed', this.keynav_failed_cb.bind(this));
	}

	get listbox() {
		return this._listbox;
	}

	private keynav_failed_cb(_widget: Gtk.Widget, direction: Gtk.DirectionType): boolean {
		if (direction !== Gtk.DirectionType.UP && direction !== Gtk.DirectionType.DOWN) return false;

		const dir = direction === Gtk.DirectionType.UP ? Gtk.DirectionType.TAB_BACKWARD : Gtk.DirectionType.TAB_FORWARD;
		return this.root!.child_focus(dir);
	}
}

/** The spin rows by key. A row can have a value that is not written yet. */
const spinRows = new Map<string, { row: Adw.SpinRow; write: () => void }>();

/** Binds a spin row. Every change rebuilds the items in the shell, so this only writes the last step. */
export function bind_spin<T, TEnum extends { [K in KeysWithValue<T, 'enum'> | KeysWithValue<T, 'flags'>]: unknown }>(
	settings: TypedSettings<T, TEnum>,
	key: KeysWithValue<T, 'int'>,
	row: Adw.SpinRow,
) {
	let timer = 0;

	function write() {
		if (timer) GLib.source_remove(timer);
		timer = 0;
		if (row.value !== settings.get_int(key)) settings.set_int(key, row.value);
	}

	settings.bind(key, row, 'value', Gio.SettingsBindFlags.GET);
	row.connect('notify::value', () => {
		if (timer) GLib.source_remove(timer);
		timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
			timer = 0;
			write();
			return GLib.SOURCE_REMOVE;
		});
	});
	spinRows.set(key, { row, write });
}

/** Writes the spin rows that are still waiting. Call this before the window closes. */
export function writeSpinRows() {
	spinRows.forEach(({ write }) => write());
	spinRows.clear();
}

interface Row {
	add_suffix(child: Gtk.Widget): void;
}

export function makeResettable<
	TRow extends Row,
	T,
	TEnum extends { [K in KeysWithValue<T, 'enum'> | KeysWithValue<T, 'flags'>]: unknown },
>(row: TRow, settings: TypedSettings<T, TEnum>, ...keys: SettingsKeys<T>[]): TRow {
	const defaultValues = keys.map((key) => settings.get_default_value(key));
	if (defaultValues.some((value) => value === null)) return row;

	function isDefault() {
		return keys.every((key, i) => {
			const spin = spinRows.get(key)?.row;
			return spin ? spin.value === defaultValues[i]!.unpack() : settings.get_value(key).equal(defaultValues[i]!);
		});
	}

	const separator = new Gtk.Separator({
		orientation: Gtk.Orientation.VERTICAL,
		margin_top: 9,
		margin_bottom: 9,
		margin_start: 6,
	});
	row.add_suffix(separator);

	if (row instanceof Adw.ExpanderRow) {
		separator.margin_start = 0;
		separator.margin_end = 6;
	}

	const resetButton = new Gtk.Button({
		icon_name: Icon.Undo,
		valign: Gtk.Align.CENTER,
		css_classes: ['flat'],
		sensitive: !isDefault(),
	});
	row.add_suffix(resetButton);

	resetButton.connect('clicked', () => {
		keys.forEach((key, i) => {
			settings.reset(key);
			// The setting does not change if the value of the row was not written yet
			spinRows.get(key)?.row.set_value(defaultValues[i]!.unpack() as number);
		});
	});

	for (const key of keys) {
		settings.connect(`changed::${key}`, () => (resetButton.sensitive = !isDefault()));
		spinRows.get(key)?.row.connect('notify::value', () => (resetButton.sensitive = !isDefault()));
	}

	return row;
}
