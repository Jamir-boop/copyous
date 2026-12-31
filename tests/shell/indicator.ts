import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function copy(text: string) {
	const source = Meta.SelectionSourceMemory.new('text/plain;charset=utf-8', new TextEncoder().encode(text));
	Shell.Global.get().display.get_selection().set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, source);
}

async function testIndicator(extension: CopyousExtension) {
	const settings = extension.settings;
	const indicator = extension['indicator']!;
	const label = () => indicator['_previewWidget']?.text ?? '';

	// The database is ready when a copy is shown
	settings.set_boolean('incognito', false);
	await Scripting.sleep(1000);
	copy('ready');
	await Scripting.sleep(500);

	// Long text
	copy('a'.repeat(1_000_000));
	await Scripting.sleep(1000);
	assert(label().length === 200, `Long text: the indicator shows ${label().length} characters`);

	// Text with several lines
	copy('first line\nsecond line');
	await Scripting.sleep(500);
	assert(label() === 'first line', `Several lines: the indicator shows ${JSON.stringify(label())}`);

	// Color
	copy(' #ff0000 ');
	await Scripting.sleep(500);
	assert(indicator['_previewWidget']?.gicon, 'Color: the indicator shows no color');
}

export async function run() {
	const extension = await waitForExtensionState();
	const incognito = extension.settings.get_boolean('incognito');

	try {
		await testIndicator(extension);
	} finally {
		extension.settings.set_boolean('incognito', incognito);
	}
}
