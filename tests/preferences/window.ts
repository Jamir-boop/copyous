/**
 * Checks of the settings window, started by tests/shell/preferences.ts with its own home folder.
 * Usage: gjs -m window.js EXTENSION_UUID
 */
import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

import type { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { exit, gc, programArgs } from 'system';

import type { Action, ActionConfig, ActionSubmenu, CommandAction } from '../../src/lib/common/actions.js';

const UUID = programArgs[0]!;
const CONFIG_DIR = Gio.File.new_build_filenamev([GLib.get_user_config_dir(), UUID]);
const ACTIONS_FILE = CONFIG_DIR.get_child('actions.json');

interface PrefsExtension {
	stateObj: ExtensionPreferences;
}

type PrefsDialogClass = new (extension: PrefsExtension) => Adw.PreferencesWindow;
type WidgetClass<T extends Gtk.Widget> = abstract new (...args: never[]) => T;

let extension: PrefsExtension;
let PrefsDialog: PrefsDialogClass;
let settings: Gio.Settings;

/** Every actions.json that the settings window wrote */
const writes: ActionConfig[] = [];

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
			resolve();
			return GLib.SOURCE_REMOVE;
		});
	});

async function waitFor<T>(find: () => T | null | undefined | false, message: string): Promise<T> {
	for (let i = 0; i < 100; i++) {
		const result = find();
		if (result) return result;

		// eslint-disable-next-line no-await-in-loop
		await sleep(30);
	}

	throw new Error(`Timed out: ${message}`);
}

function expectEqual(name: string, actual: unknown, expected: unknown) {
	const [actualJson, expectedJson] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (actualJson !== expectedJson) throw new Error(`${name}: expected ${expectedJson}, but got ${actualJson}`);
}

// Widgets

function* descendants(widget: Gtk.Widget): Iterable<Gtk.Widget> {
	for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
		yield child;
		yield* descendants(child);
	}
}

function findAll<T extends Gtk.Widget>(root: Gtk.Widget, type: WidgetClass<T>, matches?: (widget: T) => boolean): T[] {
	return [...descendants(root)].filter((w): w is T => w instanceof type && (!matches || matches(w)));
}

function find<T extends Gtk.Widget>(root: Gtk.Widget, type: WidgetClass<T>, matches?: (widget: T) => boolean): T {
	const widget = findAll(root, type, matches)[0];
	if (!widget) throw new Error(`No ${type.name} found with ${matches}`);
	return widget;
}

function findRow<T extends Adw.PreferencesRow>(root: Gtk.Widget, type: WidgetClass<T>, title: string): T {
	const row = findAll(root, type, (r) => r.title === title && r.get_mapped())[0];
	if (!row) throw new Error(`No visible ${type.name} '${title}' found`);
	return row;
}

function findActionRow(window: Adw.PreferencesWindow, name: string): Gtk.Widget {
	const label = find(window, Gtk.Label, (l) => l.label === name && l.has_css_class('title') && l.get_mapped());
	return label.get_ancestor(Adw.PreferencesRow.$gtype)!;
}

async function openWindow(page: string, actions?: unknown): Promise<Adw.PreferencesWindow> {
	if (ACTIONS_FILE.query_exists(null)) ACTIONS_FILE.delete(null);
	if (actions) ACTIONS_FILE.replace_contents(JSON.stringify(actions), null, false, 0, null);

	const window = new PrefsDialog(extension);
	settings ??= extension.stateObj.getSettings();
	await new Promise((resolve) => window.connect('loaded', resolve));
	window.present();
	await waitFor(() => window.get_mapped(), 'the window did not open');
	window.visible_page_name = page;
	expectEqual('Page', window.visible_page_name, page);
	await sleep(300);
	writes.length = 0;
	return window;
}

async function closeWindow(window: Adw.PreferencesWindow) {
	window.close();
	await sleep(100);
}

async function openDialog(window: Adw.PreferencesWindow, open: () => void): Promise<Adw.Dialog> {
	open();
	const dialog = await waitFor(() => window.visible_dialog, 'no dialog opened');
	await waitFor(() => dialog.get_mapped(), 'the dialog did not open');
	await sleep(250);
	return dialog;
}

async function closeDialog(window: Adw.PreferencesWindow, dialog: Adw.Dialog, button?: string) {
	if (button) {
		const widget = find(dialog, Gtk.Button, (b) => b.label === button && b.get_mapped());
		if (!widget.get_sensitive()) throw new Error(`The button '${button}' is not sensitive`);
		widget.emit('clicked');
	} else {
		// Same as Escape
		dialog.close();
	}
	await waitFor(() => window.visible_dialog !== dialog, 'the dialog did not close');
	await sleep(50);
}

const openMenuItem = (window: Adw.PreferencesWindow, row: Gtk.Widget, action: string) =>
	openDialog(window, () => find(row, Gtk.MenuButton).activate_action(action, null));

const openAddAction = (window: Adw.PreferencesWindow) => {
	const button = find(window, Gtk.MenuButton, (b) => b.get_child() instanceof Adw.ButtonContent && b.get_mapped());
	return openDialog(window, () => button.activate_action('action-menu.add-action', null));
};

const activate = (row: Gtk.Widget) => (row as Adw.ActionRow).emit('activated');

// Data

function command(id: string, types: string[] | null = null): CommandAction {
	return {
		kind: 'command',
		id,
		name: id,
		pattern: null,
		types: types as CommandAction['types'] & null,
		command: 'cat',
		output: 'ignore',
		shortcut: [],
	};
}

const customConfig = () => ({
	actions: [command('first', ['Text', 'Link']), command('second'), { name: 'menu', actions: [command('nested')] }],
	defaults: { Text: 'first', Link: 'second' },
});

const readActions = () => JSON.parse(new TextDecoder().decode(ACTIONS_FILE.load_contents(null)[1])) as ActionConfig;

function resetSettings() {
	for (const s of [settings, ...settings.list_children().map((name) => settings.get_child(name))]) {
		const keys = s.settings_schema.list_keys().filter((key) => s.get_user_value(key) !== null);
		keys.forEach((key) => s.reset(key));
	}
	settings.set_boolean('disable-hljs-dialog', true);
}

// Tests

const PROFILE_KEYS: [string | null, string][] = [
	[null, 'show-at-pointer'],
	[null, 'clipboard-orientation'],
	[null, 'clipboard-position-vertical'],
	[null, 'clipboard-position-horizontal'],
	[null, 'clipboard-size'],
	[null, 'auto-hide-search'],
	[null, 'item-width'],
	[null, 'item-height'],
	[null, 'dynamic-item-height'],
	[null, 'show-header'],
	[null, 'header-controls-visibility'],
	['file-item', 'file-preview-visibility'],
	['link-item', 'link-preview-orientation'],
];

const DEFAULT_PROFILE = [
	...[false, 'horizontal', 'top', 'fill', 500, false, 250, 170, false, true, 'visible'],
	...['file-preview-or-file-info', 'vertical'],
];

const COMPACT_PROFILE = [
	...[true, 'vertical', 'fill', 'top', 500, true, 300, 100, true, false, 'visible-on-hover'],
	...['file-info', 'horizontal'],
];

const SPIN_ROWS: [string, string, string, string?][] = [
	['general', 'History Length', 'history-length'],
	['general', 'History Time Limit', 'history-time'],
	['customization', 'Width', 'clipboard-size', 'Position'],
	['customization', 'Top', 'clipboard-margin-top', 'Margins'],
	['customization', 'Right', 'clipboard-margin-right', 'Margins'],
	['customization', 'Bottom', 'clipboard-margin-bottom', 'Margins'],
	['customization', 'Left', 'clipboard-margin-left', 'Margins'],
	['customization', 'Item Width', 'item-width'],
	['customization', 'Item Height', 'item-height'],
	['customization', 'Tab Width', 'tab-width'],
];

const tests: Record<string, () => Promise<void>> = {
	async 'every page and dialog opens'() {
		const window = await openWindow('general', customConfig());

		const pages = findAll(window, Adw.PreferencesPage).flatMap((page) => page.name ?? []);
		expectEqual('Pages', pages, ['general', 'customization', 'shortcuts', 'actions']);

		for (const [page, row] of [
			['general', 'Sound'],
			['general', 'Manage App Exclusions'],
			['general', 'Manage Highlight.js'],
			['customization', 'File Exclusions'],
			['customization', 'Link Exclusions'],
			['actions', 'Default Actions'],
		] as const) {
			window.visible_page_name = page;
			await sleep(100);
			findAll(window, Adw.ExpanderRow, (r) => r.get_mapped()).forEach((r) => (r.expanded = true));
			await sleep(100);

			const pageRow = findRow(window, Adw.ActionRow, row);
			if (!pageRow.sensitive) throw new Error(`'${row}' is not sensitive`);
			activate(pageRow);
			const subpage = await waitFor(
				() => findAll(window, Adw.NavigationPage, (p) => p.get_mapped() && p.get_tag() === null).at(-1),
				`the page '${row}' did not open`,
			);
			await sleep(400);

			if (row === 'Manage Highlight.js') {
				await waitFor(() => findAll(subpage, Gtk.FlowBoxChild).length === 192, 'not all languages are shown');
				find(subpage, Gtk.SearchEntry).text = 'BASH';
				const visible = findAll(subpage, Gtk.FlowBoxChild).map((c) => find(c, Adw.ActionRow).title);
				expectEqual('Language search', visible, ['Bash']);
				find(subpage, Gtk.SearchEntry).text = '';
				find(subpage, Gtk.ToggleButton).active = true;
				expectEqual('Installed languages', findAll(subpage, Gtk.FlowBoxChild).length, 1);
				find(subpage, Gtk.ToggleButton).active = false;
				expectEqual('All languages', findAll(subpage, Gtk.FlowBoxChild).length, 192);
			}

			if (row.endsWith('Exclusions')) {
				const app = row === 'Manage App Exclusions';
				const [child, key] = app
					? [settings, 'wmclass-exclusions']
					: row === 'File Exclusions'
						? [settings.get_child('file-item'), 'file-preview-exclusion-patterns']
						: [settings.get_child('link-item'), 'link-preview-exclusion-patterns'];
				const add = find(subpage, Gtk.Button, (b) => b.icon_name === 'list-add-symbolic');

				let dialog = await openDialog(window, () => add.emit('clicked'));
				find(dialog, Adw.EntryRow).text = 'excluded';
				await closeDialog(window, dialog);
				expectEqual(`${row} after Escape`, child.get_strv(key), []);

				dialog = await openDialog(window, () => add.emit('clicked'));
				find(dialog, Adw.EntryRow).text = 'excluded';
				await closeDialog(window, dialog, 'Add');
				expectEqual(`${row} after Add`, child.get_strv(key), ['excluded']);

				find(subpage, Gtk.Button, (b) => b.has_css_class('destructive-action')).emit('clicked');
				expectEqual(`${row} after delete`, child.get_strv(key), []);
			}

			window.pop_subpage();
			await sleep(400);
		}

		const dependencies = find(window, Gtk.MenuButton, (b) => b.icon_name === 'dialog-warning-symbolic');
		for (const action of ['libgda', 'gsound', 'hljs']) {
			const dialog = await openDialog(window, () => dependencies.activate_action(`dependencies.${action}`, null));
			await closeDialog(window, dialog);
		}

		window.visible_page_name = 'shortcuts';
		await sleep(100);
		const shortcut = await openDialog(window, () => findRow(window, Adw.ActionRow, 'Pin Item').activate());
		await closeDialog(window, shortcut);

		await closeWindow(window);
	},

	async 'escape on delete, reset and restore changes nothing'() {
		const config = customConfig();
		const window = await openWindow('actions', config);

		await closeDialog(window, await openMenuItem(window, findActionRow(window, 'first'), 'action.delete'));
		const submenu = findRow(window, Adw.ExpanderRow, 'menu');
		await closeDialog(window, await openMenuItem(window, submenu, 'action.delete'));

		const reset = find(window, Adw.ButtonRow, (r) => r.title === 'Reset Actions');
		await closeDialog(window, await openDialog(window, () => reset.emit('activated')));

		const restore = find(window, Gtk.Label, (l) => l.label === 'Restore Built-In Actions');
		const restoreRow = restore.get_ancestor(Gtk.ListBoxRow.$gtype) as Gtk.ListBoxRow;
		const activateRestore = () => (restoreRow.parent as Gtk.ListBox).emit('row-activated', restoreRow);
		await closeDialog(window, await openDialog(window, activateRestore));

		expectEqual('Writes', writes, []);
		expectEqual('File', readActions(), config);
		await closeWindow(window);
	},

	async 'cancel in the action dialog changes nothing'() {
		const window = await openWindow('actions', customConfig());

		const dialog = await openMenuItem(window, findActionRow(window, 'first'), 'action.edit');
		const types = findRow(dialog, Adw.ActionRow, 'Types');
		const typeList = find(types, Gtk.ListBox);
		typeList.emit('row-activated', typeList.get_row_at_index(1)!);
		findRow(dialog, Adw.EntryRow, 'Name').text = 'changed';
		await closeDialog(window, dialog, 'Cancel');
		expectEqual('Writes after cancel', writes, []);

		// Another edit must not save the canceled types
		await closeDialog(window, await openMenuItem(window, findActionRow(window, 'second'), 'action.edit'), 'Save');
		expectEqual('Action after cancel', readActions().actions[0], customConfig().actions[0]);
		await closeWindow(window);
	},

	async 'changing the kind checks the form again'() {
		const window = await openWindow('actions', customConfig());

		const dialog = await openAddAction(window);
		findRow(dialog, Adw.EntryRow, 'Name').text = 'valid';
		findRow(dialog, Adw.EntryRow, 'Command').text = 'cat';
		const add = find(dialog, Gtk.Button, (b) => b.label === 'Add' && b.get_mapped());
		expectEqual('Valid command', add.sensitive, true);
		for (const [kind, sensitive] of [
			[1, false],
			[2, false],
			[0, true],
		] as const) {
			findRow(dialog, Adw.ComboRow, 'Kind').selected = kind;
			await sleep(50);
			expectEqual(`Kind ${kind} can be added`, add.sensitive, sensitive);
		}
		await closeDialog(window, dialog);
		await closeWindow(window);
	},

	async 'add, edit and delete an action of each kind'() {
		const window = await openWindow('actions', customConfig());
		const start = customConfig();
		const expected: (Action | ActionSubmenu)[] = start.actions;
		let defaults: Record<string, string> = start.defaults;

		const expectWrite = (name: string) => {
			const ids = new Set(expected.flatMap((a) => ('actions' in a ? a.actions : a)).map((a) => a.id));
			defaults = Object.fromEntries(Object.entries(defaults).filter(([, id]) => ids.has(id)));
			expectEqual(`${name}: writes`, writes.length, 1);
			expectEqual(`${name}: file`, readActions(), { actions: expected, defaults });
			writes.length = 0;
		};

		for (const [index, kind] of (['command', 'color', 'qrcode'] as const).entries()) {
			const isColor = kind === 'color';

			// Add
			let dialog = await openAddAction(window);
			findRow(dialog, Adw.ComboRow, 'Kind').selected = index;
			await sleep(100);
			findRow(dialog, Adw.EntryRow, 'Name').text = kind;
			if (kind === 'command') findRow(dialog, Adw.EntryRow, 'Command').text = 'wc';
			await closeDialog(window, dialog, 'Add');

			const { id } = readActions().actions.at(-1) as Action;
			const added = {
				...{ kind, id, name: kind, pattern: null, types: isColor ? ['Color'] : null },
				...(kind === 'command' ? { command: 'wc' } : isColor ? { space: 'rgb' } : {}),
				...{ output: isColor ? 'copy' : 'ignore', shortcut: [] as string[] },
			} as Action & Record<string, unknown>;
			expected.push(added);
			expectWrite(`Add ${kind}`);

			// Edit
			dialog = await openMenuItem(window, findActionRow(window, kind), 'action.edit');
			added.name = findRow(dialog, Adw.EntryRow, 'Name').text = `${kind} edited`;
			added.pattern = findRow(dialog, Adw.EntryRow, 'Regular Expression').text = '^a';
			if (kind === 'command') added['command'] = findRow(dialog, Adw.EntryRow, 'Command').text = 'sort';
			if (isColor) {
				findRow(dialog, Adw.ComboRow, 'Color Space').selected = 1;
				added['space'] = 'hex';
			} else {
				const types = find(findRow(dialog, Adw.ActionRow, 'Types'), Gtk.ListBox);
				types.emit('row-activated', types.get_row_at_index(0)!);
				types.emit('row-activated', types.get_row_at_index(7)!);
				added.types = ['Text', 'Color'];
			}
			if (kind !== 'qrcode') {
				findRow(dialog, Adw.ComboRow, 'Output').selected = isColor ? 1 : 2;
				added.output = 'paste';
			}
			added.shortcut = ['<Control>k'];
			const shortcutRow = findRow(dialog, Adw.ActionRow, 'Shortcut') as Adw.ActionRow & { shortcuts: string[] };
			shortcutRow.shortcuts = added.shortcut;
			await closeDialog(window, dialog, 'Save');
			expectWrite(`Edit ${kind}`);

			// Delete
			dialog = await openMenuItem(window, findActionRow(window, `${kind} edited`), 'action.delete');
			await closeDialog(window, dialog, 'Delete');
			expected.pop();
			expectWrite(`Delete ${kind}`);
		}

		// Deleting a default action also removes the default
		const dialog = await openMenuItem(window, findActionRow(window, 'first'), 'action.delete');
		await closeDialog(window, dialog, 'Delete');
		expected.shift();
		expectWrite('Delete default');

		await closeWindow(window);
	},

	async 'add, edit and delete a submenu'() {
		const window = await openWindow('actions', customConfig());

		const button = find(
			window,
			Gtk.MenuButton,
			(b) => b.get_child() instanceof Adw.ButtonContent && b.get_mapped(),
		);
		let dialog = await openDialog(window, () => button.activate_action('action-menu.add-sub-menu', null));
		findRow(dialog, Adw.EntryRow, 'Name').text = 'submenu';
		await closeDialog(window, dialog, 'Add');
		expectEqual(
			'Add submenu',
			[writes.length, readActions().actions.at(-1)],
			[1, { name: 'submenu', actions: [] }],
		);

		dialog = await openMenuItem(window, findRow(window, Adw.ExpanderRow, 'submenu'), 'action.edit');
		findRow(dialog, Adw.EntryRow, 'Name').text = 'renamed';
		await closeDialog(window, dialog, 'Edit');
		expectEqual('Edit submenu', [writes.length, readActions().actions.at(-1)?.name], [2, 'renamed']);

		const submenu = findRow(window, Adw.ExpanderRow, 'renamed');
		submenu.expanded = true;
		await sleep(300);
		const addAction = find(submenu, Adw.ButtonRow);
		dialog = await openDialog(window, () => addAction.emit('activated'));
		findRow(dialog, Adw.EntryRow, 'Name').text = 'inner';
		findRow(dialog, Adw.EntryRow, 'Command').text = 'cat';
		await closeDialog(window, dialog, 'Add');
		const inner = (readActions().actions.at(-1) as ActionSubmenu).actions.map((a) => a.name);
		expectEqual('Add to submenu', [writes.length, inner], [3, ['inner']]);

		dialog = await openMenuItem(window, submenu, 'action.delete');
		await closeDialog(window, dialog, 'Delete');
		expectEqual('Delete submenu', [writes.length, readActions()], [4, customConfig()]);

		await closeWindow(window);
	},

	async 'default actions'() {
		const window = await openWindow('actions', customConfig());
		activate(findRow(window, Adw.ActionRow, 'Default Actions'));
		await sleep(400);

		// None, first, second, menu › nested
		findRow(window, Adw.ComboRow, 'Text').selected = 3;
		expectEqual('Select', [writes.length, readActions().defaults], [1, { Text: 'nested', Link: 'second' }]);
		findRow(window, Adw.ComboRow, 'Text').selected = 0;
		expectEqual('Select none', [writes.length, readActions().defaults], [2, { Link: 'second' }]);
		await closeWindow(window);
	},

	async 'reset and restore'() {
		let window = await openWindow('actions', customConfig());
		const reset = find(window, Adw.ButtonRow, (r) => r.title === 'Reset Actions');
		await closeDialog(window, await openDialog(window, () => reset.emit('activated')), 'Reset');

		const builtInDefaults = { File: 'paste-as-path', Files: 'paste-as-path', Link: 'open-with-browser' };
		const builtInNames = ['Open', 'Paste as Path', 'Convert', 'QR Code'];
		const names = () => readActions().actions.map((action) => action.name);
		expectEqual('Reset: writes', writes.length, 1);
		expectEqual('Reset: defaults', readActions().defaults, builtInDefaults);
		expectEqual('Reset: actions', names(), builtInNames);

		// An old default must also not come back with the next edit
		await closeDialog(window, await openMenuItem(window, findActionRow(window, 'QR Code'), 'action.edit'), 'Save');
		expectEqual('Edit after reset: defaults', readActions().defaults, builtInDefaults);
		await closeWindow(window);

		window = await openWindow('actions', customConfig());
		const label = find(window, Gtk.Label, (l) => l.label === 'Restore Built-In Actions');
		const row = label.get_ancestor(Gtk.ListBoxRow.$gtype) as Gtk.ListBoxRow;
		const restore = () => (row.parent as Gtk.ListBox).emit('row-activated', row);
		await closeDialog(window, await openDialog(window, restore), 'Restore');
		expectEqual('Restore: writes', writes.length, 1);
		expectEqual('Restore: defaults', readActions().defaults, customConfig().defaults);
		expectEqual('Restore: actions', names(), ['first', 'second', 'menu', ...builtInNames]);
		expectEqual('Restore: button', row.sensitive, false);
		await closeWindow(window);
	},

	async 'malformed actions do not break the page'() {
		const { actions, defaults } = customConfig();
		const nested = { name: 'menu', actions: [{ name: 'bad' }, null, command('nested')] };
		const malformed = [{ name: 'bad' }, null, 'bad', { name: 'bad', actions: null }];
		const window = await openWindow('actions', {
			actions: [...malformed, { ...actions[0], note: 'by hand' }, actions[1], nested],
			defaults,
		});

		await closeDialog(window, await openMenuItem(window, findActionRow(window, 'first'), 'action.edit'), 'Save');
		expectEqual('File', readActions(), {
			actions: [{ ...actions[0], note: 'by hand' }, ...actions.slice(1)],
			defaults,
		});
		await closeWindow(window);
	},

	async 'profiles'() {
		const window = await openWindow('customization');
		const toggles = find(window, Adw.ToggleGroup);

		const child = (name: string | null) => (name ? settings.get_child(name) : settings);
		const values = () => PROFILE_KEYS.map(([name, key]) => child(name).get_value(key).recursiveUnpack() as unknown);
		expectEqual('First profile', toggles.active_name, 'default');

		const starts: Record<string, () => void> = {
			'the default values': () => resetSettings(),
			'a vertical dialog': () => {
				settings.set_enum('clipboard-orientation', 1);
				settings.set_enum('clipboard-position-vertical', 3);
				settings.set_enum('clipboard-position-horizontal', 2);
				settings.set_int('item-width', 400);
			},
			'a horizontal dialog': () => {
				settings.set_enum('clipboard-orientation', 0);
				settings.set_enum('clipboard-position-vertical', 2);
				settings.set_enum('clipboard-position-horizontal', 3);
				settings.get_child('link-item').set_enum('link-preview-orientation', 0);
			},
		};
		for (const [name, start] of Object.entries(starts)) {
			for (const [profile, expected] of Object.entries({ compact: COMPACT_PROFILE, default: DEFAULT_PROFILE })) {
				start();
				toggles.active_name = profile;
				expectEqual(`${profile} from ${name}`, values(), expected);
				expectEqual(`Active profile`, toggles.active_name, profile);
			}
		}

		// The window must also see changes of the item settings after garbage collection
		for (let i = 0; i < 3; i++) {
			gc();
			await sleep(50);
		}
		settings.get_child('file-item').set_enum('file-preview-visibility', 4);
		expectEqual('Profile after a changed value', toggles.active_name, 'custom');
		settings.get_child('file-item').reset('file-preview-visibility');
		expectEqual('Profile after a restored value', toggles.active_name, 'default');
		await closeWindow(window);
	},

	async 'quick spin steps write the last value once'() {
		for (const [page, title, key, expander] of SPIN_ROWS) {
			for (const close of [false, true]) {
				resetSettings();
				const window = await openWindow(page);
				if (expander) {
					findRow(window, Adw.ExpanderRow, expander).expanded = true;
					await sleep(300);
				}

				const row = findRow(window, Adw.SpinRow, title);
				const changes: number[] = [];
				const id = settings.connect(`changed::${key}`, () => {
					// A reset of an unset key also emits this signal
					const value = settings.get_int(key);
					if (value !== (changes.at(-1) ?? settings.get_default_value(key)!.unpack())) changes.push(value);
				});

				for (let i = 0; i < 3; i++) {
					row.adjustment.value += 1;
					await sleep(20);
				}
				const last = row.adjustment.value;

				// The size has no reset button of its own
				const resetRow = title === 'Width' ? findRow(window, Adw.ExpanderRow, 'Position') : row;
				const undo = find(resetRow, Gtk.Button, (b) => b.icon_name === 'edit-undo-symbolic');
				expectEqual(`${title}: reset button`, undo.sensitive, true);

				if (close) await closeWindow(window);
				await sleep(600);
				expectEqual(`${title}${close ? ' and close' : ''}`, changes, [last]);

				if (!close) {
					const defaultValue = settings.get_default_value(key)!.recursiveUnpack();

					// Reset must also win from a change that is not written yet
					row.adjustment.value += 1;
					undo.emit('clicked');
					expectEqual(
						`${title} after reset`,
						[settings.get_int(key), row.value],
						[defaultValue, defaultValue],
					);
					expectEqual(`${title}: reset button after reset`, undo.sensitive, false);
					await sleep(500);
					expectEqual(`${title} later after reset`, changes, [last, defaultValue]);

					// The same from the default value, when the reset does not change the setting
					row.adjustment.value += 1;
					undo.emit('clicked');
					expectEqual(`${title} after second reset`, [row.value, undo.sensitive], [defaultValue, false]);

					// A change from outside must also win
					row.adjustment.value += 1;
					settings.set_int(key, last + 1);
					expectEqual(`${title} after outside change`, row.value, last + 1);
					await sleep(500);
					expectEqual(`${title} later`, changes, [last, defaultValue, last + 1]);
					await closeWindow(window);
				}
				settings.disconnect(id);
			}
		}
	},

	async 'Escape and the close button write the last spin step'() {
		for (const name of ['Escape', 'close button']) {
			resetSettings();
			const window = await openWindow('customization');
			findRow(window, Adw.SpinRow, 'Item Width').adjustment.value = 444;

			if (name === 'Escape') {
				const items = <T>(model: Gio.ListModel) =>
					Array.from({ length: model.get_n_items() }, (_, i) => model.get_item(i) as T);
				const escape = items<Gtk.EventController>(window.observe_controllers())
					.filter((controller) => controller instanceof Gtk.ShortcutController)
					.flatMap((controller) => items<Gtk.Shortcut>(controller))
					.find((shortcut) => shortcut.trigger?.to_string() === 'Escape')!;
				escape.action!.activate(Gtk.ShortcutActionFlags.EXCLUSIVE, window, escape.arguments);
			} else {
				find(window, Gtk.Button, (b) => b.has_css_class('close') && b.get_mapped()).emit('clicked');
			}
			await sleep(100);
			expectEqual(name, [window.get_mapped(), settings.get_int('item-width')], [false, 444]);
		}
	},

	async 'every spin row keeps its own last value'() {
		const window = await openWindow('customization');
		const other = Gio.Settings.new_full(settings.settings_schema, null, null);
		findRow(window, Adw.SpinRow, 'Item Width').adjustment.value = 444;
		findRow(window, Adw.SpinRow, 'Item Height').adjustment.value = 333;
		findRow(window, Adw.SwitchRow, 'Auto Hide Search').active = true;
		expectEqual('Switch', other.get_boolean('auto-hide-search'), true);
		await sleep(600);
		expectEqual('Spin rows', [other.get_int('item-width'), other.get_int('item-height')], [444, 333]);
		await closeWindow(window);
	},

	async 'a new color scheme does not write unset colors'() {
		const window = await openWindow('customization');
		const theme = settings.get_child('theme');
		theme.set_enum('theme', 2);
		theme.set_string('custom-fg-color', 'rgb(1,2,3)');
		theme.set_enum('custom-color-scheme', 1);
		expectEqual('Background color', theme.get_user_value('custom-bg-color'), null);
		expectEqual('Text color', theme.get_string('custom-fg-color'), 'rgb(1,2,3)');
		await closeWindow(window);
	},
};

async function main(): Promise<number> {
	Adw.init();
	(GObject as unknown as { gtypeNameBasedOnJSPath: boolean }).gtypeNameBasedOnJSPath = true;

	// Load the settings window of GNOME Shell
	Gio.resources_register(Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource'));
	const js = 'resource:///org/gnome/Shell/Extensions/js';
	PrefsDialog = ((await import(`${js}/extensionPrefsDialog.js`)) as { ExtensionPrefsDialog: PrefsDialogClass })
		.ExtensionPrefsDialog;
	const { extensionManager } = (await import(`${js}/extensionsService.js`)) as {
		extensionManager: { createExtensionObject(serialized: unknown): PrefsExtension };
	};
	const info = Gio.DBus.session.call_sync(
		...(['org.gnome.Shell', '/org/gnome/Shell', 'org.gnome.Shell.Extensions', 'GetExtensionInfo'] as const),
		new GLib.Variant('(s)', [UUID]),
		new GLib.VariantType('(a{sv})'),
		Gio.DBusCallFlags.NONE,
		-1,
		null,
	);
	extension = extensionManager.createExtensionObject(info.get_child_value(0).deepUnpack());

	// Replaces highlight.js, which is not part of the extension
	const data = Gio.File.new_build_filenamev([GLib.get_user_data_dir(), UUID]);
	data.make_directory_with_parents(null);
	CONFIG_DIR.make_directory_with_parents(null);
	const hljs = new TextEncoder().encode(`export default { listLanguages: () => ['bash'] };`);
	data.get_child('highlight.min.js').replace_contents(hljs, null, false, 0, null);

	// Prepare settings before the first window opens
	const { default: Preferences } = (await import(
		Gio.File.new_for_path((extension as unknown as { path: string }).path)
			.get_child('prefs.js')
			.get_uri()
	)) as { default: new (metadata: object) => ExtensionPreferences };
	const { metadata, dir, path } = extension as unknown as { metadata: object; dir: Gio.File; path: string };
	settings = new Preferences({ ...metadata, dir, path }).getSettings();

	// Count the writes
	const { _LocalFilePrototype: localFile } = Gio as unknown as { _LocalFilePrototype: Gio.File };
	const replaceContents = localFile.replace_contents;
	localFile.replace_contents = function (this: Gio.File, contents, ...args) {
		if (this.equal(ACTIONS_FILE)) writes.push(JSON.parse(contents as string) as ActionConfig);
		return replaceContents.call(this, contents, ...args);
	};

	let failed = 0;
	for (const [name, test] of Object.entries(tests)) {
		try {
			resetSettings();
			await test();
			print(`ok: ${name}`);
		} catch (error) {
			failed++;
			print(`failed: ${name}: ${(error as Error).message}\n${(error as Error).stack}`);
		}
		Gtk.Window.list_toplevels().forEach((window) => (window as Gtk.Window).close());
		await sleep(100);
	}
	return failed;
}

const loop = new GLib.MainLoop(null, false);
let status = 1;
main()
	.then((failed) => (status = failed ? 1 : 0))
	.catch((error: Error) => print(`failed: ${error.message}\n${error.stack}`))
	.finally(() => loop.quit());
loop.run();
exit(status);
