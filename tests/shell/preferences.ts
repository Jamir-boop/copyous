import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import { waitForExtensionState } from './performance.js';

export const METRICS = {};

const LOG_ERRORS = /JS ERROR|CRITICAL|WARNING|Gtk-WARNING|Adwaita-/;

/** Missing dependencies and services of the test environment, not errors of the settings window */
const IGNORED_ERRORS =
	/dconf-WARNING|gvfs|portal|Unable to acquire session bus|libcanberra|a11y|AT-SPI|accelerator 'Alt'/i;

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

/** The settings window needs GTK, which cannot be used in GNOME Shell, so the checks run in a client */
export async function run() {
	// The helper of GNOME Shell quits after 30 idle seconds. Without this, the shell fails when it cannot find the helper
	await (Scripting as unknown as { disableHelperAutoExit(): Promise<void> }).disableHelperAutoExit();

	const extension = await waitForExtensionState();
	const script = GLib.filename_from_uri(
		import.meta.url.replace('/shell/preferences.js', '/preferences/window.js'),
	)[0];

	// The client must not use the settings and the actions of the user
	const home = GLib.dir_make_tmp('copyous-preferences-XXXXXX');
	const launcher = new Gio.SubprocessLauncher({
		flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
	});
	launcher.setenv('HOME', home, true);
	launcher.setenv('XDG_CONFIG_HOME', `${home}/config`, true);
	launcher.setenv('XDG_DATA_HOME', `${home}/data`, true);
	launcher.setenv('XDG_CACHE_HOME', `${home}/cache`, true);
	launcher.setenv('GSETTINGS_BACKEND', 'keyfile', true);
	launcher.setenv('GDK_BACKEND', 'wayland', true);
	launcher.setenv('GTK_USE_PORTAL', '0', true);
	launcher.setenv('LANGUAGE', 'C', true);
	launcher.setenv(
		'GI_TYPELIB_PATH',
		'/usr/lib/gnome-shell/girepository-1.0:/usr/lib64/gnome-shell/girepository-1.0',
		true,
	);
	launcher.setenv('LD_LIBRARY_PATH', '/usr/lib/gnome-shell:/usr/lib64/gnome-shell', true);

	const client = launcher.spawnv(['gjs', '-m', script, extension.uuid]);
	const output = new Gio.DataInputStream({ base_stream: client.get_stdout_pipe()! });
	const errors: string[] = [];
	for (;;) {
		// eslint-disable-next-line no-await-in-loop
		const [bytes] = (await output.read_line_async(GLib.PRIORITY_DEFAULT, null)) as unknown as [Uint8Array | null];
		if (bytes === null) break;

		const line = new TextDecoder().decode(bytes);
		console.log(line);
		if (LOG_ERRORS.test(line) && !IGNORED_ERRORS.test(line)) errors.push(line);
	}
	await client.wait_async(null);

	if (errors.length > 0) throw new Error(`The settings window logged errors:\n${errors.join('\n')}`);
	if (!client.get_successful()) throw new Error('The checks of the settings window failed');
}
