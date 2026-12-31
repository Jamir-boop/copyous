import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type { HLJSApi } from 'highlight.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry } from '../../src/lib/database/database.js';
import { waitForExtensionState } from './performance.js';

export const METRICS = {};

const LANGUAGE_COUNT = 40;
const DESTROY_AT_STEP = 5;

const LONG_LENGTH = 9900;

/** Unique for each run, since the database can have entries of an earlier run */
const RUN_ID = GLib.uuid_string_random();

let detectionSteps = 0;
let onDetectionStep: (() => void) | undefined;

/** Replaces highlight.js, which is not part of the extension, and detects each text with `const` as javascript */
const fakeHljs = {
	listLanguages: () => ['javascript', ...Array.from({ length: LANGUAGE_COUNT - 1 }, (_, i) => `language-${i}`)],
	autoDetection: () => true,
	getLanguage: (name: string) => ({ name }),
	highlight: (code: string, { language }: { language: string }) => {
		detectionSteps++;
		onDetectionStep?.();
		return { language, value: code, relevance: language === 'javascript' && code.includes('const') ? 1000 : 0 };
	},
} as unknown as HLJSApi;

function copy(text: string) {
	const source = Meta.SelectionSourceMemory.new('text/plain;charset=utf-8', new TextEncoder().encode(text));
	Shell.Global.get().display.get_selection().set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, source);
}

function longCode(name: string): string {
	return `// ${RUN_ID} ${name}\n`.padEnd(LONG_LENGTH, 'const a = 1;\n');
}

function shortText(name: string): string {
	return `${RUN_ID} ${name}`;
}

async function waitFor(condition: () => boolean, message: string) {
	for (let i = 0; i < 200; i++) {
		if (condition()) return;

		// eslint-disable-next-line no-await-in-loop
		await Scripting.sleep(50);
	}

	throw new Error(`Timed out: ${message}`);
}

async function testClipboard(extension: CopyousExtension) {
	const settings = extension.settings;
	const manager = extension.clipboardManager!;
	const tracker = extension['entryTracker']!;

	const emitted: ClipboardEntry[] = [];
	manager.connectObject('clipboard', (_: unknown, entry: ClipboardEntry) => void emitted.push(entry), extension);

	const history = () => [...tracker['_entries'].values()].filter((entry) => entry.content.includes(RUN_ID));

	/** Checks that the entries after the first `start` entries are exactly the expected texts in the same order */
	async function expectSaved(name: string, start: number, expected: string[]) {
		await waitFor(() => emitted.length >= start + expected.length, `${name}: not all copies were saved`);

		// Give unexpected entries time to appear
		await Scripting.sleep(500);

		for (const [source, entries] of Object.entries({ history: history(), signal: emitted })) {
			const actual = entries.slice(start).map((entry) => entry.content);
			if (JSON.stringify(actual) !== JSON.stringify(expected)) {
				const names = (texts: string[]) => texts.map((text) => text.slice(0, 80).trim()).join(' | ');
				throw new Error(`${name}: expected ${names(expected)}, but the ${source} has ${names(actual)}`);
			}
		}
	}

	// The database is ready when a copy is saved
	settings.set_boolean('incognito', false);
	let attempts = 0;
	await waitFor(() => {
		if (emitted.length === 0 && attempts % 10 === 0) copy(shortText(`warm-up ${attempts}`));
		attempts++;
		return emitted.length > 0;
	}, 'the database did not become ready');
	await Scripting.sleep(1000);

	// Order
	let start = emitted.length;
	let expected = [longCode('order 1'), shortText('order 2'), shortText('order 3'), longCode('order 4')];
	expected.forEach(copy);
	await expectSaved('Consecutive copies', start, expected);

	const types = emitted.slice(start).map((entry) => entry.type);
	if (types.join() !== 'Code,Text,Text,Code') throw new Error(`Consecutive copies: wrong types ${types.join()}`);

	// Duplicates
	start = emitted.length;
	expected = [longCode('duplicate')];
	copy(expected[0]!);
	copy(expected[0]!);
	await expectSaved('Duplicate copy', start, expected);

	// Incognito turned on after a copy
	start = emitted.length;
	expected = [longCode('before incognito')];
	copy(expected[0]!);
	settings.set_boolean('incognito', true);
	await expectSaved('Copy before incognito', start, expected);

	// Incognito turned off after a copy, the second copy shows that the first one has been handled
	start = emitted.length;
	expected = [shortText('after incognito')];
	copy(longCode('in incognito'));
	settings.set_boolean('incognito', false);
	copy(expected[0]!);
	await expectSaved('Copy in incognito', start, expected);

	// Destroy, last because the extension no longer has a clipboard manager afterwards
	start = emitted.length;
	detectionSteps = 0;
	const destroyed = new Promise<void>((resolve, reject: (reason: Error) => void) => {
		onDetectionStep = () => {
			if (detectionSteps !== DESTROY_AT_STEP) return;

			// Has a higher priority than the detection, so the source of the next step is still pending
			GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
				try {
					manager.destroy();
					resolve();
				} catch (error) {
					reject(error as Error);
				}
				return GLib.SOURCE_REMOVE;
			});
		};
	});
	copy(longCode('destroy 1'));
	copy(shortText('destroy 2'));
	await waitFor(() => detectionSteps >= DESTROY_AT_STEP, 'Destroy: the detection did not start');
	await destroyed;
	await expectSaved('Destroy', start, []);
	if (detectionSteps !== DESTROY_AT_STEP) {
		throw new Error(`Destroy: the detection continued until step ${detectionSteps}`);
	}
}

export async function run() {
	const extension = await waitForExtensionState();
	const incognito = extension.settings.get_boolean('incognito');
	const hljs = extension.hljs;

	try {
		extension.hljs = fakeHljs;
		await testClipboard(extension);
	} finally {
		onDetectionStep = undefined;
		extension.hljs = hljs;
		extension.settings.set_boolean('incognito', incognito);
	}
}
