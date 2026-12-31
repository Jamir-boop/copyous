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

async function waitFor(condition: () => boolean, message: string) {
	for (let i = 0; i < 200 && !condition(); i++) {
		// eslint-disable-next-line no-await-in-loop
		await Scripting.sleep(50);
	}
	assert(condition(), message);
}

async function testIndicator(extension: CopyousExtension) {
	const settings = extension.settings;
	const indicator = extension['indicator']!;
	const label = () => indicator['_previewWidget']?.text ?? '';

	// The database is ready when a copy is shown
	settings.set_boolean('incognito', false);
	await Scripting.sleep(1000);
	copy('ready');
	await waitFor(() => label() === 'ready', 'The indicator does not show the copy');

	// Long text
	copy('a'.repeat(1_000_000));
	await waitFor(() => label() !== 'ready', 'Long text: the indicator does not show the copy');
	assert(label().length === 200, `Long text: the indicator shows ${label().length} characters`);

	// Text with several lines
	copy('first line\nsecond line');
	await waitFor(() => label().startsWith('first'), 'Several lines: the indicator does not show the copy');
	assert(label() === 'first line', `Several lines: the indicator shows ${JSON.stringify(label())}`);

	// Color
	copy(' #ff0000 ');
	await waitFor(() => !!indicator['_previewWidget']?.gicon, 'Color: the indicator shows no color');

	// Incognito mode, which can already be on when the extension is enabled
	const icon = () => extension['indicator']!['_icon'].gicon.to_string() ?? '';
	settings.set_boolean('incognito', true);
	assert(icon().includes('disabled'), `Incognito: the icon is ${icon()}`);
	extension.disable();
	extension.enable();
	assert(icon().includes('disabled'), `Incognito after login: the icon is ${icon()}`);
	extension['indicator']!.toggleIncognito();
	assert(!settings.get_boolean('incognito'), 'Incognito: the setting did not change');
	assert(!icon().includes('disabled'), `Incognito off: the icon is ${icon()}`);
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
