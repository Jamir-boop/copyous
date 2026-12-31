import type Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import type St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type { HLJSApi } from 'highlight.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry } from '../../src/lib/database/database.js';
import type { ClipboardItem } from '../../src/lib/ui/items/clipboardItem.js';
import { UUID, waitForExtensionState } from './performance.js';

export const METRICS = {};

const LANGUAGE_COUNT = 40;
const DESTROY_AT_STEP = 5;

const LONG_LENGTH = 9900;

/** Unique for each run, since the database can have entries of an earlier run */
const RUN_ID = GLib.uuid_string_random();

let detectionSteps = 0;
let onDetectionStep: (() => void) | undefined;

/** Replaces highlight.js, which is not part of the extension, and detects each text with `const` as javascript */
const fakeHljs = {
	listLanguages: () => ['javascript', ...Array.from({ length: LANGUAGE_COUNT - 1 }, (_, i) => `language-${i}`)],
	autoDetection: () => true,
	getLanguage: (name: string) => ({ name }),
	highlight: (code: string, { language }: { language: string }) => {
		detectionSteps++;
		onDetectionStep?.();
		return { language, value: code, relevance: language === 'javascript' && code.includes('const') ? 1000 : 0 };
	},
} as unknown as HLJSApi;

function copyAs(mimeType: string, text: string): Meta.SelectionSource {
	const source = Meta.SelectionSourceMemory.new(mimeType, new TextEncoder().encode(text));
	Shell.Global.get().display.get_selection().set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, source);
	return source;
}

const copy = (text: string) => copyAs('text/plain;charset=utf-8', text);
const copyFiles = (files: string) => copyAs('x-special/gnome-copied-files', `copy\n${files}`);

function longCode(name: string): string {
	return `// ${RUN_ID} ${name}\n`.padEnd(LONG_LENGTH, 'const a = 1;\n');
}

function shortText(name: string): string {
	return `${RUN_ID} ${name}`;
}

async function waitFor(condition: () => boolean, message: string) {
	for (let i = 0; i < 200; i++) {
		if (condition()) return;

		// eslint-disable-next-line no-await-in-loop
		await Scripting.sleep(50);
	}

	throw new Error(`Timed out: ${message}`);
}

async function testClipboard(extension: CopyousExtension) {
	const settings = extension.settings;
	const manager = extension.clipboardManager!;
	const tracker = extension['entryTracker']!;

	const emitted: ClipboardEntry[] = [];
	manager.connectObject('clipboard', (_: unknown, entry: ClipboardEntry) => void emitted.push(entry), extension);

	const history = () => [...tracker['_entries'].values()].filter((entry) => entry.content.includes(RUN_ID));

	/** Checks that the entries after the first `start` entries are exactly the expected texts in the same order */
	async function expectSaved(name: string, start: number, expected: string[]) {
		await waitFor(() => emitted.length >= start + expected.length, `${name}: not all copies were saved`);

		// Give unexpected entries time to appear
		await Scripting.sleep(500);

		for (const [source, entries] of Object.entries({ history: history(), signal: emitted })) {
			const actual = entries.slice(start).map((entry) => entry.content);
			if (JSON.stringify(actual) !== JSON.stringify(expected)) {
				const names = (texts: string[]) => texts.map((text) => text.slice(0, 80).trim()).join(' | ');
				throw new Error(`${name}: expected ${names(expected)}, but the ${source} has ${names(actual)}`);
			}
		}
	}

	async function expectNewest(name: string, expected: string) {
		await Scripting.sleep(500);
		const newest = history().reduce((a, b) => (b.datetime.compare(a.datetime) > 0 ? b : a));
		if (newest.content !== expected) throw new Error(`${name}: the newest entry is ${newest.content}`);
	}

	// The database is ready when a copy is saved
	settings.set_boolean('incognito', false);
	let attempts = 0;
	await waitFor(() => {
		if (emitted.length === 0 && attempts % 10 === 0) copy(shortText(`warm-up ${attempts}`));
		attempts++;
		return emitted.length > 0;
	}, 'the database did not become ready');
	await Scripting.sleep(1000);

	// Order
	let start = emitted.length;
	let expected = [longCode('order 1'), shortText('order 2'), shortText('order 3'), longCode('order 4')];
	expected.forEach(copy);
	await expectSaved('Consecutive copies', start, expected);

	const types = emitted.slice(start).map((entry) => entry.type);
	if (types.join() !== 'Code,Text,Text,Code') throw new Error(`Consecutive copies: wrong types ${types.join()}`);

	// Duplicates
	start = emitted.length;
	expected = [longCode('duplicate')];
	copy(expected[0]!);
	copy(expected[0]!);
	await expectSaved('Duplicate copy', start, expected);

	// The first entry of an empty JSON or in-memory history has id 0
	const first = history()[0]!.content;
	copy(first);
	await expectNewest('Copy of the first entry', first);

	// Texts that differ only after a character of more than one byte
	start = emitted.length;
	expected = [shortText('canción 1'), shortText('canción 2')];
	copy(expected[0]!);
	await expectSaved('First non-ASCII copy', start, expected.slice(0, 1));
	copy(expected[1]!);
	await expectSaved('Non-ASCII copies', start, expected);

	// Copies of which the content is read late, with a fixed delay for each copy
	const getContent = manager['getContent'].bind(manager);
	let delays: number[] = [];
	manager['getContent'] = async (...args: unknown[]) => {
		const delay = delays.shift() ?? 0;
		const content: unknown = await getContent(...args);
		await Scripting.sleep(delay);
		return content;
	};

	start = emitted.length;
	expected = [shortText('late 1'), shortText('late 2')];
	delays = [200, 0];
	expected.forEach(copy);
	await expectSaved('Late read of the older copy', start, expected);

	const { datetime } = history().at(-1)!;
	copy(expected[1]!);
	await Scripting.sleep(500);
	if (history().at(-1)!.datetime.compare(datetime) !== 0) {
		throw new Error('Duplicate after a late read: the copy was saved again');
	}

	copy(expected[0]!);
	await expectNewest('Copy after a late read', expected[0]!);

	manager['getContent'] = getContent;

	// An insert that never finishes
	const insert = tracker.insert.bind(tracker);
	start = emitted.length;
	expected = [shortText('after stuck insert')];
	const stuckText = shortText('stuck insert');
	tracker.insert = (type: unknown, content: string, metadata: unknown) =>
		content === stuckText ? new Promise(() => {}) : insert(type, content, metadata);
	copy(stuckText);
	copy(expected[0]!);
	await expectSaved('Copy after a stuck insert', start, expected);
	tracker.insert = insert;

	// Incognito turned on after a copy
	start = emitted.length;
	expected = [longCode('before incognito')];
	copy(expected[0]!);
	settings.set_boolean('incognito', true);
	await expectSaved('Copy before incognito', start, expected);

	// Incognito turned off after a copy, the second copy shows that the first one has been handled
	start = emitted.length;
	expected = [shortText('after incognito')];
	copy(longCode('in incognito'));
	settings.set_boolean('incognito', false);
	copy(expected[0]!);
	await expectSaved('Copy in incognito', start, expected);

	// The same content offered again after incognito, with a failed read in between
	start = emitted.length;
	const secret = shortText('secret');
	settings.set_boolean('incognito', true);
	copy(secret);
	await Scripting.sleep(200);
	manager['getContent'] = () => Promise.reject(new Error('Failed read, expected by the test'));
	copy(shortText('failed read'));
	manager['getContent'] = getContent;
	await Scripting.sleep(200);
	settings.set_boolean('incognito', false);
	copy(secret);
	await expectSaved('Incognito content offered again', start, []);

	// The same content is offered again, but it is read after a newer copy
	expected = [shortText('newer than the secret')];
	manager['getContent'] = async (...args: unknown[]) => {
		const content: unknown = await getContent(...args);
		await Scripting.sleep(200);
		return content;
	};
	copy(secret);
	manager['getContent'] = getContent;
	copy(expected[0]!);
	await expectSaved('Incognito content read late', start, expected);

	// File names, of which some are not valid UTF-8
	const sendNotification = settings.get_boolean('send-notification');
	settings.set_boolean('send-notification', true);
	const directory = GLib.build_filenamev([GLib.get_tmp_dir(), RUN_ID]);
	GLib.mkdir_with_parents(directory, 0o700);
	const uri = (name: string) => `file://${directory}/${name}`;
	try {
		// A file that exists also has a preview
		const existing = Gio.File.new_for_uri(uri('caf%E9.txt'));
		existing.replace_contents('made-up text', null, false, Gio.FileCreateFlags.NONE, null);

		for (const files of [
			uri('caf%E9.txt'),
			`file://${GLib.get_home_dir()}/${RUN_ID}%E9.txt`,
			`${uri('a%E9.txt')}\n${uri('b.txt')}`,
			`${uri('d%E9/a.txt')}\n${uri('d%E9/b.txt')}`,
		]) {
			/* eslint-disable no-await-in-loop */
			start = emitted.length;
			copyFiles(files);
			await expectSaved('File name', start, [files]);

			const entry = emitted.at(-1)!;
			const items = extension.clipboardDialog!['_scrollView']['_scrollContainer'].get_children();
			if (!items.some((item: Clutter.Actor) => 'entry' in item && item.entry === entry)) {
				throw new Error(`File name: ${files} has no card`);
			}

			const { text } = extension['indicator']['_previewWidget'] as St.Label;
			const name = entry.type === 'File' ? GLib.path_get_basename(files) : '2 Files';
			if (text !== name) throw new Error(`File name: the indicator shows ${text} instead of ${name}`);

			const notification = extension.notificationManager!['source'].notifications.at(-1);
			if (!notification?.title.includes('File')) throw new Error(`File name: ${files} has no notification`);

			copy(shortText(`after ${name} ${start}`));
			await waitFor(() => emitted.length > start + 1, 'File name: the next copy was not saved');
			await manager.copyEntry(entry);
			const [type] = Shell.Global.get()
				.display.get_selection()
				.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD);
			if (type !== 'x-special/gnome-copied-files') throw new Error(`File name: ${files} was not copied back`);
			/* eslint-enable no-await-in-loop */
		}

		// When the file manager closes, the paths are offered again as text
		start = emitted.length;
		copyFiles(uri('canci%C3%B3n.txt'));
		await expectSaved('Valid file name', start, [uri('canci%C3%B3n.txt')]);
		copy(`${directory}/canción.txt`);
		await expectSaved('Paths offered again as text', start, [uri('canci%C3%B3n.txt')]);
	} finally {
		settings.set_boolean('send-notification', sendNotification);
		Gio.File.new_for_uri(uri('caf%E9.txt')).delete(null);
		GLib.rmdir(directory);
	}

	// Destroy, last because the extension no longer has a clipboard manager afterwards
	start = emitted.length;
	detectionSteps = 0;
	const destroyed = new Promise<void>((resolve, reject: (reason: Error) => void) => {
		onDetectionStep = () => {
			if (detectionSteps !== DESTROY_AT_STEP) return;

			// Has a higher priority than the detection, so the source of the next step is still pending
			GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
				try {
					manager.destroy();
					resolve();
				} catch (error) {
					reject(error as Error);
				}
				return GLib.SOURCE_REMOVE;
			});
		};
	});
	copy(longCode('destroy 1'));
	copy(shortText('destroy 2'));
	await waitFor(() => detectionSteps >= DESTROY_AT_STEP, 'Destroy: the detection did not start');
	await destroyed;
	await expectSaved('Destroy', start, []);
	if (detectionSteps !== DESTROY_AT_STEP) {
		throw new Error(`Destroy: the detection continued until step ${detectionSteps}`);
	}
}

/** Cases in which the extension is disabled and enabled again, which also happens when the screen is locked */
async function testRestart(extension: CopyousExtension) {
	const { settings, clipboardManager } = extension;
	const selection = Shell.Global.get().display.get_selection();
	const clipboardType = Meta.SelectionType.SELECTION_CLIPBOARD;

	const history = () =>
		[...(extension['entryTracker']?.['_entries'].values() ?? [])].filter((entry) => entry.content.includes(RUN_ID));
	const count = (text: string) => history().filter((entry) => entry.content === text).length;

	async function disable() {
		Main.extensionManager.disableExtension(UUID);
		await waitFor(() => !extension.clipboardManager, 'the extension was not disabled');
	}

	async function enable() {
		Main.extensionManager.enableExtension(UUID);
		await waitFor(() => history().length > 0, 'the history was not loaded');
	}

	/** Makes the app that owns the clipboard close, after which Mutter offers its own copy of the text */
	function closeApp(source: Meta.SelectionSource) {
		selection.unset_owner(clipboardType, source);
		if (selection.get_mimetypes(clipboardType).length === 0) throw new Error('Mutter did not offer the text again');
	}

	/** Checks that a secret is not saved, the copies are handled in order so a later copy shows that it is handled */
	async function expectNotSaved(name: string, secret: string) {
		const text = shortText(`after ${name}`);
		copy(text);
		await waitFor(() => count(text) > 0, `${name}: a new copy after the extension was enabled was not saved`);
		if (count(secret) > 0) throw new Error(`${name}: the text that was copied in incognito mode was saved`);
	}

	// Incognito text that is offered again by the app, and by Mutter when the app closes
	settings.set_boolean('incognito', true);
	let secret = shortText('secret before lock');
	copy(secret);
	await Scripting.sleep(200);
	await disable();
	await enable();
	settings.set_boolean('incognito', false);
	await Scripting.sleep(200);
	let source = copy(secret);
	await Scripting.sleep(200);
	closeApp(source);
	await expectNotSaved('offered again after lock', secret);

	// The app closes before it has sent the text to the enabled extension, so the extension does not know the text
	settings.set_boolean('incognito', true);
	secret = shortText('secret of slow app');
	source = copy(secret);
	await Scripting.sleep(200);
	await disable();
	const prototype = Object.getPrototypeOf(clipboardManager) as Record<string, unknown>;
	const getContent = prototype['getContent'];
	prototype['getContent'] = () => Scripting.sleep(300).then(() => null);
	await enable();
	prototype['getContent'] = getContent;
	settings.set_boolean('incognito', false);
	closeApp(source);
	await expectNotSaved('closed before the first read', secret);

	// An entry that expires while the extension is disabled
	settings.set_int('history-time', 0);
	const expired = history()[0]!;
	expired.datetime = GLib.DateTime.new_now_utc().add_days(-30)!;
	await Scripting.sleep(50);
	await disable();
	settings.set_int('history-time', 60);

	// The history is written while the extension is disabled
	await Scripting.sleep(300);
	await enable();
	const dialog = extension.clipboardDialog!;
	const cards = () =>
		dialog['_scrollView']['_scrollContainer'].get_children().filter((child: Clutter.Actor) => 'entry' in child);
	await waitFor(() => cards().length > 0 && dialog['_pendingEntries'].size === 0, 'the cards were not created');
	if (count(expired.content) > 0) throw new Error('Expired entry: the entry was not deleted');
	if (cards().some((card: ClipboardItem) => card.entry.content === expired.content)) {
		throw new Error('Expired entry: the deleted entry has a card');
	}

	// The settings window writes every step between the old and the new time
	const glib = GLib as unknown as Record<string, (...args: unknown[]) => number>;
	const addTimeout = glib['timeout_add_seconds']!;
	const timers: number[] = [];
	const countTimers = () => timers.filter((id) => GLib.MainContext.default().find_source_by_id(id)).length;
	try {
		glib['timeout_add_seconds'] = (...args) => {
			const id = addTimeout(...args);
			if (args[1] === 60) timers.push(id);
			return id;
		};

		settings.set_int('history-time', 0);
		const halfHourOld = history()[0]!;
		halfHourOld.datetime = GLib.DateTime.new_now_utc().add_minutes(-30)!;
		settings.set_int('history-time', 5);
		settings.set_int('history-time', 60);
		await Scripting.sleep(200);
		if (countTimers() !== 1) throw new Error(`History time: ${countTimers()} timers are running instead of 1`);
		if (count(halfHourOld.content) === 0) throw new Error('History time: a step deleted an entry');

		settings.set_int('history-time', 120);
		await disable();
		await Scripting.sleep(200);
		if (countTimers() > 0) throw new Error(`History time: ${countTimers()} timers are running after disabling`);
	} finally {
		glib['timeout_add_seconds'] = addTimeout;
	}
	await enable();
}

export async function run() {
	const extension = await waitForExtensionState();
	// initHljs() is still importing here and would replace a fake that was installed too early
	await waitFor(() => extension.hljs !== undefined, 'highlight.js was not loaded');
	const settings = extension.settings;
	const incognito = settings.get_boolean('incognito');
	const historyTime = settings.get_int('history-time');
	const hljs = extension.hljs;

	try {
		extension.hljs = fakeHljs;
		await testClipboard(extension);
		await testRestart(extension);
	} finally {
		onDetectionStep = undefined;
		extension.hljs = hljs;
		settings.set_boolean('incognito', incognito);
		settings.set_int('history-time', historyTime);
	}
}
