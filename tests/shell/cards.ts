import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type { HLJSApi } from 'highlight.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry, Metadata } from '../../src/lib/database/database.js';
import type { CodeLabel } from '../../src/lib/ui/components/codeLabel.js';
import type { TextInfo } from '../../src/lib/ui/components/contentInfo.js';
import type { EditDialog } from '../../src/lib/ui/components/editDialog.js';
import type * as LabelModule from '../../src/lib/ui/components/label.js';
import type { ClipboardItem } from '../../src/lib/ui/items/clipboardItem.js';
import type { CodeItem } from '../../src/lib/ui/items/codeItem.js';
import type { FileItem } from '../../src/lib/ui/items/fileItem.js';
import type { FilesItem, FilesPreview } from '../../src/lib/ui/items/filesItem.js';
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

/** @returns The uri of the new file */
function writeFile(name: string, content: string | Uint8Array): string {
	const path = GLib.build_filenamev([GLib.get_user_cache_dir(), name]);
	GLib.file_set_contents(path, content);
	return GLib.filename_to_uri(path, null);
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

	async function testLanguageDetection() {
		const hljs = extension.hljs;
		const steps: string[] = [];
		let onStep: (() => void) | undefined;
		extension.hljs = {
			listLanguages: () => ['javascript', ...Array.from({ length: 19 }, (_, i) => `language-${i}`)],
			autoDetection: () => true,
			getLanguage: (name: string) =>
				name === 'javascript' || name.startsWith('language-') ? { name } : undefined,
			highlightAuto: () => assert(false, 'The language is detected in one block'),
			highlight: (code: string, { language, ignoreIllegals }: { language: string; ignoreIllegals?: boolean }) => {
				if (ignoreIllegals === false) {
					steps.push(code);
					onStep?.();
				}
				return { language, value: `(${language})${code}`, relevance: language === 'javascript' ? 10 : 0 };
			},
		} as unknown as HLJSApi;

		try {
			// The stored language is kept when it is not installed
			for (const language of [{ id: 'nix', name: 'Nix' }, null]) {
				const entry = createEntry('Code', 'a < b', { language });
				const card = addCard<CodeItem>(entry);
				card.warm();
				const label = card['_code'];
				assertEqual(label['_highlighted'], 'a &lt; b', 'Code with an unknown language');
				await Scripting.sleep(200);
				assertEqual(label['_highlighted'], 'a &lt; b', 'Code with an unknown language after some time');
				assertEqual(entry.metadata, { language }, 'Stored language');
			}
			assertEqual(steps.length, 0, 'Detection steps for code cards');

			const file = writeFile('example.conf', 'a < b\n'.repeat(500));
			const card = addCard<FileItem>(createEntry('File', file));
			let first: string | undefined;
			onStep = () => (first ??= (card['_filePreview']!.first_child as CodeLabel)['_highlighted']);
			await waitFor(() => steps.length > 0, 'the detection did not start');
			onStep = undefined;
			assertEqual(first?.split('\n')[0], 'a &lt; b', 'File preview before the detection');

			const label = card['_filePreview']!.first_child as CodeLabel;
			await waitFor(() => label['_highlighted'].startsWith('(javascript)'), 'the language was not detected');
			label.tabWidth = 7;
			await Scripting.sleep(200);
			assertEqual(steps.length, 20, 'Detection steps for a file');
			assert(
				steps.every((code) => code.length === 2000),
				`The language is detected with ${steps[0]!.length} characters`,
			);

			// A deleted card stops the detection
			const deletedCard = addCard<FileItem>(createEntry('File', file));
			let stepCount = 0;
			onStep = () => {
				onStep = undefined;
				GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
					deletedCard.entry.emit('delete');
					stepCount = steps.length;
					return GLib.SOURCE_REMOVE;
				});
			};
			await waitFor(() => stepCount > 0, 'the detection of the second file did not start');
			await Scripting.sleep(200);
			assertEqual(steps.length, stepCount, 'Detection steps after deleting the card');
			assert(stepCount < 40, 'The card was deleted after the detection');
		} finally {
			extension.hljs = hljs;
		}
	}

	await testEditDialog();
	await testLongTexts();
	testTextInfo();
	async function testFiles() {
		const { commonDirectory } = (await importModule('ui/items/filesItem.js')) as {
			commonDirectory(uris: string[]): Gio.File | null;
		};
		assertEqual(
			commonDirectory(['file:///home/a/Documents/work/a', 'file:///home/a/Documents/b'])?.get_path(),
			'/home/a/Documents',
			'Common directory of files in different order',
		);
		assertEqual(commonDirectory(['file:///', 'file:///tmp/a'])?.get_uri(), 'file:///', 'Root directory');
		assertEqual(commonDirectory(['sftp://server/a', 'sftp://other/b']), null, 'Different hosts');
		assertEqual(commonDirectory(['sftp://one/a', 'file:///tmp/a']), null, 'Different schemes');
		assertEqual(commonDirectory(['/a', 'b']), null, 'Text that is not a URI');

		const home = GLib.get_home_dir();
		const names = Array.from({ length: 5000 }, (_, i) => `file://${home}/Documents/dir${i % 50}/file-${i}.txt`);
		names[1] = `file://${home}/Documents/dir0/file-1.txt`;
		let many!: ClipboardItem & FilesItem;
		measure('A card with 5,000 files', () => {
			many = addCard<FilesItem>(createEntry('Files', names.join('\n')));
		});
		const preview = many['_content'].get_children()[1] as FilesPreview;
		assertEqual(preview['_names'].length, 5000, 'The file names are lost');
		const labels = preview['_files'].get_n_children();
		assert(labels > 0 && labels <= 126, `The card creates ${labels} labels`);
		assertEqual((many['_content'].get_first_child() as St.Label).text, '~/Documents', 'Common directory');
		extension.clipboardDialog!.open();
		many.warm();
		const shown = preview['_files'].get_children().filter((child: Clutter.Actor) => child.visible).length;
		assertEqual(preview['_moreFiles'].text, `${5000 - shown} more files`, 'More files count');
		extension.clipboardDialog!.close();

		const card = addCard<FilesItem>(createEntry('Files', names.slice(0, 2).join('\n')));
		assertEqual(
			(card['_content'].get_first_child() as St.Label).text,
			'~/Documents/dir0',
			'Common directory of two files',
		);
		assertEqual(
			(card['_content'].get_children()[1] as FilesPreview)['_files']
				.get_children()
				.map((child: St.Label) => child.text),
			['file-0.txt', 'file-1.txt'],
			'File names',
		);

		// GIO writes this URI without the escaped parentheses
		const escaped = addCard<FilesItem>(createEntry('Files', 'file:///tmp/%28a%29/b\nfile:///tmp/%28a%29/c'));
		assertEqual((escaped['_content'].get_children()[1] as FilesPreview)['_names'], ['b', 'c'], 'Escaped names');

		const remote = addCard<FilesItem>(createEntry('Files', 'sftp://server/a\nsftp://server/b'));
		const remotePath = (remote['_content'].get_first_child() as St.Label).text;
		assert(remotePath.startsWith('sftp://server'), `Remote directory is ${remotePath}`);
		assertEqual(
			(remote['_content'].get_children()[1] as FilesPreview)['_files']
				.get_children()
				.map((child: St.Label) => child.text),
			['a', 'b'],
			'Remote file names',
		);

		const bad = addCard<FilesItem>(createEntry('Files', 'file:///tmp/caf%E9.txt\nfile:///tmp/caf%E9-2.txt'));
		bad.search(dialog['_header'].searchEntry.searchQuery);
		assert(
			(bad['_content'].get_children()[1] as FilesPreview)['_files'].get_children()[0]!.text.includes('caf%E9'),
			'A name that is not UTF-8 is unreadable',
		);

		const notes = addCard<FilesItem>(
			createEntry(
				'Files',
				`file://${home}/Documents/notes/note-a.txt\nfile://${home}/Documents/notes/note-b.txt`,
			),
		);
		dialog.open();
		const searchEntry = dialog['_header'].searchEntry;
		searchEntry.text = 'file';
		await Scripting.sleep(50);
		assert(!notes.visible, 'The query "file" matches every file card');
		searchEntry.text = 'note-b';
		await Scripting.sleep(50);
		assert(notes.visible, 'The ~/ path is not searched');
		searchEntry.text = '';
		dialog.close();
	}

	await testLanguageDetection();
	await testFiles();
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
