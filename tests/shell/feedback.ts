import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function testDisable(extension: CopyousExtension) {
	const source = () => Main.messageTray.getSources().find((s) => s.title === extension.metadata.name);

	extension.notificationManager!.warning('Warning', 'With a button that uses the settings', ['Button', () => {}]);
	assert(!!source(), 'Disable: the warning is not shown');

	extension.disable();
	assert(!source(), 'Disable: the warning is still shown');
}

export async function run() {
	const extension = await waitForExtensionState();
	const { settings } = extension;
	settings.set_boolean('send-notification', true);

	// Wait for the database
	await Scripting.sleep(1000);

	try {
		testDisable(extension);
	} finally {
		settings.reset('send-notification');
		if (!extension.settings) extension.enable();
	}
}
