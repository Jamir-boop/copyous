import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import type { ItemType } from '../../src/lib/common/constants.js';
import type { ClipboardEntry } from '../../src/lib/database/database.js';
import { UUID, waitForExtensionState } from './performance.js';

export const METRICS = {};

const TEXT = 'Text' as ItemType;

const temporaryDirectories: string[] = [];

// The values of the database-backend and clipboard-history settings
const Backend = { Memory: 1, Sqlite: 2, Json: 3 } as const;
const History = { Clear: 0, KeepPinnedAndTagged: 1, KeepAll: 2 } as const;

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function waitFor(condition: () => boolean, message: string) {
	for (let i = 0; i < 100; i++) {
		if (condition()) return;

		// eslint-disable-next-line no-await-in-loop
		await Scripting.sleep(50);
	}

	throw new Error(`Timed out: ${message}`);
}

function removeDirectory(directory: Gio.File) {
	for (const info of directory.enumerate_children('standard::*', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)) {
		const child = directory.get_child(info.get_name());
		if (info.get_file_type() === Gio.FileType.DIRECTORY) removeDirectory(child);
		else child.delete(null);
	}

	directory.delete(null);
}

/** The rules for conflicts, history length, history time, pinned and tagged entries, and clearing */
async function testRules(extension: CopyousExtension) {
	const settings = extension.settings;
	const tracker = extension['entryTracker']!;
	const run = GLib.uuid_string_random();
	const tracked = () => [...tracker['_entries'].values()];
	const has = (entry: ClipboardEntry) => tracker['_entries'].has(entry.id);

	async function inserted(name: string): Promise<ClipboardEntry> {
		const content = `${run} ${name}`;
		for (let i = 0; i < 20; i++) {
			// eslint-disable-next-line no-await-in-loop
			const entry = await tracker.insert(TEXT, content, null);
			if (entry) return entry;

			const existing = tracked().find((item) => item.content === content);
			if (existing) return existing;

			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(50);
		}

		throw new Error(`${name} was not saved`);
	}

	async function removed(name: string, entry: ClipboardEntry) {
		await waitFor(() => !has(entry), `${name}: ${entry.content} was not deleted`);
	}

	const directory = GLib.dir_make_tmp('copyous-database-XXXXXX')!;
	const length = settings.get_int('history-length');
	const time = settings.get_int('history-time');
	const backend = settings.get_enum('database-backend');
	const location = settings.get_string('database-location');

	try {
		settings.set_int('history-length', 10);
		settings.set_int('history-time', 0);

		for (const [name, kind] of [
			['memory', Backend.Memory],
			['json', Backend.Json],
			['sqlite', Backend.Sqlite],
		] as const) {
			await tracker.clear(History.Clear);
			settings.set_string('database-location', GLib.build_filenamev([directory, name, 'clipboard.db']));
			// Wait between the two changes: they both reload the database, and two reloads at once lock SQLite
			await inserted(`${name} location`);
			await tracker.clear(History.Clear);
			settings.set_enum('database-backend', kind);
			const marker = await inserted(`${name} ready`);
			marker.emit('delete');
			// eslint-disable-next-line no-await-in-loop
			await removed(name, marker);
			// eslint-disable-next-line no-await-in-loop
			await tracker.clear(History.Clear);

			// A second copy of the same text updates the first entry instead of adding one
			const original = await inserted(`${name} original`);
			const copiedAt = original.datetime;
			const duplicate = await tracker.insert(TEXT, original.content, null);
			assert(duplicate === null, `${name}: the same text was saved twice`);
			assert(original.datetime.compare(copiedAt) > 0, `${name}: copying the entry again did not move it up`);

			// Length: pinned and tagged entries stay, and the oldest plain entry goes
			const pinned = await inserted(`${name} pinned`);
			pinned.pinned = true;
			const tagged = await inserted(`${name} tagged`);
			tagged.tag = 'blue';
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(200);
			const plain = [];
			for (let i = 0; i < 10; i++) plain.push(await inserted(`${name} plain ${i}`));
			const oldest = plain[0]!;
			oldest.datetime = GLib.DateTime.new_now_utc().add_hours(-2)!;
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(200);
			const extra = await inserted(`${name} extra`);
			await tracker.deleteOldest();
			assert(has(extra), `${name}: the newest entry was deleted`);
			await removed(name, oldest);
			assert(has(pinned) && has(tagged), `${name}: a pinned or tagged entry was deleted`);

			// Equal dates: the entry that was saved first is kept
			await tracker.clear(History.Clear);
			const earlier = await inserted(`${name} earlier`);
			const later = await inserted(`${name} later`);
			const sameTime = GLib.DateTime.new_now_utc().add_hours(-3)!;
			earlier.datetime = sameTime;
			later.datetime = sameTime;
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(200);
			for (let i = 0; i < 9; i++) await inserted(`${name} newer ${i}`);
			await tracker.deleteOldest();
			assert(has(earlier), `${name}: the earlier entry of an equal date was deleted`);
			await removed(name, later);

			// Time: an old plain entry goes, an old pinned entry stays
			await tracker.clear(History.Clear);
			settings.set_int('history-time', 10);
			const ancient = await inserted(`${name} ancient`);
			const ancientPinned = await inserted(`${name} ancient pinned`);
			ancientPinned.pinned = true;
			ancient.datetime = GLib.DateTime.new_now_utc().add_minutes(-30)!;
			ancientPinned.datetime = ancient.datetime;
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(200);
			await tracker.deleteOldest();
			await removed(name, ancient);
			assert(has(ancientPinned), `${name}: an old pinned entry was deleted`);
			settings.set_int('history-time', 0);

			// Editing an entry so it equals another one keeps one entry and moves it up
			await tracker.clear(History.Clear);
			const kept = await inserted(`${name} kept`);
			const edited = await inserted(`${name} edited`);
			const movedAt = kept.datetime;
			edited.content = kept.content;
			// eslint-disable-next-line no-await-in-loop
			await removed(name, edited);
			assert(
				kept.datetime.compare(movedAt) > 0,
				`${name}: editing into a duplicate did not move the kept entry up`,
			);

			// Clear
			await tracker.clear(History.Clear);
			const keepPinned = await inserted(`${name} keep pinned`);
			keepPinned.pinned = true;
			const keepTagged = await inserted(`${name} keep tagged`);
			keepTagged.tag = 'red';
			const drop = await inserted(`${name} drop`);
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(200);
			await tracker.clear(History.KeepPinnedAndTagged);
			await removed(name, drop);
			assert(has(keepPinned) && has(keepTagged), `${name}: a pinned or tagged entry was cleared`);
			await tracker.clear(History.KeepAll);
			assert(has(keepPinned) && has(keepTagged), `${name}: keeping everything removed an entry`);
			await tracker.clear(History.Clear);
			await removed(name, keepPinned);
			await removed(name, keepTagged);
		}
	} finally {
		settings.set_int('history-length', length);
		settings.set_int('history-time', time);
		settings.set_string('database-location', location);
		settings.set_enum('database-backend', backend);
		temporaryDirectories.push(directory);
	}
}

/** JSON is written out completely when the extension stops, and files of the previous format still load */
async function testFiles(extension: CopyousExtension) {
	const settings = extension.settings;
	const tracker = () => extension['entryTracker']!;
	const run = GLib.uuid_string_random();
	const directory = GLib.dir_make_tmp('copyous-database-files-XXXXXX')!;
	const backend = settings.get_enum('database-backend');
	const location = settings.get_string('database-location');
	const database = GLib.build_filenamev([directory, 'clipboard.db']);

	try {
		settings.set_string('database-location', database);
		settings.set_enum('database-backend', Backend.Json);
		const content = `${run} json entry`;
		await waitFor(() => {
			void tracker().insert(TEXT, content, null);
			return [...tracker()['_entries'].values()].some((entry) => entry.content === content);
		}, 'the JSON entry was not saved');

		Main.extensionManager.disableExtension(UUID);
		await Scripting.sleep(300);
		const file = Gio.File.new_for_path(GLib.build_filenamev([directory, 'clipboard.json']));
		const [, bytes] = file.load_contents(null);
		const saved = JSON.parse(new TextDecoder().decode(bytes)) as {
			version: number;
			entries: { content: string }[];
		};
		assert(saved.version === 2, 'the JSON file has the wrong version');
		assert(
			saved.entries.some((entry) => entry.content === content),
			'the JSON file does not contain the entry after disabling',
		);

		// The shape written by resources/database/json.sql, which has no title
		file.replace_contents(
			new TextEncoder().encode(
				JSON.stringify({
					version: 2,
					entries: [
						{
							type: 'Text',
							content: `${run} old json`,
							pinned: false,
							tag: null,
							datetime: '2020-01-02T03:04:05.000000Z',
							metadata: null,
						},
					],
				}),
			),
			null,
			false,
			Gio.FileCreateFlags.REPLACE_DESTINATION,
			null,
		);
		Main.extensionManager.enableExtension(UUID);
		await waitFor(
			() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === `${run} old json`),
			'the old JSON file was not loaded',
		);

		// A database from before the title column, which resources/database/database.sql still migrates
		Main.extensionManager.disableExtension(UUID);
		await Scripting.sleep(200);
		const Gda = (await import('gi://Gda')).default;
		const opened = Gda.Connection.open_from_string(
			'SQLite',
			`DB_DIR=${directory};DB_NAME=old`,
			null,
			Gda.ConnectionOptions.NONE,
		);
		for (const sql of [
			`CREATE TABLE clipboard (id integer PRIMARY KEY AUTOINCREMENT, type text NOT NULL, content text NOT NULL, pinned boolean NOT NULL, tag text, datetime timestamp NOT NULL, metadata text, UNIQUE (type, content))`,
			`CREATE TABLE clipboard_version (id integer PRIMARY KEY CHECK (id = 1), version integer)`,
			`INSERT INTO clipboard_version (id, version) VALUES (1, 1)`,
			`INSERT INTO clipboard (type, content, pinned, datetime) VALUES ('Text', '${run} old sqlite', 0, '2020-01-02 03:04:05')`,
		]) {
			opened.execute_non_select_command(sql);
		}
		opened.close();
		settings.set_string('database-location', GLib.build_filenamev([directory, 'old.db']));
		settings.set_enum('database-backend', Backend.Sqlite);
		Main.extensionManager.enableExtension(UUID);
		await waitFor(
			() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === `${run} old sqlite`),
			'the old SQLite file was not loaded',
		);
	} finally {
		settings.set_string('database-location', location);
		settings.set_enum('database-backend', backend);
		if (!extension.clipboardManager) Main.extensionManager.enableExtension(UUID);
		temporaryDirectories.push(directory);
	}
}

/** A lock right after login disables the extension while the database is still opening */
async function testDisableDuringLoad(extension: CopyousExtension) {
	const settings = extension.settings;
	const run = GLib.uuid_string_random();
	const directory = GLib.dir_make_tmp('copyous-database-disable-XXXXXX')!;
	const backend = settings.get_enum('database-backend');
	const location = settings.get_string('database-location');
	const content = `${run} survives a lock`;

	try {
		settings.set_string('database-location', GLib.build_filenamev([directory, 'clipboard.db']));
		settings.set_enum('database-backend', Backend.Json);
		const tracker = () => extension['entryTracker'];
		await waitFor(() => {
			void tracker()?.insert(TEXT, content, null);
			return [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === content);
		}, 'the entry that should survive was not saved');

		Main.extensionManager.disableExtension(UUID);
		await Scripting.sleep(400);

		for (const delay of [0, 15, 40, 100]) {
			Main.extensionManager.enableExtension(UUID);
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(delay);
			Main.extensionManager.disableExtension(UUID);
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(400);
		}

		Main.extensionManager.enableExtension(UUID);
		await waitFor(
			() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === content),
			'the history changed after disabling during load',
		);
	} finally {
		settings.set_string('database-location', location);
		settings.set_enum('database-backend', backend);
		if (!extension.clipboardManager) Main.extensionManager.enableExtension(UUID);
		temporaryDirectories.push(directory);
	}
}

/** Closing SQLite while a statement runs must not freeze the shell, and must keep the history */
async function testSqliteClose(extension: CopyousExtension) {
	const settings = extension.settings;
	const run = GLib.uuid_string_random();
	const directory = GLib.dir_make_tmp('copyous-database-close-XXXXXX')!;
	const backend = settings.get_enum('database-backend');
	const location = settings.get_string('database-location');

	try {
		settings.set_string('database-location', GLib.build_filenamev([directory, 'clipboard.db']));
		settings.set_enum('database-backend', Backend.Sqlite);
		const tracker = () => extension['entryTracker'];
		const keeper = `${run} keeper`;
		void tracker()?.insert(TEXT, keeper, null);
		await waitFor(
			() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === keeper),
			'the SQLite entry was not saved',
		);
		await Scripting.sleep(200);

		for (const delay of [0, 1, 3, 5, 8, 10]) {
			void tracker()?.insert(TEXT, `${run} copy ${delay}`, null);
			if (delay === 0) {
				Main.extensionManager.disableExtension(UUID);
			} else {
				GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
					Main.extensionManager.disableExtension(UUID);
					return GLib.SOURCE_REMOVE;
				});
			}
			// eslint-disable-next-line no-await-in-loop
			await Scripting.sleep(400);
			Main.extensionManager.enableExtension(UUID);
			// eslint-disable-next-line no-await-in-loop
			await waitFor(
				() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === keeper),
				`the history was lost after disabling ${delay} ms after a copy`,
			);
		}
	} finally {
		settings.set_string('database-location', location);
		settings.set_enum('database-backend', backend);
		if (!extension.clipboardManager) Main.extensionManager.enableExtension(UUID);
		temporaryDirectories.push(directory);
	}
}

/** Disable and enable in one tick must not lose a copy, including while a large file is written */
async function testJsonRestart(extension: CopyousExtension) {
	const settings = extension.settings;
	const run = GLib.uuid_string_random();
	const directory = GLib.dir_make_tmp('copyous-database-restart-XXXXXX')!;
	const backend = settings.get_enum('database-backend');
	const location = settings.get_string('database-location');
	const file = Gio.File.new_for_path(GLib.build_filenamev([directory, 'clipboard.json']));

	try {
		settings.set_string('database-location', GLib.build_filenamev([directory, 'clipboard.db']));
		settings.set_enum('database-backend', Backend.Json);
		const tracker = () => extension['entryTracker'];
		const text = `${run} same tick`;
		await waitFor(() => {
			void tracker()?.insert(TEXT, text, null);
			return [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === text);
		}, 'the JSON entry was not saved');

		Main.extensionManager.disableExtension(UUID);
		Main.extensionManager.enableExtension(UUID);
		await waitFor(
			() => [...(tracker()?.['_entries'].values() ?? [])].some((entry) => entry.content === text),
			'the entry is missing after disabling and enabling together',
		);
		const [, bytes] = file.load_contents(null);
		const saved = JSON.parse(new TextDecoder().decode(bytes)) as { entries: { content: string }[] };
		assert(
			saved.entries.some((entry) => entry.content === text),
			'the file does not contain the entry after disabling and enabling together',
		);

		const body = 'x'.repeat(8000);
		for (let i = 0; i < 40; i++) {
			// eslint-disable-next-line no-await-in-loop
			await tracker()?.insert(TEXT, `${run} large ${i} ${body}`, null);
		}
		Main.extensionManager.disableExtension(UUID);
		Main.extensionManager.enableExtension(UUID);
		await waitFor(
			() =>
				[...(tracker()?.['_entries'].values() ?? [])].filter((entry) => entry.content.includes(`${run} large`))
					.length === 40,
			'the large history was not loaded',
		);
		const [, largeBytes] = file.load_contents(null);
		const large = JSON.parse(new TextDecoder().decode(largeBytes)) as { entries: { content: string }[] };
		assert(
			large.entries.filter((entry) => entry.content.includes(`${run} large`)).length === 40,
			'the file does not contain the large history',
		);
	} finally {
		settings.set_string('database-location', location);
		settings.set_enum('database-backend', backend);
		if (!extension.clipboardManager) Main.extensionManager.enableExtension(UUID);
		temporaryDirectories.push(directory);
	}
}

export async function run() {
	const extension = await waitForExtensionState();
	await testRules(extension);
	await testFiles(extension);
	await testDisableDuringLoad(extension);
	await testSqliteClose(extension);
	await testJsonRestart(extension);

	// The database that was used last can still write to its file
	await Scripting.sleep(1500);
	for (const directory of temporaryDirectories) removeDirectory(Gio.File.new_for_path(directory));
}
