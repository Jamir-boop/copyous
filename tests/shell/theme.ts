import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

const THEME_AUTO = 3;

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function testTheme(extension: CopyousExtension) {
	const context = St.ThemeContext.get_for_stage(Shell.Global.get().stage);
	const settings = extension.settings.get_child('theme');
	const customTheme = Gio.File.new_build_filenamev([GLib.get_user_data_dir(), extension.uuid, 'custom-theme.css']);

	async function expectStylesheet(name: string, expected: string) {
		await Scripting.sleep(500);
		const files = context.get_theme().get_custom_stylesheets();
		const actual = files.map((file) => file.get_uri()).filter((uri) => uri.includes('copyous'));
		assert(actual.join() === expected, `${name}: expected ${expected}, but ${actual.join()} is loaded`);
	}

	settings.set_enum('theme', THEME_AUTO);
	await expectStylesheet('Automatic theme', customTheme.get_uri());
}

export async function run() {
	const extension = await waitForExtensionState();

	try {
		await testTheme(extension);
	} finally {
		extension.settings.get_child('theme').reset('theme');
	}
}
