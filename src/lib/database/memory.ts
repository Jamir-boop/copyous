import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import { ItemType } from '../common/constants.js';
import { ClipboardEntry, Database, Metadata } from './database.js';

/**
 * In memory database
 */
export class MemoryDatabase implements Database {
	protected stored = new Map<number, ClipboardEntry>();
	protected nextId = 0;

	public async init(): Promise<void> {}

	public close(): Promise<void> {
		this.stored.clear();
		return Promise.resolve();
	}

	public entries(): Promise<ClipboardEntry[]> {
		return Promise.resolve([...this.stored.values()]);
	}

	public insert(type: ItemType, content: string, metadata: Metadata | null = null): Promise<ClipboardEntry | null> {
		const entry = new ClipboardEntry(
			this.nextId++,
			type,
			content,
			false,
			null,
			GLib.DateTime.new_now_utc(),
			metadata,
		);
		this.stored.set(entry.id, entry);
		return Promise.resolve(entry);
	}

	public updateProperty(
		_entry: ClipboardEntry,
		_property: Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>,
	): Promise<void> {
		// The stored object is the entry itself, so the change is already there
		return Promise.resolve();
	}

	public delete(ids: number[]): Promise<void> {
		for (const id of ids) this.stored.delete(id);
		return Promise.resolve();
	}
}
