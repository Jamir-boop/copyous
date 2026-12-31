import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';

import CopyousExtension from '../../extension.js';
import { ItemType, Tag } from '../common/constants.js';
import { ClipboardEntry, Metadata } from './database.js';
import { MemoryDatabase } from './memory.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_async');

const DATABASE_VERSION = 2;

/** Wait before writing, so a burst of changes becomes one write */
const SAVE_DELAY = 1000;

/** Time in µs before serialization yields to the main loop */
const SLICE = 5000;

interface JsonClipboardEntry {
	type: string;
	content: string;
	pinned: boolean;
	tag: string | null;
	datetime: string;
	metadata: Metadata | null;
	title: string | undefined;
}

interface JsonDatabaseModel {
	version: number;
	entries: JsonClipboardEntry[];
}

/** The loads and writes of each file, so a new instance does not read a file that is still being written */
const fileJobs = new Map<string, { count: number; tail: Promise<void> }>();

/** Runs the job in this tick when the file is idle, so that disabling writes immediately */
function enqueue(path: string, job: () => Promise<void>): Promise<void> {
	const jobs = fileJobs.get(path) ?? { count: 0, tail: Promise.resolve() };
	fileJobs.set(path, jobs);

	const run = jobs.count++ === 0 ? job() : jobs.tail.then(job);
	jobs.tail = run
		.catch(() => {})
		.then(() => {
			jobs.count--;
		});
	return run;
}

function idle(): Promise<void> {
	return new Promise((resolve) => {
		GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			resolve();
			return GLib.SOURCE_REMOVE;
		});
	});
}

function record(entry: ClipboardEntry): JsonClipboardEntry {
	return {
		type: entry.type,
		content: entry.content,
		pinned: entry.pinned,
		tag: entry.tag,
		datetime: entry.datetime.to_utc()!.format_iso8601()!,
		metadata: entry.metadata,
		title: entry.title || undefined,
	};
}

/**
 * JSON database.
 *
 * The file has the same shape as before, so an older version of the extension can read it.
 */
export class JsonDatabase extends MemoryDatabase {
	private pending = false;
	private timer = 0;
	private loaded = false;
	private closed = false;

	constructor(
		private ext: CopyousExtension,
		private file: Gio.File,
	) {
		super();
	}

	private path(): string {
		return this.file.get_path() ?? this.file.get_uri();
	}

	public override async init(): Promise<void> {
		// Wait for a write started by the previous instance of this file
		await enqueue(this.path(), () => this.load());
	}

	private async load(): Promise<void> {
		if (this.file.query_exists(null)) {
			const [contents] = await this.file.load_contents_async(null);
			const document = JSON.parse(new TextDecoder().decode(contents)) as JsonDatabaseModel;
			let deadline = GLib.get_monotonic_time() + SLICE;

			for (const entry of document.entries) {
				const clipboardEntry = new ClipboardEntry(
					this.nextId++,
					entry.type as ItemType,
					entry.content,
					entry.pinned,
					entry.tag as Tag | null,
					GLib.DateTime.new_from_iso8601(entry.datetime, GLib.TimeZone.new_utc()),
					entry.metadata,
					entry.title,
				);
				this.stored.set(clipboardEntry.id, clipboardEntry);

				if (GLib.get_monotonic_time() >= deadline) {
					// eslint-disable-next-line no-await-in-loop
					await idle();
					deadline = GLib.get_monotonic_time() + SLICE;
				}
			}
		}

		this.loaded = true;
	}

	public override close(): Promise<void> {
		if (this.timer) GLib.source_remove(this.timer);
		this.timer = 0;
		this.closed = true;
		if (!this.loaded) return Promise.resolve();

		// Serialize here, in this tick: the shell can stop as soon as disable() returns
		return enqueue(this.path(), () => this.writeFinal());
	}

	/** Writes immediately. clear() uses this, because logout does not wait a second. */
	public saveNow(): void {
		if (this.timer) GLib.source_remove(this.timer);
		this.timer = 0;
		if (!this.pending) return;

		const entries = [...this.stored.values()];
		this.pending = false;
		void enqueue(this.path(), () => this.write(entries, false));
	}

	public override async insert(
		type: ItemType,
		content: string,
		metadata: Metadata | null = null,
	): Promise<ClipboardEntry | null> {
		const entry = await super.insert(type, content, metadata);
		if (entry) this.schedule();
		return entry;
	}

	public override async updateProperty(
		entry: ClipboardEntry,
		property: Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>,
	): Promise<void> {
		await super.updateProperty(entry, property);
		this.schedule();
	}

	public override async delete(ids: number[]): Promise<void> {
		if (ids.length === 0) return;

		await super.delete(ids);
		this.schedule();
	}

	private schedule(): void {
		this.pending = true;
		if (this.closed || this.timer) return;

		this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY, () => {
			this.timer = 0;
			const entries = [...this.stored.values()];
			this.pending = false;
			void enqueue(this.path(), () => this.write(entries, true)).then(() => {
				if (this.pending) this.schedule();
			});
			return GLib.SOURCE_REMOVE;
		});
	}

	private async writeFinal(): Promise<void> {
		while (this.pending) {
			const entries = [...this.stored.values()];
			this.pending = false;
			// eslint-disable-next-line no-await-in-loop
			await this.write(entries, false);
		}
	}

	private async write(entries: ClipboardEntry[], yieldDuring: boolean): Promise<void> {
		try {
			const pieces = ['{"version":', String(DATABASE_VERSION), ',"entries":['];
			let deadline = GLib.get_monotonic_time() + SLICE;
			for (const [index, entry] of entries.entries()) {
				if (index > 0) pieces.push(',');
				pieces.push(JSON.stringify(record(entry)));

				if (yieldDuring && GLib.get_monotonic_time() >= deadline) {
					// eslint-disable-next-line no-await-in-loop
					await idle();
					deadline = GLib.get_monotonic_time() + SLICE;
				}
			}
			pieces.push(']}');

			const dir = this.file.get_parent();
			if (dir && !dir.query_exists(null)) dir.make_directory_with_parents(null);

			const bytes = new TextEncoder().encode(pieces.join(''));
			await this.file.replace_contents_async(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
		} catch (error) {
			this.ext.logger?.error('Failed to save JSON database', error);
		}
	}
}
