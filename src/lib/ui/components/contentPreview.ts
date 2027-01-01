import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import St from 'gi://St';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import type CopyousExtension from '../../../extension.js';
import { ActiveState, PREVIEW_MAX_WIDTH, getImagePreviewPath } from '../../common/constants.js';
import { enumParamSpec, flagsParamSpec, registerClass } from '../../common/gjs.js';
import { Icon, loadIcon } from '../../common/icons.js';
import { BackgroundSize, FilePreviewType } from '../../common/settings.js';
import { CodeLabel, CodeLabelConstructorProps } from './codeLabel.js';

Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.File.prototype, 'replace_async');
Gio._promisify(Gio.OutputStream.prototype, 'close_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');

export const FileType = {
	Unknown: 'Unknown',
	Directory: 'Directory',
	Text: 'Text',
	Image: 'Image',
	Audio: 'Audio',
	Video: 'Video',
} as const;

export type FileType = (typeof FileType)[keyof typeof FileType];

@registerClass()
export class ContentPreview extends St.BoxLayout {
	constructor() {
		super({
			style_class: 'content-preview',
			orientation: Clutter.Orientation.VERTICAL,
			x_expand: true,
			y_expand: true,
		});
	}
}

/**
 * Images up to this size are passed to St as a background-image directly. Anything larger gets a cached
 * downscaled copy, since St crashes gnome-shell when the texture cache fails to load an image (e.g. one that
 * exceeds GL_MAX_TEXTURE_SIZE, usually 16384px), and since the rounded image box is redrawn with cairo at the
 * source resolution on every style change (~30ms for a 2516px wide screenshot vs ~2ms downscaled).
 */
const PREVIEW_MAX_HEIGHT = 4096;

/** Reads the image size without blocking the main loop */
function readImageSize(
	image: Gio.File,
	cancellable: Gio.Cancellable | null,
	callback: (size: [number, number] | null) => void,
) {
	// A remote file can have no path
	const path = image.get_path();
	if (path === null) {
		callback(null);
		return;
	}

	GdkPixbuf.Pixbuf.get_file_info_async(path, cancellable, (_source, result) => {
		let size: [number, number] | null = null;
		try {
			const [format, width, height] = GdkPixbuf.Pixbuf.get_file_info_finish(result);
			if (format !== null && width > 0 && height > 0) size = [width, height];
		} catch {
			// The size is unknown
		}
		callback(size);
	});
}

/**
 * Gets the size of a PNG from its header. GdkPixbuf.get_file_info can go through a sandboxed glycin loader, which
 * takes 100-150ms for a large screenshot, so every other format is left to {@link readImageSize}.
 * @param image The image
 * @returns The width and height, or [0, 0] when the format is not a PNG
 */
function getImageSize(image: Gio.File): [number, number] {
	try {
		const stream = image.read(null);
		const header = stream.read_bytes(24, null).toArray();
		stream.close(null);

		const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
		const ihdr = String.fromCharCode(...header.slice(12, 16));
		if (header.length === 24 && signature.every((b, i) => header[i] === b) && ihdr === 'IHDR') {
			const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
			const width = view.getUint32(16);
			const height = view.getUint32(20);
			if (width > 0 && height > 0) return [width, height];
		}
	} catch {
		// Fall back to GdkPixbuf
	}

	return [0, 0];
}

/**
 * Gets the file to use as a preview background-image. St reads it on the main loop, so a file on a network location is
 * always copied first.
 * @param ext The extension
 * @param image The original image
 * @param width The width of the original image
 * @param height The height of the original image
 * @returns The original image if it is small enough, otherwise the cached downscaled copy, and whether it exists
 */
function getPreviewFile(ext: Extension, image: Gio.File, width: number, height: number): [Gio.File, boolean] {
	if (image.is_native() && width <= PREVIEW_MAX_WIDTH && height <= PREVIEW_MAX_HEIGHT) return [image, true];

	const preview = getImagePreviewPath(ext, image);
	return [preview, preview.query_exists(null)];
}

/**
 * Creates a downscaled copy of an image. Decoding and encoding run in worker threads, since a large
 * screenshot would block the shell for several hundred milliseconds.
 * @param image The original image
 * @param preview The file to save the downscaled copy to
 * @param cancellable The cancellable
 */
async function createPreviewFile(image: Gio.File, preview: Gio.File, cancellable: Gio.Cancellable): Promise<void> {
	const previewDir = preview.get_parent()!;
	if (!previewDir.query_exists(null)) previewDir.make_directory_with_parents(null);

	// Scale to the maximum width, keeping the aspect ratio unless the image is extremely tall
	const input = await image.read_async(GLib.PRIORITY_DEFAULT, cancellable);
	const pixbuf = await new Promise<GdkPixbuf.Pixbuf>((resolve, reject: (reason: Error) => void) => {
		GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
			input,
			PREVIEW_MAX_WIDTH,
			PREVIEW_MAX_HEIGHT,
			true,
			cancellable,
			(_source, result) => {
				try {
					resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(result));
				} catch (error) {
					reject(error as Error);
				}
			},
		);
	}).finally(() => input.close(null));

	// replace() writes to a temporary file that is renamed on close, so a partial preview is never used
	const output = await preview.replace_async(
		null,
		false,
		Gio.FileCreateFlags.REPLACE_DESTINATION,
		GLib.PRIORITY_DEFAULT,
		cancellable,
	);
	await new Promise<void>((resolve, reject: (reason: Error) => void) => {
		pixbuf.save_to_streamv_async(output, 'png', ['compression'], ['1'], cancellable, (_source, result) => {
			try {
				GdkPixbuf.Pixbuf.save_to_stream_finish(result);
				resolve();
			} catch (error) {
				reject(error as Error);
			}
		});
	});
	await output.close_async(GLib.PRIORITY_DEFAULT, null);
}

@registerClass({
	Properties: {
		'background-size': enumParamSpec(
			'background-size',
			GObject.ParamFlags.READWRITE,
			BackgroundSize,
			BackgroundSize.Cover,
		),
		'active': flagsParamSpec('active', GObject.ParamFlags.WRITABLE, ActiveState, ActiveState.None),
	},
})
export class ImagePreview extends ContentPreview {
	private _backgroundSize: BackgroundSize = BackgroundSize.Cover;
	private _ratio: number | null = null;
	private _effect?: Clutter.BrightnessContrastEffect;
	private readonly _cancellable: Gio.Cancellable = new Gio.Cancellable();

	constructor(ext: CopyousExtension, image: Gio.File) {
		super();

		this.add_style_class_name('image-preview');

		// The destroy method is not called when a parent is destroyed
		this.connect('destroy', () => this._cancellable.cancel());

		const show = (size: [number, number] | null) => {
			if (this._cancellable.is_cancelled()) return;

			try {
				if (size) {
					this.showImage(ext, image, ...size);
					return;
				}
			} catch {
				// Ignore
			}
			this.showMissing(ext);
		};

		const isNative = image.is_native();
		if (isNative && !image.query_exists(null)) {
			show(null);
			return;
		}

		const size = isNative ? getImageSize(image) : null;
		if (size && size[0] > 0) show(size);
		else readImageSize(image, this._cancellable, show);
	}

	/** Shows the original image, or a downscaled copy when the original is too large */
	private showImage(ext: CopyousExtension, image: Gio.File, width: number, height: number) {
		this._ratio = height / width;

		const [previewFile, exists] = getPreviewFile(ext, image, width, height);
		const imageBox = new St.Widget({
			style_class: 'image-box',
			x_align: Clutter.ActorAlign.FILL,
			y_align: Clutter.ActorAlign.FILL,
			x_expand: true,
			y_expand: true,
		});

		const style = `background-image: url("${previewFile.get_uri()}");`;
		if (exists) {
			imageBox.style = style;
		} else {
			createPreviewFile(image, previewFile, this._cancellable)
				.then(() => {
					if (!this._cancellable.is_cancelled()) imageBox.style = style;
				})
				.catch((error: unknown) => {
					if (!this._cancellable.is_cancelled()) ext.logger.error(error);
				});
		}
		this.add_child(imageBox);

		this._effect = new Clutter.BrightnessContrastEffect();
		imageBox.add_effect(this._effect);
		this.queue_relayout();
	}

	private showMissing(ext: CopyousExtension) {
		this._ratio = null;
		this.add_style_class_name('missing-image');
		this.add_child(
			new St.Icon({
				gicon: loadIcon(ext, Icon.MissingImage),
				x_align: Clutter.ActorAlign.CENTER,
				y_align: Clutter.ActorAlign.CENTER,
				x_expand: true,
				y_expand: true,
				min_height: 0,
			}),
		);
	}

	get backgroundSize() {
		return this._backgroundSize;
	}

	set backgroundSize(backgroundSize: BackgroundSize) {
		this._backgroundSize = backgroundSize;
		this.notify('background-size');

		if (backgroundSize === BackgroundSize.Cover) {
			this.remove_style_class_name('contain');
		} else {
			this.add_style_class_name('contain');
		}
	}

	set active(active: ActiveState) {
		if (!this._effect) return;

		if ((active & ActiveState.Active) > 0) {
			this._effect.set_brightness(0.2);
		} else if ((active & ActiveState.FocusHover) === (ActiveState.FocusHover as number)) {
			this._effect.set_brightness(0.1);
		} else if (active & ActiveState.Focus || active & ActiveState.Hover) {
			this._effect.set_brightness(0.05);
		} else {
			this._effect.enabled = false;
			return;
		}

		this._effect.enabled = true;
	}

	override vfunc_get_preferred_height(for_width: number): [number, number] {
		if (this._ratio === null) return super.vfunc_get_preferred_height(for_width);

		const [min] = super.vfunc_get_preferred_height(for_width);
		return [min, Math.round(for_width * Math.clamp(this._ratio, 0.3, 1))];
	}
}

@registerClass()
export class ThumbnailPreview extends ImagePreview {}

@registerClass()
export class TextPreview extends ContentPreview {
	private _syntaxHighlighting: boolean = true;
	private _showLineNumbers: boolean = true;
	private _tabWidth: number = 4;

	get syntaxHighlighting() {
		return this._syntaxHighlighting;
	}

	set syntaxHighlighting(syntaxHighlighting: boolean) {
		this._syntaxHighlighting = syntaxHighlighting;
		(this.first_child as CodeLabel).syntaxHighlighting = syntaxHighlighting;
	}

	get showLineNumbers() {
		return this._showLineNumbers;
	}

	set showLineNumbers(showLineNumbers: boolean) {
		this._showLineNumbers = showLineNumbers;
		(this.first_child as CodeLabel).showLineNumbers = showLineNumbers;
	}

	get tabWidth() {
		return this._tabWidth;
	}

	set tabWidth(tabWidth: number) {
		this._tabWidth = tabWidth;
		(this.first_child as CodeLabel).tabWidth = tabWidth;
	}

	constructor(ext: CopyousExtension, text: string, language?: string) {
		super();

		this.add_style_class_name('text-preview');

		const props: Partial<CodeLabelConstructorProps> = { code: text };
		if (language) props.language = { id: language, name: language };
		const label = new CodeLabel(ext, props, true);
		this.add_child(label);
	}
}

/**
 * Creates a text preview by reading the first 4096 bytes
 * @returns The text preview
 */
async function createTextPreview(
	ext: CopyousExtension,
	file: Gio.File,
	cancellable: Gio.Cancellable | null,
): Promise<TextPreview> {
	const extension = file.get_uri().match(/\.(\w+)$/)?.[1];

	let stream: Gio.FileInputStream = null!;
	try {
		stream = await file.read_async(GLib.PRIORITY_DEFAULT, cancellable);
		const bytes = await stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, cancellable);
		const text = new TextDecoder().decode(bytes.toArray());
		return new TextPreview(ext, text, extension);
	} finally {
		stream.close(null);
	}
}

/** Everything one file query can tell the card */
export interface FileDetails {
	fileType: FileType;
	contentType: string | null;
	thumbnail: Gio.File | null;
	size: number;
	width?: number;
	height?: number;
}

/**
 * Reads the type, content type, size and thumbnail path of a file in one query
 * @param file The file to query
 */
export async function queryFileDetails(file: Gio.File, cancellable: Gio.Cancellable): Promise<FileDetails | null> {
	try {
		const info = await file.query_info_async(
			'standard::type,standard::size,standard::content-type,thumbnail::path',
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			cancellable,
		);

		const type = info.get_file_type();
		if (type === Gio.FileType.DIRECTORY) {
			return { fileType: FileType.Directory, contentType: null, thumbnail: null, size: 0 };
		}
		if (type !== Gio.FileType.REGULAR) {
			return { fileType: FileType.Unknown, contentType: null, thumbnail: null, size: 0 };
		}

		let contentType = info.get_content_type();
		if (contentType === null) {
			try {
				const stream = await file.read_async(GLib.PRIORITY_DEFAULT, cancellable);
				const data = await stream.read_bytes_async(64, GLib.PRIORITY_DEFAULT, cancellable);
				stream.close(null);
				contentType = Gio.content_type_guess(file.get_path(), data.toArray())[0];
			} catch {
				contentType = null;
			}
		}

		const thumbnailPath = info.get_attribute_byte_string('thumbnail::path');
		const thumbnail = thumbnailPath ? Gio.File.new_for_path(thumbnailPath) : null;

		let fileType: FileType = FileType.Unknown;
		if (contentType) {
			// Check image before text since svg is also classified as text/plain
			if (Gio.content_type_is_a(contentType, 'image/*')) fileType = FileType.Image;
			else if (Gio.content_type_is_a(contentType, 'audio/*')) fileType = FileType.Audio;
			else if (Gio.content_type_is_a(contentType, 'video/*')) fileType = FileType.Video;
			else if (Gio.content_type_is_a(contentType, 'text/plain')) fileType = FileType.Text;
		}

		const details: FileDetails = { fileType, contentType, thumbnail, size: info.get_size() };
		if (fileType === FileType.Image) {
			const size = await new Promise<[number, number] | null>((resolve) => {
				readImageSize(file, cancellable, resolve);
			});
			if (size) [details.width, details.height] = size;
		}
		return details;
	} catch {
		return null;
	}
}

/**
 * Try to create a file preview for a file type
 * @param ext The extension
 * @param file The file to create a preview for
 * @param fileType The type of the file
 * @param thumbnail The thumbnail of the file if it exists
 * @param cancellable The cancellable
 * @returns The preview, or null when it is not allowed or could not be created
 */
export async function tryCreateFilePreview(
	ext: CopyousExtension,
	file: Gio.File,
	fileType: FileType,
	thumbnail: Gio.File | null,
	cancellable: Gio.Cancellable | null = null,
): Promise<ContentPreview | null> {
	if (cancellable?.is_cancelled()) return null;
	const allowedTypes = ext.settings.get_child('file-item').get_flags('file-preview-types');

	try {
		if (file.is_native() && !file.query_exists(null)) return null;

		switch (fileType) {
			case FileType.Text:
				return allowedTypes & FilePreviewType.Text ? await createTextPreview(ext, file, cancellable) : null;
			case FileType.Image:
				return allowedTypes & FilePreviewType.Image ? new ImagePreview(ext, file) : null;
		}

		return thumbnail && allowedTypes & FilePreviewType.Thumbnail ? new ThumbnailPreview(ext, thumbnail) : null;
	} catch (error) {
		if (!cancellable?.is_cancelled()) ext.logger.error(error);
		return null;
	}
}
