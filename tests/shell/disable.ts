import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

const THEME_CUSTOM = 2;

/* eslint-disable no-await-in-loop */

async function testDisable(extension: CopyousExtension) {
	const context = St.ThemeContext.get_for_stage(Shell.Global.get().stage);
	const stylesheets = () =>
		context
			.get_theme()
			.get_custom_stylesheets()
			.map((file) => file.get_uri())
			.filter((uri) => uri.includes('copyous'));

	// Wait for the database, which logs an error if it is destroyed while loading
	await Scripting.sleep(1000);
	if (stylesheets().length !== 1) throw new Error(`Enabled: ${stylesheets().length} stylesheets`);

	extension.settings.get_child('theme').set_enum('theme', THEME_CUSTOM);
	extension.disable();

	// Disable in each step of loading the theme
	for (let delay = 0; delay < 20; delay++) {
		extension.enable();
		await Scripting.sleep(delay);
		extension.disable();
		await Scripting.sleep(200);

		const loaded = stylesheets();
		if (loaded.length > 0) throw new Error(`Disabled after ${delay} ms: ${loaded.join()} is still loaded`);
	}

	// Disable while highlight.js is imported
	extension.enable();
	extension.disable();
	await Scripting.sleep(200);
	if (extension.hljs !== undefined || extension['hljsMonitor']) throw new Error('Disabled: highlight.js is loaded');
}

export async function run() {
	const extension = await waitForExtensionState();

	try {
		await testDisable(extension);
	} finally {
		extension.enable();
		extension.settings.get_child('theme').reset('theme');
	}
}
