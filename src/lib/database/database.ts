import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import { ItemType, Tag } from '../common/constants.js';
import { int32ParamSpec, registerClass } from '../common/gjs.js';
import type { SignalMethods } from '../common/gjs.js';

/**
 * Metadata.
 */
export type Metadata = CodeMetadata | FileMetadata | LinkMetadata;

/**
 * Programming language.
 */
export interface Language {
	id: string;
	name: string;
}

/**
 * Code metadata.
 */
export interface CodeMetadata {
	language: Language | null;
}

/**
 * File operation.
 */
export const FileOperation = {
	Copy: 'copy',
	Cut: 'cut',
} as const;

export type FileOperation = (typeof FileOperation)[keyof typeof FileOperation];

/**
 * File metadata.
 */
export interface FileMetadata {
	operation: FileOperation;
}

/**
 * Link metadata.
 */
export interface LinkMetadata {
	title: string | null;
	description: string | null;
	image: string | null;
}

/**
 * Clipboard entry.
 */
const ClipboardEntrySignals = {
	delete: {},
} as const;

@registerClass({
	Properties: {
		id: int32ParamSpec('id', GObject.ParamFlags.READABLE, 0),
		type: GObject.ParamSpec.string('type', null, null, GObject.ParamFlags.READWRITE, ItemType.Text),
		content: GObject.ParamSpec.string('content', null, null, GObject.ParamFlags.READWRITE, ''),
		pinned: GObject.ParamSpec.boolean('pinned', null, null, GObject.ParamFlags.READWRITE, false),
		tag: GObject.ParamSpec.string('tag', null, null, GObject.ParamFlags.READWRITE, ''),
		datetime: GObject.ParamSpec.boxed('datetime', null, null, GObject.ParamFlags.READWRITE, GLib.DateTime),
		metadata: GObject.ParamSpec.jsobject('metadata', null, null, GObject.ParamFlags.READWRITE),
		title: GObject.ParamSpec.string('title', null, null, GObject.ParamFlags.READWRITE, ''),
	},
	Signals: ClipboardEntrySignals,
})
export class ClipboardEntry extends GObject.Object {
	declare connect: SignalMethods<this, typeof ClipboardEntrySignals>['connect'];
	declare emit: SignalMethods<this, typeof ClipboardEntrySignals>['emit'];

	private readonly _id: number;
	declare type: ItemType;
	declare content: string;
	declare pinned: boolean;
	declare tag: Tag | null;
	declare datetime: GLib.DateTime;
	declare metadata: Metadata | null;
	declare title: string;

	constructor(
		id: number,
		type: ItemType,
		content: string,
		pinned: boolean,
		tag: Tag | null,
		datetime: GLib.DateTime,
		metadata: Metadata | null = null,
		title: string = '',
	) {
		super();

		this._id = id;
		this.type = type;
		this.content = content;
		this.pinned = pinned;
		this.tag = tag;
		this.datetime = datetime;
		this.metadata = metadata;
		this.title = title;
	}

	get id() {
		return this._id;
	}
}

/**
 * Clipboard database
 */
export interface Database {
	/**
	 * Initializes the database
	 */
	init(): Promise<void>;

	/**
	 * Close the connection to the database.
	 */
	close(): Promise<void>;

	/**
	 * Gets the entries of the database.
	 */
	entries(): Promise<ClipboardEntry[]>;

	/**
	 * Inserts an entry into the database.
	 * @param type The type of the entry.
	 * @param content The content of the entry.
	 * @param metadata Metadata of the entry.
	 * @returns The inserted entry or null if the insertion failed.
	 */
	insert(type: ItemType, content: string, metadata: Metadata | null): Promise<ClipboardEntry | null>;

	/**
	 * Stores a property that was changed on an entry.
	 * @param entry The entry to update the property of.
	 * @param property The property of the entry to update.
	 */
	updateProperty<K extends Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>>(
		entry: ClipboardEntry,
		property: K,
	): Promise<void>;

	/**
	 * Deletes entries from the database.
	 * @param ids The ids to delete.
	 */
	delete(ids: number[]): Promise<void>;
}
