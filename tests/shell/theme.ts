import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

const THEME_DEFAULT = 0;
const THEME_AUTO = 3;

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** Replaces the theme of GNOME Shell in the same way as the User Themes extension */
function loadShellTheme(path: string) {
	Main.setThemeStylesheet(path);
	Main.loadTheme();
}

async function testTheme(extension: CopyousExtension) {
	const context = St.ThemeContext.get_for_stage(Shell.Global.get().stage);
	const settings = extension.settings.get_child('theme');
	const customTheme = Gio.File.new_build_filenamev([GLib.get_user_data_dir(), extension.uuid, 'custom-theme.css']);
	const shellTheme = GLib.build_filenamev([GLib.get_user_cache_dir(), 'copyous-test-theme.css']);

	async function expectStylesheet(name: string, expected: string) {
		await Scripting.sleep(500);
		const files = context.get_theme().get_custom_stylesheets();
		const actual = files.map((file) => file.get_uri()).filter((uri) => uri.includes('copyous'));
		assert(actual.join() === expected, `${name}: expected ${expected}, but ${actual.join()} is loaded`);
	}

	settings.set_enum('theme', THEME_AUTO);
	await expectStylesheet('Automatic theme', customTheme.get_uri());

	// Theme of GNOME Shell
	let changes = 0;
	const changedId = context.connect('changed', () => changes++);
	GLib.file_set_contents(shellTheme, '.popup-menu-content { background-color: #123456; }');
	loadShellTheme(shellTheme);
	await expectStylesheet('Other shell theme', customTheme.get_uri());
	context.disconnect(changedId);

	const css = new TextDecoder().decode(customTheme.load_contents(null)[1]);
	assert(css.includes('rgba(18,52,86,1)'), 'Other shell theme: the colors are not updated');

	// The new shell theme, and the old stylesheet replaced with the new one
	assert(changes === 3, `Other shell theme: the theme changed ${changes} times`);

	// Same colors
	const getId = () => customTheme.query_info('unix::inode', Gio.FileQueryInfoFlags.NONE, null);
	const inode = getId().get_attribute_as_string('unix::inode');
	settings.set_enum('theme', THEME_DEFAULT);
	await expectStylesheet(
		'Default theme',
		'resource:///org/gnome/shell/extensions/copyous/css/stylesheet-default-dark.css',
	);
	settings.set_enum('theme', THEME_AUTO);
	await expectStylesheet('Same colors', customTheme.get_uri());
	assert(getId().get_attribute_as_string('unix::inode') === inode, 'Same colors: the stylesheet is saved again');

	// High contrast
	const { logger } = extension;
	const errors: unknown[] = [];
	extension.logger = { ...logger, error: (...args: unknown[]) => void errors.push(args[0]) };
	new Gio.Settings({ schema_id: 'org.gnome.desktop.a11y.interface' }).set_boolean('high-contrast', true);
	await expectStylesheet(
		'High contrast',
		'resource:///org/gnome/shell/extensions/copyous/css/stylesheet-default-high-contrast.css',
	);
	extension.logger = logger;
	assert(errors.length === 0, `High contrast: ${String(errors[0])}`);

	loadShellTheme('');
	GLib.unlink(shellTheme);
}

export async function run() {
	const extension = await waitForExtensionState();

	try {
		await testTheme(extension);
	} finally {
		new Gio.Settings({ schema_id: 'org.gnome.desktop.a11y.interface' }).reset('high-contrast');
		extension.settings.get_child('theme').reset('theme');
	}
}
