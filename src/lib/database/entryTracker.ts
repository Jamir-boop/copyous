import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import type Gda from 'gi://Gda';
import Gio from 'gi://Gio';

import type CopyousExtension from '../../extension.js';
import { ItemType, getDefaultDatabaseFile, getImagePreviewPath } from '../common/constants.js';
import { ClipboardHistory, DatabaseBackend } from '../common/settings.js';
import { getLinkImagePath } from '../misc/link.js';
import { ClipboardEntry, Database, Metadata } from './database.js';
import { GdaDatabase } from './gda.js';
import { JsonDatabase } from './json.js';
import { MemoryDatabase } from './memory.js';

Gio._promisify(Gio.File.prototype, 'delete_async');

type EntryProperty = Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>;

export class ClipboardEntryTracker {
	private _database: Database | undefined;
	private _entries: Map<number, ClipboardEntry> = new Map();
	private _fromDefault: boolean = false;
	private stopped = false;
	private initPromise: Promise<void> = Promise.resolve();

	constructor(private ext: CopyousExtension) {}

	get shouldInit(): boolean {
		if (this._fromDefault) {
			this._fromDefault = false;
			return false;
		}

		return true;
	}

	async init(): Promise<ClipboardEntry[]> {
		const run = this.initPromise.then(() => (this.stopped ? [] : this.reload()));
		this.initPromise = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	public async destroy() {
		this.stopped = true;
		await this.closeDatabase();
	}

	/**
	 * Inserts an entry into the database
	 * @param type The type of the entry
	 * @param content The content of the entry
	 * @param metadata The metadata of the entry
	 * @returns The inserted entry or null if the entry could not be inserted or is already tracked
	 */
	public async insert(
		type: ItemType,
		content: string,
		metadata: Metadata | null = null,
	): Promise<ClipboardEntry | null> {
		await this.initPromise;
		if (this.stopped || !this._database) return null;

		const existing = this.find(type, content);
		if (existing) {
			existing.datetime = GLib.DateTime.new_now_utc();
			return null;
		}

		const entry = await this._database.insert(type, content, metadata);
		if (this.stopped || !entry) return null;

		this.track(entry);
		void this.deleteOldest().catch((error) => this.report(error));
		return entry;
	}

	public async clear(history: ClipboardHistory | null = null) {
		if (this.stopped || !this._database) return;

		history ??= this.ext.settings.get_enum('clipboard-history');
		const ids = [...this._entries.values()]
			.filter((entry) => this.removedByClear(entry, history))
			.map((entry) => entry.id);
		await this._database.delete(ids);
		if (this._database instanceof JsonDatabase) this._database.saveNow();
		if (this.stopped) return;

		for (const id of ids) this.deleteFromDatabase(id);
	}

	public checkOldest(): boolean {
		const minutes = this.ext.settings.get_int('history-time');
		if (minutes === 0) return false;

		const olderThan = GLib.DateTime.new_now_utc().add_minutes(-minutes)!;
		for (const entry of this._entries.values()) {
			if (entry.pinned || entry.tag) continue;
			if (entry.datetime.compare(olderThan) < 0) return true;
		}

		return false;
	}

	public async deleteOldest() {
		if (this.stopped || !this._database) return;

		const ids = this.expiredIds();
		if (ids.length === 0) return;

		await this._database.delete(ids);
		if (this.stopped) return;

		for (const id of ids) this.deleteFromDatabase(id);
	}

	private async reload(): Promise<ClipboardEntry[]> {
		const kept = this._database ? [...this._entries.values()].filter((entry) => entry.pinned || entry.tag) : [];

		if (this._database) {
			if (this.ext.settings.get_enum('clipboard-history') === ClipboardHistory.Clear) {
				await this.clear(ClipboardHistory.KeepPinnedAndTagged);
				if (this.stopped || !this._database) return [];

				// Without the 'delete' signal, so the image files stay for the new database
				await this._database.delete(kept.map((entry) => entry.id));
			} else {
				await this.clear();
			}
			if (this.stopped) return [];
			await this.closeDatabase();
		}
		if (this.stopped) return [];

		// Drop entries of the database that was just closed, including ones its clear() kept
		this._entries = new Map();

		const backend: DatabaseBackend = this.ext.settings.get_enum('database-backend');
		const file = this.getFile();
		const dir = file.get_parent()!;
		const fileName = file.get_basename()!.replace(/(\.db|\.json)$/, '');
		const dbFile = dir.get_child(`${fileName}.db`);
		const jsonFile = dir.get_child(`${fileName}.json`);

		// Default database strategy is as followed:
		// 1. (memory)  in-memory-database (deprecated) set to true
		// 2. (sqlite)  .db file exists
		// 3. (json)    .json file exists
		// 4. (sqlite)  sqlite backend can be loaded
		// 5. (json)    json backend can be loaded
		// 6. fallback to in-memory
		let entries: ClipboardEntry[] | null = null;
		if (backend === DatabaseBackend.Default) {
			if (this.ext.settings.get_boolean('in-memory-database')) {
				this.ext.logger?.log('Set default database backend to in-memory');
				entries = await this.initMemory();
			} else {
				// Setting the backend reloads, and that reload must not start another one
				this._fromDefault = true;
				if (dbFile.query_exists(null)) {
					entries = await this.initSqlite(dbFile, true);
					if (!this.stopped) this.ext.settings?.set_enum('database-backend', DatabaseBackend.Sqlite);
					this.ext.logger?.log('Set default database backend to SQLite');
				} else if (jsonFile.query_exists(null)) {
					entries = await this.initJson(jsonFile);
					if (!this.stopped) this.ext.settings?.set_enum('database-backend', DatabaseBackend.Json);
					this.ext.logger?.log('Set default database backend to JSON');
				} else {
					entries = await this.initSqlite(dbFile, false);
					if (entries !== null) {
						if (!this.stopped) this.ext.settings?.set_enum('database-backend', DatabaseBackend.Sqlite);
						this.ext.logger?.log('Set default database backend to SQLite');
					} else {
						entries = await this.initJson(jsonFile);
						if (entries !== null) {
							if (!this.stopped) this.ext.settings?.set_enum('database-backend', DatabaseBackend.Json);
							this.ext.logger?.log('Set default database backend to JSON');
						} else {
							entries = await this.initMemory();
							if (!this.stopped) this.ext.settings?.set_enum('database-backend', DatabaseBackend.Memory);
							this.ext.logger?.log('Set default database backend to in-memory');
						}
					}
				}
			}
		} else if (backend === DatabaseBackend.Sqlite) {
			entries = await this.initSqlite(dbFile, true);
		} else if (backend === DatabaseBackend.Json) {
			entries = await this.initJson(jsonFile);
		}

		if (this.stopped) return [];

		entries ??= await this.initMemory();
		// Before track(), so notify does not write the same change again
		await this.mergeKept(kept, entries);
		if (this.stopped) return [];

		this.track(...entries);
		await this.deleteOldest();
		return this.stopped ? [] : [...this._entries.values()];
	}

	/** Adds the pinned and tagged entries of the previous database to the one that was just opened */
	private async mergeKept(kept: ClipboardEntry[], entries: ClipboardEntry[]) {
		for (const old of kept) {
			let entry = entries.find((item) => item.type === old.type && item.content === old.content);
			if (!entry) {
				// eslint-disable-next-line no-await-in-loop
				entry = (await this._database?.insert(old.type, old.content, old.metadata)) ?? undefined;
				if (!entry) continue;
				entries.push(entry);
			}

			for (const property of ['pinned', 'tag', 'title', 'datetime'] as const) {
				// Do not unpin or untag an entry that the new database already has
				if (!old[property]) continue;

				Object.assign(entry, { [property]: old[property] });
				// One at a time: libgda statements time out when many are queued
				// eslint-disable-next-line no-await-in-loop
				await this._database?.updateProperty(entry, property);
			}
		}
	}

	private async closeDatabase() {
		const database = this._database;
		this._database = undefined;
		await database?.close();
	}

	private getFile(): Gio.File {
		const environment = GLib.get_environ();
		const debugPath = GLib.environ_getenv(environment, 'DEBUG_COPYOUS_DBPATH');
		if (debugPath) {
			this.ext.logger?.log('Using debug database');
			return Gio.File.new_for_path(debugPath);
		}

		const location = this.ext.settings.get_string('database-location');
		return location ? Gio.File.new_for_path(location) : getDefaultDatabaseFile(this.ext, DatabaseBackend.Default);
	}

	private async initSqlite(file: Gio.File, showError: boolean): Promise<ClipboardEntry[] | null> {
		try {
			const environment = GLib.get_environ();
			const gdaVersion = GLib.environ_getenv(environment, 'DEBUG_COPYOUS_GDA_VERSION');
			if (gdaVersion) imports.package.require({ Gda: gdaVersion });
		} catch (error) {
			this.ext.logger?.warn(error);
		}

		let gda: typeof Gda;
		try {
			gda = (await import('gi://Gda')).default;
		} catch {
			if (this.stopped) return null;
			this.ext.logger?.error('Failed to load Gda');

			if (showError && !this.ext.settings?.get_boolean('disable-gda-warning')) {
				this.ext.notificationManager?.warning(
					_('Failed to load Gda'),
					_('Clipboard history will be disabled'),
					[_('Disable Warning'), () => this.ext.settings?.set_boolean('disable-gda-warning', true)],
				);
			}
			return null;
		}

		if (this.stopped) return null;

		try {
			this.ext.logger?.log(`Using Gda ${gda.__version__} database`);
			this._database = new GdaDatabase(this.ext, gda, file);
			await this._database.init();
			if (this.stopped) return null;
			return await this._database.entries();
		} catch (error) {
			if (!this.stopped) {
				this.ext.logger?.error('Failed to load Gda');
				this.ext.notificationManager?.warning(_('Failed to load Gda'), _('Clipboard history will be disabled'));
			}
			await this.closeDatabase();
			return null;
		}
	}

	private async initJson(file: Gio.File): Promise<ClipboardEntry[] | null> {
		try {
			this.ext.logger?.log('Using JSON database');
			this._database = new JsonDatabase(this.ext, file);
			await this._database.init();
			if (this.stopped) return null;
			return await this._database.entries();
		} catch (error) {
			if (!this.stopped) {
				this.ext.logger?.error('Failed to initialize JSON database', error);
				this.ext.notificationManager?.warning(
					_('Failed to load JSON'),
					_('Clipboard history will be disabled'),
				);
			}
			await this.closeDatabase();
			return null;
		}
	}

	private async initMemory(): Promise<ClipboardEntry[]> {
		this.ext.logger?.log('Using in-memory database');
		this._database = new MemoryDatabase();
		await this._database.init();
		return [];
	}

	private find(type: ItemType, content: string, except?: ClipboardEntry): ClipboardEntry | undefined {
		for (const entry of this._entries.values()) {
			if (entry !== except && entry.type === type && entry.content === content) return entry;
		}
		return undefined;
	}

	private removedByClear(entry: ClipboardEntry, history: ClipboardHistory): boolean {
		if (history === ClipboardHistory.KeepAll) return false;
		if (history === ClipboardHistory.KeepPinnedAndTagged) return !(entry.pinned || entry.tag);
		return true;
	}

	/** Unpinned, untagged entries past the length or the time limit. Equal dates keep the earlier id. */
	private expiredIds(): number[] {
		const keep = this.ext.settings.get_int('history-length');
		const minutes = this.ext.settings.get_int('history-time');
		const olderThan = minutes > 0 ? dateNumber(GLib.DateTime.new_now_utc().add_minutes(-minutes)!) : 0;
		const unprotected: { id: number; date: number }[] = [];
		let expired = 0;
		for (const entry of this._entries.values()) {
			if (entry.pinned || entry.tag) continue;
			const date = dateNumber(entry.datetime);
			unprotected.push({ id: entry.id, date });
			if (olderThan !== 0 && date < olderThan) expired++;
		}
		if (unprotected.length <= keep && expired === 0) return [];

		unprotected.sort((a, b) => b.date - a.date || a.id - b.id);
		const ids = new Set(unprotected.slice(keep).map((entry) => entry.id));
		if (expired > 0) {
			for (const entry of unprotected) {
				if (entry.date < olderThan) ids.add(entry.id);
			}
		}
		return [...ids];
	}

	private track(...entries: ClipboardEntry[]) {
		for (const entry of entries) {
			entry.connect('notify', (_object, param: GObject.ParamSpec) => {
				// The id can belong to a different entry after the database is replaced
				if (this._entries.get(entry.id) !== entry) return;

				const property = param.get_name() as EntryProperty;
				if (property === 'content') {
					const conflict = this.find(entry.type, entry.content, entry);
					if (conflict) {
						conflict.datetime = entry.datetime;
						entry.emit('delete');
						return;
					}
				}

				void this._database?.updateProperty(entry, property).catch((error) => this.report(error));
			});
			entry.connect('delete', () => this.delete(entry));
			this._entries.set(entry.id, entry);
		}
	}

	private delete(entry: ClipboardEntry) {
		// A newer database can reuse the id. Only that entry may be removed.
		if (this._entries.get(entry.id) === entry) {
			this._entries.delete(entry.id);
			void this._database?.delete([entry.id]).catch((error) => this.report(error));
		} else if (this._entries.has(entry.id)) {
			return;
		}

		void this.removeFiles(entry).catch((error) => this.report(error));
	}

	private async removeFiles(entry: ClipboardEntry) {
		if (entry.type === ItemType.Image) {
			const file = Gio.File.new_for_uri(entry.content);
			await Promise.all([removeFile(file), removeFile(getImagePreviewPath(this.ext, file))]);
			return;
		}

		if (entry.type === ItemType.Link && entry.metadata) {
			const metadata: { image: string | null } = { image: null, ...entry.metadata };
			const file = metadata.image ? getLinkImagePath(this.ext, metadata.image) : null;
			if (file) await removeFile(file);
		}
	}

	private deleteFromDatabase(id: number) {
		const entry = this._entries.get(id);
		if (!entry) return;

		this._entries.delete(id);
		entry.emit('delete');
	}

	private report(error: unknown) {
		if (!this.stopped) this.ext.logger?.error(error);
	}
}

function dateNumber(date: GLib.DateTime): number {
	return date.to_unix() * 1e6 + date.get_microsecond();
}

/** Deletes a file and treats a missing file as success, without checking first. */
async function removeFile(file: Gio.File): Promise<void> {
	try {
		await file.delete_async(GLib.PRIORITY_DEFAULT, null);
	} catch (error) {
		if (error instanceof GLib.Error && error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return;
		throw error;
	}
}
