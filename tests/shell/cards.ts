import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry, Metadata } from '../../src/lib/database/database.js';
import type { TextInfo } from '../../src/lib/ui/components/contentInfo.js';
import type { EditDialog } from '../../src/lib/ui/components/editDialog.js';
import type * as LabelModule from '../../src/lib/ui/components/label.js';
import type { ClipboardItem } from '../../src/lib/ui/items/clipboardItem.js';
import type { CodeItem } from '../../src/lib/ui/items/codeItem.js';
import type { TextItem } from '../../src/lib/ui/items/textItem.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function assertEqual(actual: unknown, expected: unknown, message: string) {
	const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
	assert(a === b, `${message}: expected ${b}, but got ${a}`);
}

/** Fails if a card takes long enough to notice. The limit is high, since other programs can use the processor too. */
function measure(name: string, callback: () => void) {
	const start = GLib.get_monotonic_time();
	callback();
	const time = (GLib.get_monotonic_time() - start) / 1000;
	log(`${name} took ${time.toFixed(1)} ms`);
	assert(time < 250, `${name} took ${time.toFixed(0)} ms`);
}

async function waitFor(condition: () => boolean, message: string) {
	for (let i = 0; i < 500; i++) {
		if (condition()) return;

		// eslint-disable-next-line no-await-in-loop
		await Scripting.sleep(20);
	}

	throw new Error(`Timed out: ${message}`);
}

/** The general settings that change the cards */
const KEYS = [
	'clipboard-orientation',
	'dynamic-item-height',
	'header-controls-visibility',
	'item-height',
	'item-width',
	'show-header',
	'show-item-title',
	'tab-width',
];

const JAVASCRIPT = { language: { id: 'javascript', name: 'JavaScript' } };

async function testCards(extension: CopyousExtension) {
	const dialog = extension.clipboardDialog!;
	const container = dialog['_scrollView']['_scrollContainer'];

	const importModule = (path: string) => import(`${extension.dir.get_uri()}/lib/${path}`);
	const database = (await importModule('database/database.js')) as { ClipboardEntry: typeof ClipboardEntry };

	let entryId = 0;
	const createEntry = (type: ClipboardEntry['type'], content: string, metadata: Metadata | null = null) =>
		new database.ClipboardEntry(entryId++, type, content, false, null, GLib.DateTime.new_now_utc(), metadata);

	/** Shows only the card of this entry */
	function addCard<T>(entry: ClipboardEntry): ClipboardItem & T {
		dialog.clearEntries();
		dialog.addEntry(entry);

		const cards = container.get_children().filter((child: Clutter.Actor) => 'entry' in child);
		assert(cards.length === 1, `Expected a card for ${entry.type}, but got ${cards.length}`);
		return cards[0] as ClipboardItem & T;
	}

	async function testEditDialog() {
		const menu = dialog['_clipboardItemMenu'];
		const editDialogs = () =>
			Main.layoutManager.modalDialogGroup
				.get_children()
				.filter((child: Clutter.Actor) => '_languageButton' in child) as unknown as EditDialog[];

		for (const type of ['Text', 'Code'] as const) {
			const long = createEntry(type, 'a'.repeat(100_001), type === 'Code' ? JAVASCRIPT : null);
			menu.entry = long;
			assert(!menu['_editSection'].actor.visible, `A ${type} entry that is too long has a menu item to edit it`);
			addCard(long).emit('edit');
			assert(editDialogs().length === 0, `A ${type} entry that is too long can be edited`);
		}

		const actorCount = Main.layoutManager.uiGroup.get_n_children();
		const entry = createEntry('Code', 'const a = 1;', JAVASCRIPT);
		menu.entry = entry;
		assert(menu['_editSection'].actor.visible, 'A short entry has no menu item to edit it');
		addCard(entry).emit('edit');
		const [editDialog] = editDialogs();
		assert(editDialog !== undefined, 'A short entry cannot be edited');

		const button = editDialog['_languageButton']!;
		const section = button['_popupMenu']['_section'];
		assert(section.isEmpty(), 'The language menu is built before it is opened');
		if (extension.hljs) {
			await waitFor(() => button.has_allocation(), 'the edit dialog has no layout');
			button.vfunc_clicked(1);
			assertEqual(section.numMenuItems, extension.hljs.listLanguages().length, 'Languages in the menu');
			section.firstMenuItem.activate(null!);
			assert(button.language?.id !== 'javascript', 'The language menu does not change the language');
		}

		editDialog.close();
		await waitFor(() => editDialogs().length === 0, 'the edit dialog did not close');
		assertEqual(Main.layoutManager.uiGroup.get_n_children(), actorCount, 'Actors after closing the edit dialog');
	}

	async function testLongTexts() {
		const { trim } = (await importModule('ui/components/label.js')) as typeof LabelModule;
		assertEqual(trim(' \n\t\n  a \n\n b \n \t\n'), '  a \n\n b ', 'Trimmed text');
		assertEqual(trim('\n \n'), '', 'Trimmed blank text');

		const text = `${' \n'.repeat(100_000)}first line\n${'\n'.repeat(100_000)}last line${'\n '.repeat(100_000)}`;
		measure('A text card with 300,000 blank lines', () => {
			const card = addCard<TextItem>(createEntry('Text', text));
			assert(card['_text'].text.startsWith('first line\n\n'), 'The text does not start with the first line');
		});
		measure('A code card with 300,000 blank lines', () => {
			const card = addCard<CodeItem>(createEntry('Code', text, JAVASCRIPT));
			card.warm();
			assert(
				card['_code']['_highlighted'].startsWith('first line\n\n'),
				'The code does not start with the first line',
			);
		});

		// Only the characters that fit are normalized
		const indented = '\n' + '\t\tindented line\n'.repeat(100_000);
		const card = addCard<TextItem>(createEntry('Text', indented));
		assert(/^(indented line\n){100}/.test(card['_text'].text), 'The indentation is not removed');
		assert(card['_text'].text.length < 5000, `The card renders ${card['_text'].text.length} characters`);
		assertEqual(card.entry.content.length, indented.length, 'Length of the entry');
	}

	function testTextInfo() {
		const text = extension.settings.get_child('text-item') as Gio.Settings;
		const code = extension.settings.get_child('code-item') as Gio.Settings;
		for (const [type, settings, key, info, metadata] of [
			['Text', text, 'show-text-info', '_textInfo', null],
			['Code', code, 'show-code-info', '_codeInfo', JAVASCRIPT],
		] as const) {
			const card = addCard<Record<string, TextInfo>>(createEntry(type, 'const a = 1;', metadata));
			assert(card[info] === undefined, `The ${type} info is created while it is hidden`);

			settings.set_boolean(key, true);
			const label = card[info]!['_countLabel'];
			assertEqual(label.text, '12 chars', `Count of the ${type} info`);

			settings.set_boolean(key, false);
			card.entry.content = 'let a;';
			assertEqual([card[info]!.visible, label.text], [false, '12 chars'], `Hidden ${type} info`);

			settings.set_boolean(key, true);
			assertEqual([card[info]!.visible, label.text], [true, '6 chars'], `${type} info that is shown again`);
			settings.reset(key);
		}
	}

	await testEditDialog();
	await testLongTexts();
	testTextInfo();
}

export async function run() {
	const extension = await waitForExtensionState();
	await waitFor(() => !!extension['entryTracker']?.['_database'], 'the database did not become ready');
	await Scripting.sleep(1000);

	// Start with the default settings
	const settings = extension.settings as unknown as Gio.Settings;
	const changed = [settings, ...settings.list_children().map((name) => settings.get_child(name))].flatMap((child) =>
		(child === settings ? KEYS : child.settings_schema.list_keys())
			.map((key) => ({ child, key, value: child.get_user_value(key) }))
			.filter(({ value }) => value !== null),
	);
	changed.forEach(({ child, key }) => child.reset(key));

	try {
		await testCards(extension);
	} finally {
		changed.forEach(({ child, key, value }) => child.set_value(key, value!));
	}
}
