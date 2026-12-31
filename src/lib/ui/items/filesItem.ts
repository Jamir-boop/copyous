import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { gettext as _, ngettext } from 'resource:///org/gnome/shell/extensions/extension.js';

import type CopyousExtension from '../../../extension.js';
import { registerClass } from '../../common/gjs.js';
import { Icon } from '../../common/icons.js';
import { ClipboardEntry } from '../../database/database.js';
import { tryDecodeURI } from '../../misc/clipboard.js';
import { ContentPreview } from '../components/contentPreview.js';
import { MIN_LINE_HEIGHT } from '../components/label.js';
import { SearchQuery } from '../searchEntry.js';
import { ClipboardItem } from './clipboardItem.js';
import { formatFile } from './fileItem.js';

/** The card is at most this tall, so more labels than this can never be shown */
const MAX_FILE_LABELS = Math.ceil(1000 / MIN_LINE_HEIGHT) + 1;

/** The URI of the deepest directory that contains every URI, or an empty string for different schemes or hosts */
function commonPrefix(uris: string[]): string {
	const isCommon = (prefix: string) => uris.every((uri) => uri.startsWith(prefix));
	const [first = ''] = uris;
	let prefix = first.slice(0, first.lastIndexOf('/') + 1);
	while (!isCommon(prefix)) prefix = prefix.slice(0, prefix.slice(0, -1).lastIndexOf('/') + 1);
	return prefix.endsWith('://') ? '' : prefix;
}

/** The deepest directory that contains every URI, or null if the URIs have no directory in common */
export function commonDirectory(uris: string[]): Gio.File | null {
	const prefix = commonPrefix(uris);
	return prefix ? Gio.File.new_for_uri(prefix) : null;
}

@registerClass()
export class FilesPreview extends ContentPreview {
	private readonly _files: St.BoxLayout;
	private readonly _border: St.Widget;
	private readonly _moreFiles: St.Label;

	private readonly _names: string[];

	constructor(files: string[]) {
		super();

		this.add_style_class_name('files-preview');

		this._files = new St.BoxLayout({
			style_class: 'files-preview-list',
			orientation: Clutter.Orientation.VERTICAL,
			min_height: 0,
			x_expand: true,
			clip_to_allocation: true,
		});
		this.add_child(this._files);

		this._names = files;

		const shown = files.slice(0, MAX_FILE_LABELS);
		for (const file of shown) {
			const label = new St.Label({ style_class: 'files-preview-item', text: tryDecodeURI(file).trim() });
			label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
			this._files.add_child(label);
		}

		this._border = new St.Widget({
			style_class: 'files-preview-border',
			x_align: Clutter.ActorAlign.FILL,
			x_expand: true,
		});
		this.add_child(this._border);

		this._moreFiles = new St.Label({
			style_class: 'more-files',
			y_expand: true,
			y_align: Clutter.ActorAlign.CENTER,
		});
		this.add_child(this._moreFiles);
	}

	override vfunc_get_preferred_height(for_width: number): [number, number] {
		const [min] = super.vfunc_get_preferred_height(for_width);
		const nat = this._files.get_children().reduce((a, f) => a + f.get_preferred_height(-1)[1], 0);
		return [min, nat];
	}

	override vfunc_allocate(box: Clutter.ActorBox): void {
		const nat = this._files.get_children().reduce((a, f) => a + f.get_preferred_height(-1)[1], 0);
		const [, borderNat] = this._border.get_preferred_height(box.get_width());
		const [, moreNat] = this._moreFiles.get_preferred_height(box.get_width());

		const lastChildNat = this._files.last_child?.get_preferred_height(box.get_width())?.[1] ?? 0;
		const maxHeight = box.get_height();

		this._border.visible = true;
		if (nat - lastChildNat * 0.5 < maxHeight) {
			for (const file of this._files.get_children()) file.visible = true;
			this._moreFiles.visible = false;

			// Hide bottom border in the border radius area
			const radius = this.get_theme_node().get_border_radius(null!);
			if (maxHeight - nat <= radius) {
				this._border.visible = false;
			}
		} else {
			let height = 0;
			let count = 0;
			for (const child of this._files.get_children()) {
				const [, childNat] = child.get_preferred_height(-1);
				if (height + childNat * 0.5 + borderNat + moreNat >= maxHeight) {
					child.visible = false;
				} else {
					child.visible = true;
					count++;
				}

				height += childNat;
			}

			// More files label
			const n = this._names.length - count;
			this._moreFiles.text = count
				? ngettext('%d more file', '%d more files', n).format(n)
				: ngettext('%d file', '%d files', n).format(n);
			this._moreFiles.visible = true;

			// Hide bottom border if only the file count is shown
			if (!count) {
				this._border.visible = false;
			}
		}

		super.vfunc_allocate(box);
	}
}

@registerClass()
export class FilesItem extends ClipboardItem {
	private _searchTexts: string[] | undefined;
	private _inHome = false;

	constructor(ext: CopyousExtension, entry: ClipboardEntry) {
		super(ext, entry, Icon.Folder, _('Files'));

		this.add_style_class_name('files-item');

		const uris = entry.content.split('\n').filter((uri) => uri.length > 0);
		const common = commonDirectory(uris);
		const directory = common ? formatFile(common) : '';

		const filePath = new St.Label({
			style_class: 'files-item-path',
			text: directory,
		});
		filePath.clutter_text.ellipsize = Pango.EllipsizeMode.START;
		this._content.add_child(filePath);

		const { length } = commonPrefix(uris);
		const names = uris.map((uri) => uri.slice(length));
		this._content.add_child(new FilesPreview(names));
		this._inHome = directory.startsWith('~');
	}

	public override search(query: SearchQuery): void {
		if (!this._searchTexts) {
			const home = `${GLib.get_home_dir()}/`;
			// Without the scheme, or the query "file" would match every card
			const paths = this.entry.content.split('\n').map((uri) => tryDecodeURI(uri).replace(/^file:\/\//, ''));
			const homePaths = this._inHome ? paths.filter((path) => path.startsWith(home)) : [];
			this._searchTexts = [...paths, ...homePaths.map((path) => `~/${path.slice(home.length)}`)].map((path) =>
				path.toLowerCase(),
			);
		}
		this.visible = query.matchesEntry(this.visible, this.entry, ...this._searchTexts);
	}
}
