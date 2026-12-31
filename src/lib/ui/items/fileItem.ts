import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import type CopyousExtension from '../../../extension.js';
import { registerClass } from '../../common/gjs.js';
import { globToRegex } from '../../common/glob.js';
import { Icon } from '../../common/icons.js';
import { FileItemSettings, FilePreviewType, FilePreviewVisibility } from '../../common/settings.js';
import { ClipboardEntry } from '../../database/database.js';
import { ContentInfo, createFileInfo } from '../components/contentInfo.js';
import {
	ContentPreview,
	FileDetails,
	FileType,
	ImagePreview,
	TextPreview,
	ThumbnailPreview,
	queryFileDetails,
	tryCreateFilePreview,
} from '../components/contentPreview.js';
import { SearchQuery } from '../searchEntry.js';
import { ClipboardItem } from './clipboardItem.js';

/** Gets the path of a file, or the URI if the path is not valid UTF-8 */
export function getPathOrUri(file: Gio.File): string {
	try {
		return file.get_path() ?? file.get_uri();
	} catch {
		return file.get_uri();
	}
}

export function formatFile(file: Gio.File): string {
	try {
		const relative = Gio.File.new_for_path(GLib.get_home_dir()).get_relative_path(file);
		if (relative !== null) return `~/${relative}`;
	} catch {
		// The path is not valid UTF-8
	}

	return getPathOrUri(file);
}

@registerClass()
export class FileItem extends ClipboardItem {
	private readonly fileItemSettings: FileItemSettings;

	private _filePreviewVisibility: FilePreviewVisibility = FilePreviewVisibility.Hidden;
	private _filePreviewTypes: FilePreviewType = FilePreviewType.All;
	private _filePreviewExclusionPatterns: string[] = [];
	private _filePreviewExclusionRegex: RegExp | null = null;

	private readonly _file: St.Label;
	private _fileDetails?: FileDetails | null;
	private _filePreview?: ContentPreview | null;
	private _fileInfo?: ContentInfo;

	private readonly _cancellable: Gio.Cancellable = new Gio.Cancellable();
	private _update: Promise<void> = Promise.resolve();

	constructor(ext: CopyousExtension, entry: ClipboardEntry) {
		super(ext, entry, Icon.File, _('File'));

		this.fileItemSettings = this.ext.settings.get_child('file-item');

		// The destroy method is not called when a parent is destroyed
		this.connect('destroy', () => this._cancellable.cancel());

		this.add_style_class_name('file-item');

		this._file = new St.Label({
			style_class: 'file-item-file',
			text: formatFile(Gio.File.new_for_uri(this.entry.content)),
			y_align: Clutter.ActorAlign.START,
			y_expand: true,
		});
		this._file.clutter_text.line_wrap = true;
		this._file.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
		this._content.add_child(this._file);

		// Bind properties
		// One update at a time, since two updates would both add a preview
		const logger = this.ext.logger;
		const update = () => {
			this._update = this._update.then(() => this.updateFilePreview()).catch(logger.error.bind(logger));
		};
		this.fileItemSettings.connectObject('changed', update, this);
		update();
	}

	public override search(query: SearchQuery): void {
		const file = this.entry.content.substring('file://'.length);
		this.visible = query.matchesEntry(this.visible, this.entry, file, this._file.text);
	}

	private async updateFilePreview() {
		if (this._cancellable.is_cancelled()) return;

		this._filePreviewVisibility = this.fileItemSettings.get_enum('file-preview-visibility');
		this._filePreviewTypes = this.fileItemSettings.get_flags('file-preview-types');
		this._filePreviewExclusionPatterns = this.fileItemSettings.get_strv('file-preview-exclusion-patterns');

		if (this._filePreviewExclusionPatterns.length > 0) {
			try {
				this._filePreviewExclusionRegex = new RegExp(globToRegex(...this._filePreviewExclusionPatterns));
			} catch {
				this._filePreviewExclusionRegex = null;
			}
		} else {
			this._filePreviewExclusionRegex = null;
		}

		if (this._fileDetails === undefined && this._filePreviewVisibility !== FilePreviewVisibility.Hidden) {
			this._fileDetails = await queryFileDetails(Gio.File.new_for_uri(this.entry.content), this._cancellable);
			if (this._cancellable.is_cancelled()) return;
		}

		if (this._filePreviewVisibility !== FilePreviewVisibility.FileInfoOnly) await this.configureFilePreview();

		const previewVisible = this._filePreview != null && this.showFilePreview();
		const showInfo =
			this._filePreviewVisibility === FilePreviewVisibility.FileInfoOnly ||
			this._filePreviewVisibility === FilePreviewVisibility.FilePreviewAndFileInfo ||
			(this._filePreviewVisibility === FilePreviewVisibility.FilePreviewOrFileInfo && !previewVisible);
		if (showInfo) await this.configureFileInfo();
		this.configureVisibility();
	}

	private showFilePreview(): boolean {
		if (
			this._filePreviewVisibility === FilePreviewVisibility.Hidden ||
			this._filePreviewVisibility === FilePreviewVisibility.FileInfoOnly
		) {
			return false;
		}

		if (this._filePreview) {
			if (this._filePreview instanceof TextPreview) {
				if ((this._filePreviewTypes & FilePreviewType.Text) === 0) return false;
			} else if (this._filePreview instanceof ThumbnailPreview) {
				if ((this._filePreviewTypes & FilePreviewType.Thumbnail) === 0) return false;
			} else if (this._filePreview instanceof ImagePreview) {
				if ((this._filePreviewTypes & FilePreviewType.Image) === 0) return false;
			}
		} else if (this._fileDetails) {
			if (this._fileDetails.fileType === FileType.Text) {
				if ((this._filePreviewTypes & FilePreviewType.Text) === 0) return false;
			} else if (this._fileDetails.fileType === FileType.Image) {
				if ((this._filePreviewTypes & FilePreviewType.Image) === 0) return false;
			} else if (this._fileDetails.thumbnail != null) {
				if ((this._filePreviewTypes & FilePreviewType.Thumbnail) === 0) return false;
			}
		}

		return !this._filePreviewExclusionRegex?.test(this.entry.content);
	}

	private async configureFilePreview() {
		if (this._cancellable.is_cancelled()) return;
		if (this._filePreview == null && this.showFilePreview()) {
			const details = this._fileDetails;
			if (!details) return;

			const preview = await tryCreateFilePreview(
				this.ext,
				Gio.File.new_for_uri(this.entry.content),
				details.fileType,
				details.thumbnail,
				this._cancellable,
			);
			if (this._cancellable.is_cancelled()) {
				preview?.destroy();
				return;
			}

			this._filePreview = preview;
			if (this._filePreview) {
				this._content.insert_child_above(this._filePreview, this._file);
				this.configureVisibility();

				if (this._filePreview instanceof TextPreview) {
					this.ext.settings.connectObject(
						'changed::tab-width',
						() => this.configureFilePreview().catch((error) => this.ext.logger.error(error)),
						this,
					);
				} else if (this._filePreview instanceof ImagePreview) {
					// Hover effect
					this.bind_property('active', this._filePreview, 'active', GObject.BindingFlags.DEFAULT);
				}
			}
		}

		if (this._filePreview) {
			if (this._filePreview instanceof TextPreview) {
				this._filePreview.syntaxHighlighting = this.fileItemSettings.get_boolean('syntax-highlighting');
				this._filePreview.showLineNumbers = this.fileItemSettings.get_boolean('show-line-numbers');
				this._filePreview.tabWidth = this.ext.settings.get_int('tab-width');
			} else if (this._filePreview instanceof ImagePreview) {
				this._filePreview.backgroundSize = this.fileItemSettings.get_enum('background-size');
			}
		}
	}

	private async configureFileInfo() {
		if (this._cancellable.is_cancelled()) return;

		if (
			this._fileInfo === undefined &&
			this._filePreviewVisibility !== FilePreviewVisibility.Hidden &&
			this._filePreviewVisibility !== FilePreviewVisibility.FilePreviewOnly
		) {
			const info = await createFileInfo(
				this.ext,
				Gio.File.new_for_uri(this.entry.content),
				this._fileDetails ?? null,
				this._cancellable,
			);
			if (this._cancellable.is_cancelled()) {
				info.destroy();
				return;
			}

			this._fileInfo = info;
			this._content.add_child(this._fileInfo);
			this.configureVisibility();
		}
	}

	private configureVisibility() {
		if (this._cancellable.is_cancelled()) return;

		// File preview
		const showFilePreview = this.showFilePreview();
		if (this._filePreview && showFilePreview) {
			this._file.y_expand = false;
			this._file.clutter_text.line_wrap = false;
			this._file.clutter_text.ellipsize = Pango.EllipsizeMode.START;
			this._filePreview.visible = true;
		} else {
			this._file.y_expand = true;
			this._file.clutter_text.line_wrap = true;
			this._file.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
			if (this._filePreview) {
				this._filePreview.visible = false;
			}
		}

		// File info
		if (this._fileInfo != null) {
			if (
				this._filePreviewVisibility !== FilePreviewVisibility.Hidden &&
				this._filePreviewVisibility !== FilePreviewVisibility.FilePreviewOnly
			) {
				this._fileInfo.visible = !(
					this._filePreview &&
					showFilePreview &&
					this._filePreviewVisibility === FilePreviewVisibility.FilePreviewOrFileInfo
				);
			} else {
				this._fileInfo.visible = false;
			}
		}
	}

	override destroy() {
		this.fileItemSettings.disconnectObject(this);
		this._cancellable.cancel();

		super.destroy();
	}
}
