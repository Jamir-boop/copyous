import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import type { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import type { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { DatabaseBackend } from './settings.js';

export const ItemType = {
	Text: 'Text',
	Code: 'Code',
	Image: 'Image',
	File: 'File',
	Files: 'Files',
	Link: 'Link',
	Character: 'Character',
	Color: 'Color',
} as const;

export type ItemType = (typeof ItemType)[keyof typeof ItemType];

export const ItemTypes = [
	ItemType.Text,
	ItemType.Code,
	ItemType.Image,
	ItemType.File,
	ItemType.Files,
	ItemType.Link,
	ItemType.Character,
	ItemType.Color,
] as const;

export const Tag = {
	Blue: 'blue',
	Teal: 'teal',
	Green: 'green',
	Yellow: 'yellow',
	Orange: 'orange',
	Red: 'red',
	Pink: 'pink',
	Purple: 'purple',
	Slate: 'slate',
} as const;

export type Tag = (typeof Tag)[keyof typeof Tag];

export const Tags = [
	Tag.Blue,
	Tag.Teal,
	Tag.Green,
	Tag.Yellow,
	Tag.Orange,
	Tag.Red,
	Tag.Pink,
	Tag.Purple,
	Tag.Slate,
] as const;

export const ActiveState = {
	None: 0,
	Focus: 1,
	Hover: 2,
	FocusHover: 3,
	Active: 4,
} as const;

export type ActiveState = (typeof ActiveState)[keyof typeof ActiveState];

export const DefaultColors = {
	'custom-bg-color': ['rgb(54,54,58)', 'rgb(250,250,251)'],
	'custom-fg-color': ['rgb(255,255,255)', 'rgb(34,34,38)'],
	'custom-card-bg-color': ['rgb(71,71,76)', 'rgb(255,255,255)'],
	'custom-search-bg-color': ['rgb(71,71,76)', 'rgb(255,255,255)'],
} as const;

export const UserAgent = 'Mozilla/5.0 (compatible; CopyousBot/1.0; +https://github.com/boerdereinar/copyous)';

export function getCachePath(ext: Extension | ExtensionPreferences): Gio.File {
	return Gio.file_new_build_filenamev([GLib.get_user_cache_dir(), ext.uuid]);
}

export const PREVIEW_MAX_WIDTH = 768;

export function getImagePreviewPath(ext: Extension, image: Gio.File): Gio.File {
	const uri = image.get_uri();
	const key = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, uri, uri.length);
	return getCachePath(ext).get_child('previews').get_child(`${key}-w${PREVIEW_MAX_WIDTH}.png`);
}

export function getDataPath(ext: Extension | ExtensionPreferences): Gio.File {
	return Gio.file_new_build_filenamev([GLib.get_user_data_dir(), ext.uuid]);
}

export function getImagesPath(ext: Extension | ExtensionPreferences): Gio.File {
	return getDataPath(ext).get_child('images');
}

export function getConfigPath(ext: Extension | ExtensionPreferences): Gio.File {
	return Gio.file_new_build_filenamev([GLib.get_user_config_dir(), ext.uuid]);
}

export function getActionsConfigPath(ext: Extension | ExtensionPreferences): Gio.File {
	return getConfigPath(ext).get_child('actions.json');
}

export function getDefaultDatabaseFile(ext: Extension | ExtensionPreferences, backend: DatabaseBackend): Gio.File {
	return backend === DatabaseBackend.Json
		? getDataPath(ext).get_child('clipboard.json')
		: getDataPath(ext).get_child('clipboard.db');
}

export function getHljsPath(ext: Extension | ExtensionPreferences): Gio.File {
	// Check system install
	const sysPath = ext.dir.get_child('highlight.min.js');
	if (sysPath.query_exists(null)) {
		return sysPath;
	}

	// Otherwise use local install
	return getDataPath(ext).get_child('highlight.min.js');
}
