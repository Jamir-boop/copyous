import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type { HLJSApi } from 'highlight.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry, Metadata } from '../../src/lib/database/database.js';
import type * as LinkModule from '../../src/lib/misc/link.js';
import type { CodeLabel } from '../../src/lib/ui/components/codeLabel.js';
import type { TextInfo } from '../../src/lib/ui/components/contentInfo.js';
import type { ImagePreview } from '../../src/lib/ui/components/contentPreview.js';
import type { EditDialog } from '../../src/lib/ui/components/editDialog.js';
import type * as LabelModule from '../../src/lib/ui/components/label.js';
import type { ClipboardItem } from '../../src/lib/ui/items/clipboardItem.js';
import type { CodeItem } from '../../src/lib/ui/items/codeItem.js';
import type { FileItem } from '../../src/lib/ui/items/fileItem.js';
import type { FilesItem, FilesPreview } from '../../src/lib/ui/items/filesItem.js';
import type { ImageItem } from '../../src/lib/ui/items/imageItem.js';
import type { LinkItem } from '../../src/lib/ui/items/linkItem.js';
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
			const language = { id: 'nix', name: 'Nix' };
			const nixEntry = createEntry('Code', 'a < b', { language });
			const nixCard = addCard<CodeItem>(nixEntry);
			nixCard.warm();
			await Scripting.sleep(200);
			assertEqual(nixCard['_code']['_highlighted'], 'a &lt; b', 'Code with an unknown language');
			assertEqual(nixEntry.metadata, { language }, 'Stored language');
			assertEqual(steps.length, 0, 'Detection steps for a stored language');

			// The language is detected and saved when it is not stored
			for (const metadata of [{ language: null }, null]) {
				const entry = createEntry('Code', 'a < b', metadata);
				const card = addCard<CodeItem>(entry);
				card.warm();
				assertEqual(card['_code']['_highlighted'], 'a &lt; b', 'Code before the detection');
				await waitFor(
					() => card['_code']['_highlighted'].startsWith('(javascript)'),
					'the language of an entry without one was not detected',
				);
				assertEqual(entry.metadata, { language: { id: 'javascript', name: 'javascript' } }, 'Detected language');
			}
			steps.length = 0;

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

		const reserved = addCard<FilesItem>(createEntry('Files', 'file:///tmp/a%23b.txt\nfile:///tmp/c%3Fd%3B%25.txt'));
		assertEqual(
			(reserved['_content'].get_children()[1] as FilesPreview)['_files']
				.get_children()
				.map((child: St.Label) => child.text),
			['a#b.txt', 'c?d;%.txt'],
			'File names with reserved characters',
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
	async function testFileCards() {
		const home = GLib.get_home_dir();
		const textFile = writeFile('example.txt', 'a < b\n');
		const image = writeFile(
			'example.png',
			new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0,
				0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 8, 0xd7, 0x63, 0xf8,
				0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
				0x60, 0x82,
			]),
		);
		const missing = `file://${home}/missing-file.txt`;
		const settings = extension.settings.get_child('file-item') as Gio.Settings;

		const queries: string[] = [];
		const prototype = Object.getPrototypeOf(Gio.File.new_for_uri(textFile)) as {
			query_info_async(attributes: string, ...args: unknown[]): unknown;
		};
		const query = prototype.query_info_async;
		prototype.query_info_async = function (attributes, ...args) {
			queries.push(attributes);
			return query.call(this, attributes, ...args);
		};

		const card = addCard<FileItem>(createEntry('File', textFile));
		await Scripting.sleep(300);
		assert(card['_fileInfo'] === undefined, 'The file info is created while the preview hides it');
		assertEqual(queries.length, 1, 'File queries');
		assert(queries[0]!.includes('standard::content-type'), 'The query does not ask for the content type');
		assert(queries[0]!.includes('thumbnail::path'), 'The query does not ask for the thumbnail');

		settings.set_enum('file-preview-visibility', 3 /* preview and info */);
		await waitFor(() => !!card['_fileInfo'], 'the file info was not created');
		assertEqual(queries.length, 1, 'File queries after showing the info');
		assertEqual(
			card['_fileInfo']!.left.get_first_child()!
				.get_children()
				.map((child: St.Label) => child.text)
				.join(' '),
			'6 B',
			'File size',
		);

		const imageCard = addCard<ImageItem>(createEntry('Image', image));
		extension.settings.get_child('image-item').set_boolean('show-image-info', true);
		await waitFor(() => !!imageCard['_imageInfo'], 'the image info was not created');
		const labels = imageCard['_imageInfo']!.get_children()
			.flatMap((child: St.Widget) => child.get_children())
			.flatMap((child: St.Widget) => child.get_children());
		const info = labels.map((label: St.Label) => label.text).join(' ');
		assert(info.includes('1×1'), `The image size is not shown: ${JSON.stringify(info)}`);

		const missingCard = addCard<FileItem>(createEntry('File', missing));
		await waitFor(() => !!missingCard['_fileInfo'], 'the missing file has no info');
		assertEqual(missingCard['_fileInfo']!.left.get_children().at(-1)!.text, 'Missing File', 'Missing file');

		prototype.query_info_async = query;
		settings.reset('file-preview-visibility');
		extension.settings.get_child('image-item').reset('show-image-info');
	}

	async function testFileVisibility() {
		const settings = extension.settings.get_child('file-item') as Gio.Settings;
		const text = writeFile('preview.txt', 'hello preview\n');
		const binary = writeFile('data.bin', new Uint8Array([0, 1, 2, 3, 4]));

		// Whether the preview and the info are visible for every value of the setting
		for (const [name, uri, expected] of [
			['text', text, ['10', '01', '10', '11', '00']],
			['binary', binary, ['00', '01', '01', '01', '00']],
		] as const) {
			settings.reset('file-preview-visibility');
			const card = addCard<FileItem>(createEntry('File', uri));
			const state = () => `${+!!card['_filePreview']?.visible}${+!!card['_fileInfo']?.visible}`;
			for (const value of [2, 0, 1, 2, 3, 4, 2]) {
				settings.set_enum('file-preview-visibility', value);
				// eslint-disable-next-line no-await-in-loop
				await waitFor(
					() => state() === expected[value],
					`the ${name} file shows ${state()} with visibility ${value}`,
				);
			}
		}

		// Changes that come faster than the file is read
		const card = addCard<FileItem>(createEntry('File', text));
		for (const value of [3, 1, 3, 0, 3]) settings.set_enum('file-preview-visibility', value);
		await waitFor(
			() => card['_content'].get_n_children() === 3,
			'the fast changes did not leave the preview and the info',
		);
		settings.reset('file-preview-visibility');
	}

	async function testLinks() {
		const { decodeHtml } = (await importModule('misc/link.js')) as { decodeHtml(html: string): string };
		assertEqual(decodeHtml('Don&#39;t'), "Don't", 'Decoded apostrophe');
		assertEqual(
			decodeHtml('AT&amp;T buys Time Warner; analysts'),
			'AT&T buys Time Warner; analysts',
			'Decoded text',
		);
		assertEqual(decodeHtml('&#x2014;'), '—', 'Decoded hexadecimal entity');
		assertEqual(decodeHtml('&unknown;'), '&unknown;', 'Unknown entity');
		assertEqual(decodeHtml('&#x110000;'), '&#x110000;', 'Invalid hexadecimal entity');
		assertEqual(decodeHtml('&#99999999;'), '&#99999999;', 'Invalid numeric entity');

		// Without a network the link is tried again later, but an answer without metadata is saved
		const { tryGetMetadata } = (await importModule('misc/link.js')) as typeof LinkModule;
		const prototype = Soup.Session.prototype as unknown as { send_async(): Promise<unknown> };
		const send = prototype.send_async;
		const getMetadata = () => tryGetMetadata(extension, 'https://example.invalid/', new Gio.Cancellable());
		try {
			prototype.send_async = () =>
				Promise.reject(
					new (GLib.Error as new (domain: unknown, code: number, message: string) => GLib.Error)(
						Gio.ResolverError,
						Gio.ResolverError.TEMPORARY_FAILURE,
						'No network',
					),
				);
			assertEqual(await getMetadata(), null, 'Metadata without a network');
			prototype.send_async = () => Promise.resolve(null);
			assertEqual(await getMetadata(), { title: null, description: null, image: null }, 'Empty metadata');
		} finally {
			prototype.send_async = send;
		}
	}

	async function testImageSizes() {
		const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 2000, 1000)!;
		pixbuf.fill(0x336699ff);
		const path = GLib.build_filenamev([GLib.get_user_cache_dir(), 'wide.jpg']);
		pixbuf.savev(path, 'jpeg', [], []);

		const preview = addCard<ImageItem>(createEntry('Image', `file://${path}`))['_imagePreview'];
		const getStyle = () => (preview.get_first_child() as St.Widget | null)?.style ?? '';
		assert(!getStyle().includes('wide.jpg'), 'The full image is loaded before its size is known');
		await waitFor(() => getStyle() !== '', 'the preview was not created');
		assert(getStyle().includes('/previews/'), `The full image is loaded: ${getStyle()}`);

		// A file without a local path
		const remote = addCard<ImageItem>(createEntry('Image', 'resource:///org/gnome/shell/ui/main.js'));
		assert(remote['_imagePreview'].has_style_class_name('missing-image'), 'The remote image is not missing');
	}

	async function testHighlighting() {
		const entry = createEntry('Code', 'const a = 1;', JAVASCRIPT);
		const card = addCard<CodeItem>(entry);
		const isHighlighted = (item: CodeItem) => item['_code']['_highlighted'].includes('<span');
		assertEqual([card.cold, card['_code']['_highlighted']], [true, ''], 'Text of a cold card');
		entry.content = 'const b = 1;';
		assertEqual(card['_code']['_highlighted'], '', 'Changed text of a cold card');
		card.warm();
		assert(isHighlighted(card), 'A warm card is not highlighted');
		entry.content = '';
		assertEqual(card['_code']['_highlighted'], '', 'Empty text');

		// Cards are highlighted one by one when highlight.js is loaded after them
		extension.hljs = null;
		dialog.clearEntries();
		for (let i = 0; i < 4; i++) dialog.addEntry(createEntry('Code', 'const a = 1;', JAVASCRIPT));
		const cards = container.get_children().filter((child: Clutter.Actor) => 'entry' in child) as (CodeItem &
			ClipboardItem)[];
		const [cold, ...warm] = cards;
		warm.forEach((item) => item.warm());
		await extension['initHljs']();
		assert(!warm.every(isHighlighted), 'All cards are highlighted in one block');
		await waitFor(() => warm.every(isHighlighted), 'the warm cards were not highlighted');
		assertEqual(cold!['_code']['_highlighted'], '', 'A cold card after loading highlight.js');
	}

	function testHeaderLayout() {
		const card = addCard<TextItem>(createEntry('Text', 'Hello'));
		extension.settings.set_boolean('show-header', false);
		extension.settings.set_boolean('show-header', true);
		const layout = card['_box'].layout_manager;
		assert(
			layout instanceof Clutter.BoxLayout && layout.orientation === Clutter.Orientation.VERTICAL,
			'The header is not above the content after it is shown again',
		);
		extension.settings.reset('show-header');
	}

	function testLinkPreview() {
		const card = addCard<LinkItem>(createEntry('Link', 'https://example.invalid/'));
		const preview = card['_linkPreview'];
		const states: number[] = [];
		preview['_image'] = {
			set active(active: number) {
				states.push(active);
			},
		} as unknown as ImagePreview;
		card.add_style_pseudo_class('active');
		card.notify('active');
		preview['_image'] = null;
		assertEqual(states.at(-1), 4 /* active */, 'State of the link image');

		// The layout depends on these
		for (const change of [{ orientation: Clutter.Orientation.HORIZONTAL }, { topPadding: true }]) {
			preview.get_preferred_height(200);
			let relayouts = 0;
			const id = preview.connect('queue-relayout', () => relayouts++);
			Object.assign(preview, change);
			preview.disconnect(id);
			assertEqual(relayouts, 1, `Relayouts after a change of ${Object.keys(change)[0]}`);
		}
	}

	async function testMediaProbe() {
		const probe = (uri: string, cancellable?: Gio.Cancellable) => extension.mediaProbe.probe(uri, cancellable);
		const text = writeFile('probe.txt', 'not a video');
		const cancellable = new Gio.Cancellable();
		const requests = [probe(text), probe(text, cancellable), probe(`${text}.missing`)];
		cancellable.cancel();
		await waitFor(() => !!extension.mediaProbe['_process'], 'the worker did not start');

		// A request during a run waits for that run
		const worker = extension.mediaProbe['_process'];
		const late = probe(text);
		let running = true;
		const results = Promise.all(requests).finally(() => (running = false));
		while (running) {
			assert(extension.mediaProbe['_process'] === worker, 'Two workers run at the same time');
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(1);
		}
		assertEqual(
			[...(await results), await late].map((result) => result && [result.uri, result.success]),
			[[text, false], null, [`${text}.missing`, false], [text, false]],
			'Probe results',
		);
	}

	await testFiles();
	await testFileCards();
	await testFileVisibility();
	await testLinks();
	await testImageSizes();
	await testHighlighting();
	testHeaderLayout();
	testLinkPreview();
	await testMediaProbe();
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
