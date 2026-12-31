import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import St from 'gi://St';

import { gettext as _, ngettext } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import type CopyousExtension from '../../extension.js';
import { ItemType } from '../common/constants.js';
import { Icon, loadIcon } from '../common/icons.js';
import { ClipboardEntry } from '../database/database.js';
import { normalizeIndentation, trim } from '../ui/components/label.js';
import { getPathOrUri } from '../ui/items/fileItem.js';
import { commonDirectory } from '../ui/items/filesItem.js';

Gio._promisify(Gio.File.prototype, 'read_async');

export class NotificationManager {
	private _source: MessageTray.Source | null = null;
	private _destroyed = false;

	constructor(private ext: CopyousExtension) {}

	destroy() {
		this._destroyed = true;
		this._source?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
	}

	private get source() {
		if (this._source) return this._source;

		this._source = new MessageTray.Source({
			title: this.ext.metadata.name,
			icon: loadIcon(this.ext, Icon.Clipboard),
		});

		this._source.connect('destroy', () => (this._source = null));
		Main.messageTray.add(this._source);
		return this._source;
	}

	public warning(title: string, body: string, ...actions: [label: string, callback: () => void][]) {
		const source = this.source;
		const notification = new MessageTray.Notification({
			source,
			title,
			body,
			gicon: loadIcon(this.ext, Icon.Warning),
		});

		for (const [label, callback] of actions) {
			notification.addAction(label, callback);
		}

		source.addNotification(notification);
	}

	public textNotification(text: string) {
		if (!this.ext.settings.get_boolean('send-notification')) return;

		const source = this.source;
		const notification = new MessageTray.Notification({
			source,
			title: _('Copied Text'),
			body: previewText(text),
			gicon: loadIcon(this.ext, Icon.Text),
			isTransient: true,
		});
		source.addNotification(notification);
	}

	public async imageNotification(bytes: GLib.Bytes | Uint8Array, width: number, height: number) {
		if (!this.ext.settings.get_boolean('send-notification')) return;

		const gicon = await loadImage(Gio.MemoryInputStream.new_from_bytes(bytes));
		if (this._destroyed) return;

		const source = this.source;
		const notification = new MessageTray.Notification({
			source,
			title: _('Copied Image'),
			body: _('Size: %d×%d px').format(width, height),
			gicon,
			isTransient: true,
		});
		source.addNotification(notification);
	}

	public async notification(entry: ClipboardEntry) {
		if (!this.ext.settings.get_boolean('send-notification')) return;

		let title: string;
		let body: string;
		let gicon: Gio.Icon | St.ImageContent;
		switch (entry.type) {
			case ItemType.Text:
				title = _('Copied Text');
				gicon = loadIcon(this.ext, Icon.Text);
				body = previewText(entry.content);
				break;
			case ItemType.Code:
				title = _('Copied Code');
				gicon = loadIcon(this.ext, Icon.Code);
				body = previewText(entry.content);
				break;
			case ItemType.Image: {
				const file = Gio.File.new_for_uri(entry.content);
				const [width, height] = await getImageSize(file);
				gicon = await loadImage(await file.read_async(GLib.PRIORITY_DEFAULT, null));
				if (this._destroyed) return;

				title = _('Copied Image');
				body = _('Size: %d×%d px').format(width, height);
				break;
			}
			case ItemType.File:
			case ItemType.Files: {
				const uris = entry.content
					.trim()
					.split('\n')
					.filter((uri) => uri.length > 0);
				const common = uris.length === 1 ? Gio.file_new_for_uri(uris[0]!) : commonDirectory(uris);

				title = ngettext('Copied %d File', 'Copied %d Files', uris.length).format(uris.length);
				body = common ? getPathOrUri(common) : '';
				gicon = loadIcon(this.ext, uris.length === 1 ? Icon.File : Icon.Folder);
				break;
			}
			case ItemType.Link:
				title = _('Copied Link');
				body = normalizeIndentation(trim(entry.content), 4);
				gicon = loadIcon(this.ext, Icon.Link);
				break;
			case ItemType.Character:
				title = _('Copied Character');
				body = normalizeIndentation(trim(entry.content), 4);
				gicon = loadIcon(this.ext, Icon.Character);
				break;
			case ItemType.Color:
				title = _('Copied Color');
				body = normalizeIndentation(trim(entry.content), 4);
				gicon = loadIcon(this.ext, Icon.Color);
				break;
		}

		const source = this.source;
		const notification = new MessageTray.Notification({ source, title, body, gicon, isTransient: true });
		source.addNotification(notification);
	}
}

/** Decodes an image in a thread. An icon for the file or the bytes would lose the aspect ratio. */
async function loadImage(stream: Gio.InputStream): Promise<St.ImageContent> {
	const pixbuf = await new Promise<GdkPixbuf.Pixbuf>((resolve, reject: (reason: Error) => void) => {
		GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 256, 256, true, null, (_source, result) => {
			try {
				resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(result));
			} catch (error) {
				reject(error as Error);
			}
		});
	}).finally(() => stream.close(null));

	const { width, height, rowstride } = pixbuf;
	const context = global.stage.context.get_backend().get_cogl_context();
	const format = pixbuf.has_alpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
	const content = new St.ImageContent({ preferred_width: width, preferred_height: height });
	content.set_bytes(context, pixbuf.get_pixels(), format, width, height, rowstride);
	return content;
}

/** Reads the size of an image in a thread, since GdkPixbuf can wait for a sandboxed image loader */
function getImageSize(image: Gio.File): Promise<[number, number]> {
	return new Promise((resolve, reject: (reason: Error) => void) => {
		GdkPixbuf.Pixbuf.get_file_info_async(image.get_path()!, null, (_source, result) => {
			try {
				const [format, width, height] = GdkPixbuf.Pixbuf.get_file_info_finish(result);
				if (!format) throw new Error('Unknown image format');
				resolve([width, height]);
			} catch (error) {
				reject(error as Error);
			}
		});
	});
}

function previewText(text: string, maxLength = 600, maxLines = 6): string {
	if (text.length <= maxLength) return text;

	// Without the rest of the text, which can be long
	const preview = text
		.slice(0, maxLength + 1)
		.split('\n', maxLines)
		.join('\n');
	return preview.length <= maxLength ? preview : `${text.slice(0, maxLength)}...`;
}
