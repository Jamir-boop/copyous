import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import type CopyousExtension from '../../extension.js';
import { Color } from '../common/color.js';
import { ItemType, getImagesPath } from '../common/constants.js';
import type { SignalMethods } from '../common/gjs.js';
import { registerClass } from '../common/gjs.js';
import { ClipboardEntry, FileOperation, Metadata } from '../database/database.js';
import { ClipboardEntryTracker } from '../database/entryTracker.js';
import { Keyboard } from './keyboard.js';
import { detectLanguage } from './languageDetection.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Meta.Selection.prototype, 'transfer_async');

const MimeTypes = {
	Text: ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'],
	Image: ['image/png', 'image/jxl', 'image/webp', 'image/avif', 'image/jpeg'],
	File: ['x-special/gnome-copied-files', 'text/uri-list'],
	Sensitive: ['x-kde-passwordManagerHint'],
} as const;

/** Time in ms that later copies wait for a slow client, so that they are saved in copy order. */
const READ_TIMEOUT = 500;

export const ContentType = {
	Text: 0,
	Image: 1,
	File: 2,
} as const;

export type ContentType = (typeof ContentType)[keyof typeof ContentType];

type ClipboardContent =
	| { type: (typeof ContentType)['Text']; text: string }
	| { type: (typeof ContentType)['Image']; mimetype: string; data: GLib.Bytes | Uint8Array; checksum: string }
	| { type: (typeof ContentType)['File']; paths: string[]; operation: FileOperation };

interface Copy {
	/** Increases with each copy */
	serial: number;
	save: boolean;

	/** Whether the copy before this one was allowed to be saved */
	previousSave: boolean;
}

/** Decodes a file URI, or returns it unchanged if the file name is not valid UTF-8 */
export function tryDecodeURI(uri: string): string {
	try {
		// Unlike decodeURI, this also decodes # ? and ; which a file name can contain
		return decodeURIComponent(uri);
	} catch {
		return uri;
	}
}

/** Characters of a copy that language detection looks at */
const LANGUAGE_SAMPLE_LENGTH = 2000;

function contentChecksum(content: ClipboardContent): string | null {
	switch (content.type) {
		case ContentType.Text:
			return GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, content.text, -1);
		case ContentType.Image:
			return content.checksum;
		case ContentType.File: {
			const s = content.paths.map((f) => tryDecodeURI(f).substring('file://'.length)).join('\n');
			return GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, s, -1);
		}
	}
}

function isTerminalWindow(window: Meta.Window | null): boolean {
	if (!window) return false;

	const app = Shell.WindowTracker.get_default().get_window_app(window);
	const info = app?.get_app_info();
	const categories = info?.get_string('Categories') ?? '';
	return categories.split(';').includes('TerminalEmulator');
}

const ClipboardManagerSignals = {
	clipboard: {
		param_types: [ClipboardEntry.$gtype as GObject.GType<ClipboardEntry>],
	},
	text: {
		param_types: [GObject.TYPE_STRING],
	},
	image: {
		param_types: [
			GObject.TYPE_JSOBJECT as unknown as GObject.GType<Uint8Array>,
			GObject.TYPE_INT,
			GObject.TYPE_INT,
		],
	},
} as const;

@registerClass({
	Signals: ClipboardManagerSignals,
})
export class ClipboardManager extends GObject.Object {
	declare emit: SignalMethods<this, typeof ClipboardManagerSignals>['emit'];

	private textDecoder: TextDecoder | undefined = new TextDecoder();
	private textEncoder: TextEncoder | undefined = new TextEncoder();
	private graphemeSegmenter: Intl.Segmenter | undefined = new Intl.Segmenter();

	private selection: Meta.Selection;
	private clipboard: St.Clipboard;
	private keyboard: Keyboard | undefined;
	private signalId: number = -1;
	private pasteSignalId: number = -1;

	private prevClipboard: [ContentType, string] | null = null;

	/** Serial number of the last copy, since the content of a newer copy can be read before that of an older copy. */
	private copySerial: number = 0;
	private prevSerial: number = 0;

	/** The last copy, content from before the extension was enabled is not saved. */
	private lastCopy: Copy = { serial: 0, save: false, previousSave: false };

	/** Checksum of the last content that must not be saved. */
	private unsavedChecksum: string | null = null;

	/** Saves the copied items one after the other. */
	private saveQueue: Promise<void> = Promise.resolve();
	private waitId: number = -1;
	private resolveWait: ((value: boolean) => void) | undefined;
	private destroyed: boolean = false;

	/** Whether the paste target captured when the dialog opened is a terminal. */
	private savedTerminal: boolean | null = null;

	constructor(
		private ext: CopyousExtension,
		private tracker: ClipboardEntryTracker,
	) {
		super();

		this.selection = global.display.get_selection();
		this.clipboard = St.Clipboard.get_default();

		// Runs after the handler of Mutter, see ownerChanged
		this.signalId = this.selection.connect_after('owner-changed', this.ownerChanged.bind(this));

		// The current content can be a secret that was copied before the screen was locked. It is only read to set the
		// previous clipboard item, so that it is not saved when it is offered again.
		const mimeTypes = this.selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD);
		void this.readContent(mimeTypes, this.lastCopy);
	}

	public destroy() {
		this.destroyed = true;

		this.textDecoder = undefined;
		this.textEncoder = undefined;
		this.graphemeSegmenter = undefined;

		this.keyboard?.destroy();
		this.keyboard = undefined;

		if (this.signalId >= 0) this.selection.disconnect(this.signalId);
		if (this.pasteSignalId >= 0) GLib.source_remove(this.pasteSignalId);
		this.signalId = -1;
		this.pasteSignalId = -1;
		this.cancelWait();
	}

	public copyContent(content: ClipboardContent) {
		const checksum = contentChecksum(content);
		if (!checksum) return;
		this.prevClipboard = [content.type, checksum];
		this.prevSerial = ++this.copySerial;

		// Text
		if (content.type === ContentType.Text) {
			this.clipboard.set_text(St.ClipboardType.CLIPBOARD, content.text);
			if (this.ext.settings.get_boolean('sync-primary')) {
				this.clipboard.set_text(St.ClipboardType.PRIMARY, content.text);
			}
			return;
		}

		// Image
		if (content.type === ContentType.Image) {
			this.clipboard.set_content(St.ClipboardType.CLIPBOARD, content.mimetype, content.data);
			return;
		}

		// File
		if (content.type === ContentType.File) {
			const s = `${FileOperation.Copy}\n${content.paths.join('\n')}`;
			const bytes = this.textEncoder!.encode(s);
			this.clipboard.set_content(St.ClipboardType.CLIPBOARD, MimeTypes.File[0], bytes);
			return;
		}
	}

	public savePasteTarget() {
		const purpose = (Main.inputMethod as Clutter.InputMethod).content_purpose;
		this.savedTerminal =
			isTerminalWindow(global.display.focus_window) || purpose === Clutter.InputContentPurpose.TERMINAL;
	}

	public pasteContent(content: ClipboardContent) {
		const terminal = this.savedTerminal;
		this.savedTerminal = null;

		this.copyContent(content);

		if (!this.ext.settings.get_boolean('paste-on-copy')) return;

		if (this.pasteSignalId >= 0) GLib.source_remove(this.pasteSignalId);
		this.pasteSignalId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
			this.keyboard ??= new Keyboard();

			// https://github.com/Tudmotu/gnome-shell-extension-clipboard-indicator/blob/89c57703641a9d5d15f899f6e780174641911d95/extension.js#L1094
			if (
				terminal ??
				(Main.inputMethod as Clutter.InputMethod).content_purpose === Clutter.InputContentPurpose.TERMINAL
			) {
				if (content.type === ContentType.Image) {
					this.pasteSignalId = -1;
					return GLib.SOURCE_REMOVE;
				}

				this.keyboard.chord([Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_Insert]);
			} else {
				this.keyboard.chord([Clutter.KEY_Shift_L, Clutter.KEY_Insert]);
			}

			this.pasteSignalId = -1;
			return GLib.SOURCE_REMOVE;
		});
	}

	public copyText(s: string) {
		this.copyContent({ type: ContentType.Text, text: s });
		this.emit('text', s);
	}

	public pasteText(s: string) {
		this.pasteContent({ type: ContentType.Text, text: s });
	}

	public copyPng(data: Uint8Array, width: number, height: number) {
		const checksum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.MD5, data);
		if (!checksum) return;
		this.copyContent({ type: ContentType.Image, mimetype: 'image/png', data, checksum });
		this.emit('image', data, width, height);
	}

	public async copyEntry(entry: ClipboardEntry) {
		await this.handleEntry(entry, false);
	}

	public async pasteEntry(entry: ClipboardEntry) {
		await this.handleEntry(entry, true);
	}

	private async handleEntry(entry: ClipboardEntry, paste: boolean) {
		const fn = paste ? this.pasteContent.bind(this) : this.copyContent.bind(this);

		if (this.ext.settings.get_boolean('update-date-on-copy')) {
			entry.datetime = GLib.DateTime.new_now_utc();
		}

		switch (entry.type) {
			case ItemType.Text:
			case ItemType.Code:
			case ItemType.Link:
			case ItemType.Character:
			case ItemType.Color:
				return fn({ type: ContentType.Text, text: entry.content });
			case ItemType.Image:
				try {
					const image = Gio.File.new_for_uri(entry.content);
					const [contents, _etag] = await image.load_contents_async(null);
					const [contentType] = Gio.content_type_guess(image.get_path(), contents);
					const mimetype = Gio.content_type_get_mime_type(contentType);
					if (!mimetype) break;

					const checksum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.MD5, contents);
					if (!checksum) return;

					return fn({ type: ContentType.Image, mimetype, data: contents, checksum });
				} catch {
					break;
				}
			case ItemType.File:
			case ItemType.Files: {
				const paths = entry.content.split('\n');
				return fn({ type: ContentType.File, paths, operation: FileOperation.Copy });
			}
		}
	}

	private shouldSave(mimeTypes: readonly string[]): boolean {
		// Mime Type
		if (MimeTypes.Sensitive.some((value) => mimeTypes.includes(value))) {
			return false;
		}

		// WM Class
		const window = global.display.focus_window;
		if (window) {
			const exclusions = this.ext.settings.get_strv('wmclass-exclusions');
			if (window.wm_class && exclusions.includes(window.wm_class)) return false;
		}

		return !this.ext.settings.get_boolean('incognito');
	}

	private ownerChanged(
		_selection: Meta.Selection,
		selectionType: Meta.SelectionType,
		selectionSource: Meta.SelectionSource | null,
	) {
		try {
			if (selectionType !== Meta.SelectionType.SELECTION_CLIPBOARD) return;

			if (selectionSource === null) {
				// When an app closes, Mutter offers its own copy of the content while it handles this signal. In that case
				// the last copy is not a new one, so it is only saved if the original was allowed to be saved.
				if (this.selection.get_mimetypes(selectionType).length > 0) {
					this.lastCopy.save &&= this.lastCopy.previousSave;
				}
				return;
			}

			// Check this at the time of the copy, since incognito mode and the focused window can change while reading
			const mimeTypes = selectionSource.get_mimetypes();
			const save = this.shouldSave(mimeTypes);
			this.lastCopy = { serial: ++this.copySerial, save, previousSave: this.lastCopy.save };

			// Content that should not be saved is still read to set the previous clipboard item.
			// This ensures that content copied in incognito mode is not saved to history
			// after copying an item after exiting incognito mode.
			const content = this.readContent(mimeTypes, this.lastCopy);
			if (save) this.enqueue(content);
		} catch (e) {
			this.ext.logger.error(e);
		}
	}

	/**
	 * Reads the content and updates the previous clipboard item
	 * @returns The content or null if there is nothing new to save
	 */
	private async readContent(mimeTypes: readonly string[], copy: Copy): Promise<ClipboardContent | null> {
		try {
			const content = await this.getContent(mimeTypes);
			if (!content || this.destroyed) return null;

			const checksum = contentChecksum(content);
			if (!checksum) return null;
			if (!copy.save) this.unsavedChecksum = checksum;

			// A newer copy already set the previous clipboard item, but this copy must still be saved unless it is
			// content that must not be saved and that is offered again
			if (copy.serial < this.prevSerial) {
				return copy.save && checksum !== this.unsavedChecksum ? content : null;
			}
			this.prevSerial = copy.serial;

			// Check duplicate
			if (this.prevClipboard) {
				const [type, prevChecksum] = this.prevClipboard;
				if (type === content.type && prevChecksum === checksum) {
					return null;
				}

				// Do not update clipboard when clipboard ownership of a copied file is lost
				// i.e. nautilus is closed
				if (type === ContentType.File && content.type === ContentType.Text && prevChecksum === checksum) {
					return null;
				}
			}

			this.prevClipboard = [content.type, checksum];
			return copy.save ? content : null;
		} catch (e) {
			if (!this.destroyed) this.ext.logger.error(e);
			return null;
		}
	}

	private enqueue(pendingContent: Promise<ClipboardContent | null>) {
		this.saveQueue = this.saveQueue.then(() => this.saveContent(pendingContent));
	}

	private async saveContent(pendingContent: Promise<ClipboardContent | null>) {
		if (this.destroyed) return;

		try {
			const timedOut = await Promise.race([
				pendingContent.then(() => false),
				this.wait((callback) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, READ_TIMEOUT, callback)),
			]);
			if (this.destroyed) return;

			this.cancelWait();
			if (timedOut) {
				// The client can be stuck, so let later copies go first
				void pendingContent.then(() => this.enqueue(pendingContent));
				return;
			}

			const content = await pendingContent;
			if (!content || this.destroyed) return;

			const res = await this.convertContent(content);
			if (!res || this.destroyed) return;

			const [type, text, metadata] = res;

			// Not awaited, since an insert that never finishes would block all later copies
			this.tracker
				.insert(type, text, metadata)
				.then((entry) => {
					if (entry && !this.destroyed) this.emit('clipboard', entry);
				})
				.catch((e) => {
					if (!this.destroyed) this.ext.logger.error(e);
				});
		} catch (e) {
			if (!this.destroyed) this.ext.logger.error(e);
		}
	}

	/**
	 * Waits for a main loop source. Only used within the save queue, so there is at most one source at a time.
	 * @returns true when the source is dispatched or false when the wait is cancelled
	 */
	private wait(addSource: (callback: () => boolean) => number): Promise<boolean> {
		if (this.destroyed) return Promise.resolve(false);

		return new Promise((resolve) => {
			this.resolveWait = resolve;
			this.waitId = addSource(() => {
				this.waitId = -1;
				resolve(true);
				return GLib.SOURCE_REMOVE;
			});
		});
	}

	private cancelWait() {
		if (this.waitId >= 0) GLib.source_remove(this.waitId);
		this.waitId = -1;
		this.resolveWait?.(false);
		this.resolveWait = undefined;
	}

	private async getContent(mimeTypes: readonly string[]): Promise<ClipboardContent | null> {
		const getBytes = async (mimeType: string): Promise<GLib.Bytes> => {
			const out = Gio.MemoryOutputStream.new_resizable();
			await this.selection.transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD, mimeType, -1, out, null);
			out.close(null);
			return out.steal_as_bytes();
		};

		// Image
		const imageMimeType = MimeTypes.Image.find((value) => mimeTypes.includes(value));
		if (imageMimeType) {
			const data = await getBytes(imageMimeType);
			if (data.get_size() === 0) return null;

			const checksum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.MD5, data);
			if (!checksum) return null;
			return { type: ContentType.Image, mimetype: imageMimeType, data, checksum };
		}

		// File
		const fileMimeType = MimeTypes.File.find((value) => mimeTypes.includes(value));
		if (fileMimeType) {
			const bytes = (await getBytes(fileMimeType)).toArray();
			const text = this.textDecoder?.decode(bytes).trim();
			if (text) {
				const files = text
					.split('\n')
					.map((f) => f.trim())
					.filter((f) => f.length !== 0);
				const operation = files[0]?.toLowerCase();
				if (operation === FileOperation.Copy || operation === FileOperation.Cut) {
					return { type: ContentType.File, paths: files.slice(1), operation };
				} else {
					return { type: ContentType.File, paths: files, operation: FileOperation.Copy };
				}
			} else {
				return null;
			}
		}

		// Text
		const textMimeType = MimeTypes.Text.find((value) => mimeTypes.includes(value));
		if (textMimeType) {
			const bytes = (await getBytes(textMimeType)).toArray();
			const text = this.textDecoder?.decode(bytes);
			if (text && text.trim()) {
				return { type: ContentType.Text, text };
			} else {
				return null;
			}
		}

		return null;
	}

	private async convertContent(content: ClipboardContent): Promise<[ItemType, string, Metadata | null] | null> {
		if (content.type === ContentType.Text) {
			const trimmed = content.text.trim();

			// Link
			try {
				if (trimmed.startsWith('http') && GLib.uri_is_valid(trimmed, GLib.UriFlags.NONE)) {
					return [ItemType.Link, content.text, null];
				}
			} catch {
				// Ignore
			}

			// Character
			const maxCharacters = this.ext.settings.get_child('character-item').get_int('max-characters');
			if (!this.hasMoreGraphemes(trimmed, maxCharacters)) {
				return [ItemType.Character, content.text, null];
			}

			// Color
			if (Color.parse(trimmed)) {
				return [ItemType.Color, content.text, null];
			}

			// Code
			const slice = trimmed.slice(0, LANGUAGE_SAMPLE_LENGTH);
			const n = Math.max(1, slice.length / 100);
			const hljs = this.ext.hljs;
			const waitForIdle = () => this.wait((callback) => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, callback));
			const highlightResult = hljs && (await detectLanguage(hljs, slice, waitForIdle));
			if (highlightResult && highlightResult.language && highlightResult.relevance / n >= 3) {
				const id = highlightResult.language;
				const name = hljs.getLanguage(id)?.name ?? id;

				const metadata = {
					language: { id, name: id.length < name.length - 3 ? id.charAt(0) + id.slice(1) : name },
				};
				return [ItemType.Code, content.text, metadata];
			}

			// Text
			return [ItemType.Text, content.text, null];
		}

		// Image
		if (content.type === ContentType.Image) {
			try {
				const path = getImagesPath(this.ext);
				if (!path.query_exists(null)) path.make_directory_with_parents(null);

				const extension = content.mimetype.split('/')[1]!;
				const image = path.get_child(`${content.checksum}.${extension}`);
				if (!image.query_exists(null)) {
					await image.replace_contents_bytes_async(
						content.data,
						null,
						false,
						Gio.FileCreateFlags.REPLACE_DESTINATION,
						null,
					);
				}

				return [ItemType.Image, image.get_uri(), null];
			} catch {
				return null;
			}
		}

		// File
		if (content.type === ContentType.File) {
			const metadata = { operation: content.operation };
			if (content.paths.length === 1) {
				return [ItemType.File, content.paths[0]!, metadata];
			} else {
				return [ItemType.Files, content.paths.join('\n'), metadata];
			}
		}

		return null;
	}

	private hasMoreGraphemes(text: string, max: number): boolean {
		const iterator = this.graphemeSegmenter!.segment(text)[Symbol.iterator]();
		for (let i = 0; i < max; i++) iterator.next();
		return iterator.next().value !== undefined;
	}
}
