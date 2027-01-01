import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { ExtensionState } from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import type CopyousExtension from '../../src/extension.js';
import type { ClipboardEntry } from '../../src/lib/database/database.js';
import type { ClipboardItem } from '../../src/lib/ui/items/clipboardItem.js';
import type { CodeItem } from '../../src/lib/ui/items/codeItem.js';
import { UUID, waitFor, waitForExtensionState } from './performance.js';

export const METRICS = {};

const ENTRY_COUNT = 80;
const ITEM_HEIGHT = 170;
const LONG_LINES_INDEX = 7;
const NEEDLE = 'needle in the last card';

function assert(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function content(i: number): string {
	if (i === LONG_LINES_INDEX) return Array.from({ length: 40 }, () => 'a'.repeat(1000)).join('\n');

	switch (i % 4) {
		case 0:
			return `Short text ${i}`;
		case 1:
			return `const value${i} = ${i};\nreturn value${i};`;
		case 2:
			return `Long text ${i} 😀 `.repeat(600);
		default:
			return `function long${i}() {\n\treturn 'a line of code that does not fit on the card '.repeat(${i});\n}\n`.repeat(
				90,
			);
	}
}

async function testDialog(extension: CopyousExtension) {
	const stage = Shell.Global.get().stage;
	const settings = extension.settings;
	const dialog = extension.clipboardDialog!;
	const scrollView = dialog['_scrollView'];
	const container = scrollView['_scrollContainer'];
	const searchEntry = dialog['_header'].searchEntry;

	const database = (await import(`${extension.dir.get_uri()}/lib/database/database.js`)) as {
		ClipboardEntry: typeof ClipboardEntry;
	};
	const now = GLib.DateTime.new_now_utc();
	const createEntry = (i: number, text: string = content(i), language: string = 'javascript') =>
		new database.ClipboardEntry(
			i,
			i % 2 === 0 ? 'Text' : 'Code',
			text,
			false,
			null,
			now.add_seconds(-i)!,
			i % 2 === 0 ? null : { language: { id: language, name: language } },
		);

	const allCards = () =>
		container.get_children().filter((child: Clutter.Actor) => 'entry' in child) as ClipboardItem[];
	const cards = () => allCards().filter((card) => card.visible);
	const name = (card: ClipboardItem) => `card ${card.entry.id}`;
	const coldCount = () => allCards().filter((card) => card.cold).length;
	const isShown = (card: ClipboardItem) => !card.cold && card.opacity === 255;

	/** The distance in pages between a card and the viewport, based on where they are on the stage */
	function getDistance(card: ClipboardItem): number {
		const a = card.get_transformed_extents();
		const b = scrollView.get_transformed_extents();
		const [start, end, viewStart, viewEnd] =
			scrollView.orientation === Clutter.Orientation.VERTICAL
				? [a.get_y(), a.get_y() + a.get_height(), b.get_y(), b.get_y() + b.get_height()]
				: [a.get_x(), a.get_x() + a.get_width(), b.get_x(), b.get_x() + b.get_width()];

		// Ignore rounding differences
		return Math.max(viewStart - end + 1, start - viewEnd + 1, 0) / (viewEnd - viewStart);
	}

	function expectCards(name_: string) {
		const visible = cards();
		const inViewport = visible.filter((card) => getDistance(card) === 0);
		assert(inViewport.length > 0, `${name_}: no card is inside of the viewport`);
		for (const card of inViewport) assert(isShown(card), `${name_}: ${name(card)} is blank`);

		for (const card of visible) {
			if (getDistance(card) <= 1.05) continue;
			assert(card.opacity === 0, `${name_}: ${name(card)} is painted, but it is far from the viewport`);
		}
	}

	function expectHeader() {
		const autoHide = settings.get_boolean('auto-hide-search');
		const visible = dialog['_header'].headerVisible;
		assert(autoHide || visible, 'The header is not shown when auto-hide is off');
	}

	// Check every frame, exceptions of signal handlers are only logged
	let frames = 0;
	let frameError: Error | undefined;
	const paintId = stage.connect('before-paint', () => {
		if (!dialog.opened || cards().length === 0) return;
		frames++;
		try {
			expectCards(`Frame ${frames}`);
		} catch (error) {
			frameError ??= error as Error;
		}
	});

	async function settle(name_: string) {
		await Scripting.sleep(250);
		expectHeader();
		const { hadjustment, vadjustment } = scrollView;
		await waitFor(
			() => !hadjustment.get_transition('value') && !vadjustment.get_transition('value'),
			`${name_}: the scroll animation did not finish`,
		);
		if (frameError) throw new Error(`${name_}: ${frameError.message}`);
		if (cards().length > 0) expectCards(name_);
	}

	async function open() {
		await waitFor(() => !dialog.mapped, 'the dialog is not closed');
		dialog.open();
		assert(dialog.opened, 'The dialog did not open');
	}

	async function close() {
		dialog.close();
		await waitFor(() => !dialog.mapped, 'the dialog did not close');
	}

	function fill() {
		dialog.clearEntries();
		for (let i = 0; i < ENTRY_COUNT; i++) dialog.addEntry(createEntry(i, i === 74 ? NEEDLE : undefined));
		assert(cards().length === ENTRY_COUNT, `Expected ${ENTRY_COUNT} cards, but got ${cards().length}`);
		assert(
			cards().every((card) => card.cold && card.opacity === 0),
			'New cards are not cold',
		);
	}

	async function testLayout(layout: string) {
		// Open
		fill();
		await open();
		await settle(`${layout}, open`);
		assert(cards()[0]!.has_key_focus(), `${layout}: the first card is not focused`);

		// Down from the search entry must not hide the header when auto-hide is off
		searchEntry.grab_key_focus();
		const keyboard = Clutter.get_default_backend()
			.get_default_seat()
			.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
		keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Down, Clutter.KeyState.PRESSED);
		keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Down, Clutter.KeyState.RELEASED);
		await settle(`${layout}, down from search`);
		expectHeader();

		if (!cards()[0]!.natural_height_set) {
			for (const card of cards().filter((c) => getDistance(c) === 0)) {
				const border =
					card.get_theme_node().get_vertical_padding() +
					2 * card.get_theme_node().get_border_width(St.Side.TOP);
				const [, required] = card['_box'].get_preferred_height(card.width);
				const expected = Math.min(required + border, ITEM_HEIGHT);
				assert(
					Math.abs(card.height - expected) <= 1,
					`${layout}: ${name(card)} has height ${card.height}, but needs ${expected}`,
				);
			}
			assert(cards()[0]!.height < ITEM_HEIGHT, `${layout}: the card of a short text has the maximum height`);
		}

		// Rendered text
		for (const [index, property] of [
			[2, '_text'],
			[3, '_code'],
			[LONG_LINES_INDEX, '_code'],
		] as const) {
			const card = cards()[index] as ClipboardItem & Record<string, St.Label>;
			const label = card[property]!;
			const length = label.clutter_text.text.length;
			assert(length > 100 && length < 5000, `${layout}: ${name(card)} renders ${length} characters`);
			if (index === LONG_LINES_INDEX) {
				const lineCount = label.clutter_text.text.split('\n').length;
				assert(lineCount > ITEM_HEIGHT / 10, `${layout}: ${name(card)} renders ${lineCount} lines`);
			}
			assert(card.entry.content === content(index), `${layout}: ${name(card)} changed its content`);
		}

		// All cards are warm after some time
		await waitFor(() => cards().every((card) => !card.cold), `${layout}: not all cards became warm`);
		await settle(`${layout}, all warm`);

		// Scroll
		const adjustment =
			scrollView.orientation === Clutter.Orientation.VERTICAL ? scrollView.vadjustment : scrollView.hadjustment;
		adjustment.value = adjustment.upper / 2;
		await settle(`${layout}, scroll`);
		await close();

		// Reopen
		await open();
		await settle(`${layout}, reopen`);
		await close();

		// Jump to the last card
		fill();
		await open();
		const last = cards().at(-1)!;
		assert(last.cold, `${layout}: the last card is warm immediately after opening`);
		const beforeJump = coldCount();
		scrollView.selectItem(ENTRY_COUNT - 1);
		assert(
			!last.natural_height_set || coldCount() === beforeJump,
			`${layout}: jumping to the last card warmed ${beforeJump - coldCount()} cards at once`,
		);
		await settle(`${layout}, last card`);
		assert(isShown(last), `${layout}: the last card is blank`);
		assert(last.has_key_focus(), `${layout}: the last card is not focused`);
		assert(getDistance(last) === 0, `${layout}: the last card is outside of the viewport`);
		await close();

		// Animated scrolling
		fill();
		await open();
		adjustment.ease(adjustment.upper / 3, { duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
		await settle(`${layout}, animated scroll`);
		await close();

		// Search
		fill();
		await open();
		const late = cards().find((card) => card.entry.content === NEEDLE)!;
		assert(late.cold, `${layout}: a late card is warm immediately after opening`);
		searchEntry.text = NEEDLE;
		await settle(`${layout}, search`);
		assert(cards().length === 1 && cards()[0] === late, `${layout}: the search did not find the late card`);
		assert(isShown(late) && getDistance(late) === 0, `${layout}: the found card is not shown`);
		searchEntry.text = '';
		await settle(`${layout}, search reset`);
		assert(cards().length === ENTRY_COUNT, `${layout}: the search reset did not show all cards`);
		await close();

		// Closing resets the search, but does not warm the cards before the focused one
		fill();
		await open();
		searchEntry.text = NEEDLE;
		scrollView.selectItem(0);
		await settle(`${layout}, focus search result`);
		const searchColdCount = coldCount();
		assert(searchColdCount > ENTRY_COUNT / 2, `${layout}: only ${searchColdCount} cards are cold while searching`);
		await close();
		assert(coldCount() === searchColdCount, `${layout}: closing warmed ${searchColdCount - coldCount()} cards`);
		assert(cards().length === ENTRY_COUNT, `${layout}: closing did not reset the search`);
		await open();

		// Closing also resets the filters
		searchEntry.tag = 'red';
		searchEntry.type = 'Code';
		await close();
		assert(searchEntry.tag === null && searchEntry.type === null, `${layout}: closing did not reset the filters`);
		await open();

		// Add and remove
		adjustment.value = 0;
		const added = createEntry(-1, 'Added');
		dialog.addEntry(added);
		await settle(`${layout}, add`);
		assert(cards()[0]!.entry === added && isShown(cards()[0]!), `${layout}: the added card is not shown`);
		added.emit('delete');
		cards()[1]!.entry.emit('delete');
		await settle(`${layout}, remove`);
		assert(cards().length === ENTRY_COUNT - 1, `${layout}: the deleted cards are not removed`);
		await waitFor(() => cards().every((card) => !card.cold), `${layout}: not all cards became warm again`);
		await close();
	}

	async function testStatus() {
		const status = container['_statusItem'];
		const expectStatus = (state: number | null, name_: string) => {
			assert(
				(status.get_parent() === container) === (state !== null),
				`${name_}: wrong visibility of the status`,
			);
			assert(state === null || status.state === state, `${name_}: the status is ${status.state}, not ${state}`);
		};

		dialog.clearEntries();
		expectStatus(0 /* empty */, 'Without entries');
		await open();
		searchEntry.text = NEEDLE;
		expectStatus(0 /* empty */, 'Search without entries');
		dialog.addEntry(createEntry(1, 'Other'));
		expectStatus(1 /* no results */, 'Added an entry that does not match');
		dialog.clearEntries();
		expectStatus(0 /* empty */, 'Cleared while searching');
		dialog.addEntry(createEntry(1, NEEDLE));
		expectStatus(null, 'Added an entry that matches');
		await close();
	}

	async function testFilters() {
		dialog.clearEntries();
		const words = ['red apple', 'Green APPLE', 'café', 'apple pie', ''];
		const tags = [null, 'red', 'blue'] as const;
		for (let i = 0; i < 60; i++) {
			const entry = createEntry(i, words[i % 5]);
			entry.pinned = i % 4 === 0;
			entry.tag = tags[i % 3]!;
			if (i % 7 === 0) entry.title = 'Apple title';
			dialog.addEntry(entry);
		}
		await open();

		// Each step changes one filter, so that the order of the changes matters if old results are reused
		const queries = ['', 'a', 'apple', 'apple p', 'CAFE', 'title', 'nothing'];
		for (let step = 0, random = 1; step < 300; step++) {
			random = (random * 48271) % 2147483647;
			const choice = random >> 8;
			if (step % 6 === 0) searchEntry.pinned = choice % 2 === 0;
			else if (step % 6 === 1) searchEntry.tag = tags[choice % 3]!;
			else if (step % 6 === 2) searchEntry.type = ([null, 'Text', 'Code'] as const)[choice % 3]!;
			else if (step % 6 === 3) settings.set_boolean('exclude-pinned', choice % 2 === 0);
			else if (step % 6 === 4) settings.set_boolean('exclude-tagged', choice % 2 === 0);
			else searchEntry.text = queries[choice % queries.length]!;

			const { pinned, tag, type } = searchEntry;
			const text = searchEntry.text.toLowerCase();
			const expected = allCards().filter(
				({ entry }) =>
					(entry.pinned === pinned || (!pinned && !settings.get_boolean('exclude-pinned'))) &&
					(entry.tag === tag || (!tag && !settings.get_boolean('exclude-tagged'))) &&
					(!type || entry.type === type) &&
					`${entry.content}\n${entry.title}`.toLowerCase().replaceAll('é', 'e').includes(text),
			);
			assert(
				cards().map(name).join() === expected.map(name).join(),
				`Step ${step}: found ${cards().length} cards, not ${expected.length}, for "${text}", ${pinned}, ${tag}, ${type}`,
			);
		}
		settings.set_boolean('exclude-pinned', false);
		settings.set_boolean('exclude-tagged', false);
		await close();
	}

	async function testOrder() {
		const status = container['_statusItem'];
		dialog.clearEntries();
		await open();
		for (let step = 0, random = 1; step < 300; step++) {
			random = (random * 48271) % 2147483647;
			const choice = random >> 8;
			const datetime = now.add_seconds(choice % 50)!;
			const card = allCards()[choice % Math.max(1, allCards().length)];
			if (step % 5 === 4 && card) {
				card.entry.emit('delete');
			} else if (step % 5 === 3 && card) {
				if (card.visible) card.grab_key_focus();
				card.entry.datetime = datetime;
				assert(!card.visible || card.has_key_focus(), `Step ${step}: the moved card lost the focus`);
			} else if (step % 20 === 10) {
				searchEntry.text = ['', NEEDLE, 'nothing'][choice % 3]!;
			} else {
				const entry = createEntry(step, step % 2 ? NEEDLE : 'Other');
				entry.datetime = datetime;
				dialog.addEntry(entry);
			}

			const times = allCards().map(({ entry }) => entry.datetime.to_unix());
			assert(
				times.every((time, i) => i === 0 || times[i - 1]! >= time),
				`Step ${step}: the cards are not sorted, ${times.join()}`,
			);
			const shown = cards();
			for (const child of allCards()) {
				assert(
					child.has_style_pseudo_class('first-child') === (child === shown[0]) &&
						child.has_style_pseudo_class('last-child') === (child === shown.at(-1)),
					`Step ${step}: ${name(child)} has the style of another position`,
				);
			}
			assert((status.get_parent() === container) === (shown.length === 0), `Step ${step}: wrong status`);
		}
		await close();
	}

	async function testShift() {
		const manager = extension.shortcutsManager!;
		const keyboard = Clutter.get_default_backend()
			.get_default_seat()
			.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
		const press = async (key: number, down: boolean) => {
			const state = down ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED;
			keyboard.notify_keyval(GLib.get_monotonic_time(), key, state);
			await Scripting.sleep(50);
		};
		const visibility = settings.get_enum('header-controls-visibility');
		settings.set_enum('header-controls-visibility', 0 /* visible */);

		dialog.clearEntries();
		const entries = [0, 1, 2].map((i) => createEntry(i));
		entries[0]!.pinned = true;
		entries[1]!.tag = 'red';
		for (const entry of entries) dialog.addEntry(entry);
		const expectButtons = (expected: string, message: string) => {
			const visible = cards().map((card) => Number(card['_header']['_deleteButton'].visible));
			assert(
				visible.join() === expected,
				`${message}: the delete buttons are ${visible.join()}, not ${expected}`,
			);
		};

		let changes = 0;
		const id = manager.connect('notify::shift', () => changes++);
		let keyError: unknown = null;
		const keyId = dialog.connect('key-press-event', (_dialog, event) => {
			try {
				return dialog.vfunc_key_press_event(event);
			} catch (error) {
				keyError = error;
				return Clutter.EVENT_PROPAGATE;
			}
		});

		await open();
		await settle('Shift');
		expectButtons('0,0,1', 'Without shift');
		await press(Clutter.KEY_Shift_L, true);
		expectButtons('1,1,1', 'With shift');
		await press(Clutter.KEY_Shift_R, true);
		await press(Clutter.KEY_Shift_L, false);
		expectButtons('1,1,1', 'With the other shift');
		await press(Clutter.KEY_Shift_R, false);
		expectButtons('0,0,1', 'Released shift');
		assert(changes === 2, `Shift changed ${changes} times, not 2`);

		await close();
		assert(changes === 2, 'Closing updated all cards while shift was not down');
		await open();
		await press(Clutter.KEY_Shift_L, true);
		expectButtons('1,1,1', 'With shift again');
		await close();
		expectButtons('0,0,1', 'Closed with shift');
		await press(Clutter.KEY_Shift_L, false);

		assert(keyError === null, `The dialog failed to handle a key: ${String(keyError)}`);
		dialog.disconnect(keyId);
		manager.disconnect(id);
		settings.set_enum('header-controls-visibility', visibility);
	}

	async function testWheel() {
		const seat = Clutter.get_default_backend().get_default_seat();
		const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
		const adjustment = scrollView.vadjustment;
		const end = () => adjustment.upper - adjustment.page_size;
		const scroll = (direction: Clutter.ScrollDirection) =>
			pointer.notify_discrete_scroll(GLib.get_monotonic_time(), direction, Clutter.ScrollSource.WHEEL);

		fill();
		await open();
		const { x, y } = scrollView.get_transformed_extents().get_center();
		pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
		scrollView.selectItem(ENTRY_COUNT - 1);
		await settle('Before the wheel');
		assert(adjustment.value === end(), `The last card is at ${adjustment.value}, not at the end ${end()}`);

		// Shorter than the animation
		scroll(Clutter.ScrollDirection.DOWN);
		await Scripting.sleep(50);
		assert(!adjustment.get_transition('value'), 'The wheel starts an animation that moves nothing at the end');
		scroll(Clutter.ScrollDirection.UP);
		await Scripting.sleep(50);
		assert(adjustment.get_transition('value') && adjustment.value < end(), 'The wheel does not scroll');
		await close();
	}

	const getCodeLabel = (card: ClipboardItem) => (card as CodeItem)['_code'];

	function testHighlighting() {
		if (!extension.hljs) {
			console.warn('Skipped the highlighting test, since highlight.js is not installed');
			return;
		}

		function highlight(text: string, language: string): string[] {
			dialog.clearEntries();
			dialog.addEntry(createEntry(1, text, language));
			cards()[0]!.warm();
			return getCodeLabel(cards()[0]!)['_highlighted'].split('\n');
		}

		const [sql] = highlight(`select id from {{ ref('users') }} where id = 1`, 'sql');
		assert(sql!.includes('<span fgcolor='), `The text with an illegal token is not highlighted: ${sql}`);

		// Emoji at both cuts, which are not split
		const json = (image: string) => `{\n"name": "a",\n"image": "${image}",\n"width": 640,\n"valid": true\n}`;
		const full = highlight(json('data:'), 'json');
		for (const image of [
			'x'.repeat(3000),
			...['', 'x'].map((start) => start + '😀'.repeat(1500)),
			...['', 'x'].map((end) => '😀'.repeat(1500) + end),
		]) {
			const cut = highlight(json(image), 'json');
			const length = cut.join('\n').length;
			assert(length < 3000, `The long line is not cut, ${length} characters are rendered`);
			assert(cut.join('').isWellFormed(), 'A surrogate pair is split');
			assert(
				cut.slice(3).join('\n') === full.slice(3).join('\n'),
				`A cut line changes the highlighting of the next lines: ${cut.slice(3).join(' ')}`,
			);
		}
	}

	async function testDeletedCards() {
		const seat = Clutter.get_default_backend().get_default_seat();
		const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
		const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

		async function click(actor: Clutter.Actor, button: number) {
			const extents = actor.get_transformed_extents();
			const { x, y } = extents.get_center();
			pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
			await Scripting.sleep(100);
			pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.PRESSED);
			pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.RELEASED);
		}

		const deletions: [string, (card: ClipboardItem) => Promise<void> | void][] = [
			['delete button', (card) => click(card['_header']['_deleteButton'], Clutter.BUTTON_PRIMARY)],
			['middle click', (card) => click(card, Clutter.BUTTON_MIDDLE)],
			[
				'delete key',
				() => {
					keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Delete, Clutter.KeyState.PRESSED);
					keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Delete, Clutter.KeyState.RELEASED);
				},
			],
			['delete signal', (card) => card.entry.emit('delete')],
			['clear', () => dialog.clearEntries()],
		];
		for (const [method, deleteCard] of deletions) {
			/* eslint-disable no-await-in-loop */
			fill();
			await open();
			await settle(`Before ${method}`);

			// The last focused card with an open menu
			scrollView.selectItem(1);
			await settle(`Focus before ${method}`);
			const card = cards()[1]!;
			const { entry } = card;
			const label = getCodeLabel(card);
			let destroyed = false;
			card.connect('destroy', () => (destroyed = true));
			if (method === 'delete signal') card.emit('open-menu', 0, 0, 0, 0);

			await deleteCard(card);
			await waitFor(() => !allCards().includes(card), `${method} did not remove the card`);
			assert(destroyed, `${method} did not destroy the card`);
			assert(container['_lastFocus'] !== card, `${method}: the destroyed card is still the last focus`);

			// Nothing is called on the destroyed card
			const calls: string[] = [];
			for (const [object, names] of [
				[card, ['set_size', 'search', 'sync_hover']],
				[label, ['updateLabel']],
			] as const) {
				for (const key of names) Object.defineProperty(object, key, { value: () => calls.push(key) });
			}
			settings.set_int('item-width', 260);
			settings.set_int('item-width', 250);
			entry.title = 'Title';
			entry.emit('delete');
			extension.themeManager!.notify('color-scheme');
			dialog['_clipboardItemMenu'].close();
			await settle(`After ${method}`);
			assert(calls.length === 0, `${method}: called ${calls.join(', ')} on the destroyed card`);
			await close();
			/* eslint-enable no-await-in-loop */
		}

		// Callbacks for when highlight.js is loaded
		const hljs = extension.hljs;
		try {
			extension.hljs = null;
			const getCount = () => extension['hljsCallbacks']?.size ?? 0;
			const count = getCount();
			const entry = createEntry(1);
			dialog.addEntry(entry);
			assert(getCount() === count + 1, 'The code label does not wait for highlight.js');
			entry.emit('delete');
			assert(getCount() === count, 'The destroyed code label still waits for highlight.js');
		} finally {
			extension.hljs = hljs;
		}
	}

	try {
		settings.set_boolean('dynamic-item-height', true);
		settings.set_enum('header-controls-visibility', 0 /* visible */);
		settings.set_enum('middle-click-action', 2 /* delete */);
		settings.set_boolean('auto-hide-search', true);
		settings.set_int('item-width', 250);
		settings.set_int('item-height', ITEM_HEIGHT);

		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		settings.set_int('clipboard-size', 700);
		testHighlighting();
		await testStatus();
		await testFilters();
		await testOrder();
		await testShift();
		await testWheel();
		await testDeletedCards();
		await testLayout('Vertical');

		// The hiding header makes the viewport larger, with a cold card at a different distance each time
		for (let size = 700; size < 700 + ITEM_HEIGHT; size += 30) {
			settings.set_int('clipboard-size', size);
			/* eslint-disable no-await-in-loop */
			fill();
			await open();
			dialog['_header'].updateHeader(true, false);
			await Scripting.sleep(30);
			dialog['_header'].updateHeader(false);
			await settle(`Header animation with size ${size}`);
			await close();
			/* eslint-enable no-await-in-loop */
		}

		settings.set_enum('clipboard-orientation', Clutter.Orientation.HORIZONTAL);
		settings.set_int('clipboard-size', 1000);
		await testLayout('Horizontal');

		settings.set_boolean('auto-hide-search', false);
		await testLayout('Horizontal with header');

		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		await testLayout('Vertical with header');

		settings.set_boolean('dynamic-item-height', false);
		await testLayout('Vertical with fixed heights');
		settings.set_boolean('dynamic-item-height', true);

		settings.set_boolean('auto-hide-search', true);

		dialog.set_text_direction(Clutter.TextDirection.RTL);
		await testLayout('Horizontal right-to-left');

		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		await testLayout('Vertical right-to-left');
		dialog.set_text_direction(Clutter.TextDirection.LTR);

		// Change the layout while the dialog is open
		fill();
		await open();
		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		await settle('Orientation change');
		settings.set_int('clipboard-size', 1000);
		await settle('Size change');
		await close();
		assert(frames > 100, `Only ${frames} frames were checked`);

		// Load entries, but not the ones that are deleted before their card is created
		dialog.clearEntries();
		dialog.addEntries([createEntry(1000)]);
		dialog.clearEntries();
		const entries = Array.from({ length: ENTRY_COUNT }, (_, i) => createEntry(i));
		dialog.addEntries(entries);
		entries.at(-1)!.emit('delete');
		await waitFor(() => cards().length >= ENTRY_COUNT - 1, 'the entries were not loaded');
		await Scripting.sleep(200);
		const loaded = cards().map((card) => card.entry.id);
		assert(
			loaded.join() ===
				entries
					.slice(0, -1)
					.map((entry) => entry.id)
					.join(),
			`Loaded the wrong entries ${loaded.join()}`,
		);

		// Warm-up
		const focus = stage.key_focus;
		await waitFor(() => dialog.mapped, 'the warm-up did not start');
		assert(!dialog.opened, 'The warm-up opened the dialog');
		const { opacity } = dialog;
		assert(opacity === 1, `The dialog has opacity ${opacity} during the warm-up`);
		assert(cards().at(-1)!.cold, 'The warm-up started with warm cards');
		await waitFor(() => !dialog.mapped, 'the warm-up did not finish');
		assert(dialog.opacity === 255, 'The dialog is still transparent after the warm-up');
		assert(stage.key_focus === focus, 'The warm-up changed the key focus');
		assert(
			cards().every((card) => !card.cold),
			'Not all cards are warm after the warm-up',
		);
		await open();
		await settle('Open after the warm-up');
		await close();

		// Open during the warm-up
		dialog.clearEntries();
		dialog.addEntries(entries);
		await waitFor(() => dialog.mapped, 'the second warm-up did not start');
		dialog.open();
		assert(dialog.opened && dialog.opacity === 255, 'The dialog did not open during the warm-up');
		await settle('Open during the warm-up');
		assert(cards()[0]!.has_key_focus(), 'The first card is not focused after opening during the warm-up');
		await close();

		// Destroy during the warm-up, last because the extension no longer has a dialog afterwards
		dialog.clearEntries();
		dialog.addEntries(entries);
		await waitFor(() => dialog.mapped, 'the third warm-up did not start');
		await Scripting.sleep(50);
		assert(dialog.mapped, 'The third warm-up finished too early');
		extension.clipboardDialog = undefined;
		dialog.destroy();
		assert(
			dialog['_warmUpSourceId'] === 0 && dialog['_warmUpPaintId'] === 0 && container['_warmSourceId'] === 0,
			'The destroyed dialog still has a pending source',
		);
		await Scripting.sleep(500);
	} finally {
		stage.disconnect(paintId);
	}
}

/** Disabling the extension, which every screen lock does, leaves no actors behind */
async function testDisable({ uuid }: CopyousExtension) {
	const { uiGroup } = Main.layoutManager;

	async function setEnabled(enabled: boolean) {
		if (enabled) Main.extensionManager.enableExtension(uuid);
		else Main.extensionManager.disableExtension(uuid);
		// ExtensionState.ENABLED and ExtensionState.DISABLED
		const state = (enabled ? 1 : 2) as ExtensionState;
		await waitFor(() => Main.extensionManager.lookup(uuid)?.state === state, `the extension state is not ${state}`);
	}

	await setEnabled(false);
	const count = uiGroup.get_n_children();
	for (const state of ['empty', 'cards', 'open']) {
		/* eslint-disable no-await-in-loop */
		await setEnabled(true);
		const dialog = ((await waitForExtensionState()) as CopyousExtension).clipboardDialog!;
		const database = (await import(
			`${Main.extensionManager.lookup(uuid)!.dir.get_uri()}/lib/database/database.js`
		)) as { ClipboardEntry: typeof ClipboardEntry };
		if (state !== 'empty') {
			for (let i = 0; i < 3; i++)
				dialog.addEntry(
					new database.ClipboardEntry(i, 'Text', `Text ${i}`, false, null, GLib.DateTime.new_now_utc()),
				);
		}
		if (state === 'open') {
			dialog.open();
			await Scripting.sleep(300);
		}

		// A closed dialog resets the search, but a destroyed one has nothing left to reset
		const { searchEntry } = dialog['_header'];
		let resets = 0;
		searchEntry.connect('destroy', () =>
			Object.defineProperty(searchEntry, 'tag', { set: () => resets++, configurable: true }),
		);

		let destroyed = false;
		dialog['_scrollView']['_scrollContainer']['_statusItem'].connect('destroy', () => (destroyed = true));
		await setEnabled(false);
		const leaked = uiGroup.get_n_children() - count;
		assert(leaked === 0, `Disabling the extension (${state}) left ${leaked} actors in the ui group`);
		assert(destroyed, `Disabling the extension (${state}) did not destroy the status item`);
		assert(resets === 0, `Disabling the extension (${state}) reset the search of the destroyed dialog`);
		/* eslint-enable no-await-in-loop */
	}
	await setEnabled(true);
}

/** Checks that the dialog does not leave unredirection disabled, since fullscreen apps are slower without it */
async function testUnredirect(extension: CopyousExtension) {
	const compositor = Shell.Global.get().compositor;
	const { disable_unredirect: disableUnredirect, enable_unredirect: enableUnredirect } = compositor;
	let disableCount = 0;
	compositor.disable_unredirect = () => {
		disableCount++;
		disableUnredirect.call(compositor);
	};
	compositor.enable_unredirect = () => {
		disableCount--;
		enableUnredirect.call(compositor);
	};

	async function open() {
		Main.extensionManager.enableExtension(UUID);
		await waitFor(() => !!extension.clipboardDialog, 'the extension was not enabled');

		disableCount = 0;
		const dialog = extension.clipboardDialog!;
		dialog.open();
		assert(dialog.opened, 'The dialog did not open');
		await Scripting.sleep(250);
		assert(disableCount > 0, 'Unredirection is not disabled while the dialog is open');
		return dialog;
	}

	function disable() {
		Main.extensionManager.disableExtension(UUID);
		assert(!extension.clipboardDialog, 'The extension was not disabled immediately');
	}

	async function expectBalanced(name: string) {
		await Scripting.sleep(250);
		assert(disableCount === 0, `${name}: unredirection is disabled ${disableCount} times more than enabled`);
	}

	try {
		disable();

		// The overview also disables unredirection
		Main.overview.hide();
		await waitFor(() => !Main.overview.visible, 'the overview did not close');

		let dialog = await open();
		dialog.close();
		await waitFor(() => !dialog.mapped, 'the dialog did not close');
		await expectBalanced('Close');
		disable();

		await open();
		disable();
		await expectBalanced('Disable while open');

		dialog = await open();
		dialog.close();
		await Scripting.sleep(50);
		assert(dialog.mapped, 'The closing animation finished too early');
		disable();
		await expectBalanced('Disable while closing');
	} finally {
		compositor.disable_unredirect = disableUnredirect;
		compositor.enable_unredirect = enableUnredirect;
		Main.extensionManager.enableExtension(UUID);
		await waitFor(() => !!extension.clipboardDialog, 'the extension was not enabled again');
	}
}

async function testClearConfirmation(extension: CopyousExtension) {
	const settings = extension.settings;
	const dialog = extension.clipboardDialog!;
	const indicator = extension['indicator']!;
	const orientation = settings.get_enum('clipboard-orientation');
	const incognito = settings.get_boolean('incognito');
	const showAtPointer = settings.get_boolean('show-at-pointer');
	const positionHorizontal = settings.get_enum('clipboard-position-horizontal');
	const positionVertical = settings.get_enum('clipboard-position-vertical');
	settings.set_boolean('incognito', false);
	settings.set_boolean('show-at-pointer', false);
	settings.set_enum('clipboard-position-horizontal', 0);
	settings.set_enum('clipboard-position-vertical', 0);

	const seat = Clutter.get_default_backend().get_default_seat();
	const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
	const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
	const container = dialog['_scrollView']['_scrollContainer'];
	const cards = () => container.get_children().filter((child: Clutter.Actor) => 'entry' in child) as ClipboardItem[];
	const has = (text: string) => cards().some((card) => card.entry.content === text);
	const doubleClick = Clutter.Settings.get_default().double_click_time;
	assert(doubleClick >= 80, `The double-click time is ${doubleClick} ms`);

	async function click(actor: Clutter.Actor) {
		await clickAt(actor, 0);
	}

	/** Two presses 5 ms apart, queued before either is handled. */
	async function clickPair(actor: Clutter.Actor) {
		await clickAt(actor, 5000, false);
	}

	/** Two fast presses on the left of a row, clear of a checkbox at the right end. */
	async function clickLeftPair(actor: Clutter.Actor) {
		await clickAt(actor, 5000, true);
	}

	async function clickAt(actor: Clutter.Actor, secondUs: number, left = false) {
		const box = actor.get_transformed_extents();
		const x = left ? box.get_x() + 14 : box.get_x() + box.get_width() / 2;
		const y = box.get_y() + box.get_height() / 2;
		pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
		await Scripting.sleep(30);
		const time = GLib.get_monotonic_time();
		pointer.notify_button(time, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
		pointer.notify_button(time + 1000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
		if (secondUs !== 0) {
			pointer.notify_button(time + secondUs, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
			pointer.notify_button(time + secondUs + 1000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
		}
		await Scripting.sleep(30);
	}

	async function tap(key: number) {
		const time = GLib.get_monotonic_time();
		keyboard.notify_keyval(time, key, Clutter.KeyState.PRESSED);
		keyboard.notify_keyval(time + 1000, key, Clutter.KeyState.RELEASED);
		await Scripting.sleep(30);
	}

	async function copied(text: string) {
		const source = Meta.SelectionSourceMemory.new('text/plain;charset=utf-8', new TextEncoder().encode(text));
		Shell.Global.get().display.get_selection().set_owner(Meta.SelectionType.SELECTION_CLIPBOARD, source);
		await waitFor(() => has(text), `The copy ${text} is not in the window`);
		return cards().find((card) => card.entry.content === text)!;
	}

	let n = 0;
	async function seed() {
		n += 1;
		const plain = `plain ${n} kettle`;
		const pinned = `pinned ${n} kettle`;
		await copied(plain);
		const card = await copied(pinned);
		card.entry.pinned = true;
		return { plain, pinned };
	}

	async function stillThere(where: string, plain: string, pinned: string) {
		await Scripting.sleep(300);
		assert(has(plain) && has(pinned), `${where} cleared an entry`);
	}

	async function openDialog() {
		if (!dialog.opened) dialog.open();
		await waitFor(() => dialog.mapped, 'The dialog did not open');
		dialog['_header'].updateHeader(true, false);
		await Scripting.sleep(200);
	}

	async function closeDialog() {
		dialog.close();
		await waitFor(() => !dialog.mapped, 'The dialog did not close');
	}

	async function openMenu() {
		indicator.menu.open(0);
		await waitFor(() => indicator.menu.isOpen, 'The menu did not open');
		await Scripting.sleep(100);
	}

	const footer = () => dialog['_footer'].clearControl;
	const header = () => dialog['_header'].clearControl;
	const menuItem = () => indicator['_clearItem'];

	try {
		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		let entries = await seed();
		await openDialog();
		assert(!header().visible, 'The header buttons stay visible in vertical mode');
		assert(!header()['_checkbox'].is_visible(), 'The header checkbox is visible without its button');

		const footerButton = () => footer()['_button'] as St.Button;
		const footerCheckbox = () => footer()['_checkbox'] as St.Button;
		assert(footerButton().label === 'Clear', 'The footer does not start at Clear');
		const right = (actor: Clutter.Actor) => {
			const box = actor.get_transformed_extents();
			return box.get_x() + box.get_width();
		};
		const clearRight = right(footerButton());
		const footerRight = right(dialog['_footer']);
		assert(clearRight <= footerRight + 1, `Clear ends at ${clearRight}, the footer ends at ${footerRight}`);
		await clickPair(footerButton());
		const confirmRight = right(footerButton());
		assert(
			Math.abs(confirmRight - clearRight) <= 1,
			`Confirm ends at ${confirmRight}, Clear ended at ${clearRight}`,
		);
		assert(confirmRight <= right(dialog['_footer']) + 1, 'Confirm is outside the footer');
		assert(footerButton().label === 'Confirm', 'The footer did not arm');
		assert(footerButton().has_style_class_name('confirm'), 'Confirm does not use the accent style');
		assert(footerCheckbox().visible && !footerCheckbox().checked, 'The footer checkbox is not shown unchecked');
		await stillThere('The footer clicks', entries.plain, entries.pinned);
		assert(footerButton().label === 'Confirm', 'The immediate footer click disarmed');

		footerButton().grab_key_focus();
		await tap(Clutter.KEY_Left);
		assert(footerCheckbox().has_key_focus(), 'Left did not focus the footer checkbox');
		await tap(Clutter.KEY_space);
		assert(footerCheckbox().checked, 'Space did not check the footer checkbox');
		await tap(Clutter.KEY_Tab);
		assert(footerButton().has_key_focus(), 'Tab did not focus the footer button');
		await tap(Clutter.KEY_Escape);
		assert(dialog.opened, 'Escape closed the dialog');
		assert(footerButton().label === 'Clear' && !footerCheckbox().visible, 'Escape did not disarm the footer');

		await click(footerButton());
		await closeDialog();
		await openDialog();
		assert(footerButton().label === 'Clear' && !footerCheckbox().visible, 'Closing did not disarm the footer');

		await click(footerButton());
		await Scripting.sleep(doubleClick + 50);
		await click(footerButton());
		await waitFor(() => !has(entries.plain), 'The footer did not clear the plain entry');
		assert(has(entries.pinned), 'The footer cleared the pinned entry');
		assert(footerButton().label === 'Clear', 'The footer stayed armed after clearing');

		entries = await seed();
		await click(footerButton());
		await waitFor(() => footerCheckbox().width > 0, 'The footer checkbox has no size');
		await click(footerCheckbox());
		assert(footerCheckbox().checked, 'The footer checkbox click did not check it');
		assert(footerButton().label === 'Confirm', 'The footer checkbox click confirmed');
		await stillThere('The footer checkbox click', entries.plain, entries.pinned);
		await Scripting.sleep(doubleClick + 50);
		await click(footerButton());
		await waitFor(
			() => !has(entries.plain) && !has(entries.pinned),
			'The footer checkbox did not clear the pinned entry',
		);

		settings.set_enum('clipboard-orientation', Clutter.Orientation.HORIZONTAL);
		entries = await seed();
		await openDialog();
		const headerButton = () => header()['_button'] as St.Button;
		const headerCheckbox = () => header()['_checkbox'] as St.Button;
		assert(header().visible && headerButton().label === 'Clear', 'The header button is not shown');
		await clickPair(headerButton());
		assert(
			headerButton().label === 'Confirm' && headerCheckbox().visible && !headerCheckbox().checked,
			'The header did not arm',
		);
		await stillThere('The header clicks', entries.plain, entries.pinned);
		assert(headerButton().label === 'Confirm', 'The immediate header click disarmed');

		settings.set_enum('clipboard-orientation', Clutter.Orientation.VERTICAL);
		await Scripting.sleep(50);
		assert(!header().visible, 'The armed header button stays visible in vertical mode');
		assert(!headerCheckbox().mapped, 'The header checkbox stays on screen without its button');
		settings.set_enum('clipboard-orientation', Clutter.Orientation.HORIZONTAL);
		dialog['_header'].updateHeader(true, false);
		await Scripting.sleep(50);
		assert(
			header().visible && headerCheckbox().visible,
			'The header confirmation did not come back with its button',
		);

		headerButton().grab_key_focus();
		await tap(Clutter.KEY_ISO_Left_Tab);
		assert(headerCheckbox().has_key_focus(), 'Shift-Tab did not focus the header checkbox');
		await tap(Clutter.KEY_Return);
		assert(headerCheckbox().checked, 'Return did not check the header checkbox');
		await tap(Clutter.KEY_Escape);
		assert(dialog.opened, 'Escape closed the dialog from the header');
		assert(headerButton().label === 'Clear' && !headerCheckbox().visible, 'Escape did not disarm the header');

		await click(headerButton());
		await closeDialog();
		await openDialog();
		assert(headerButton().label === 'Clear', 'Closing did not disarm the header');

		await click(headerButton());
		await Scripting.sleep(doubleClick + 50);
		await click(headerButton());
		await waitFor(() => !has(entries.plain), 'The header did not clear the plain entry');
		assert(has(entries.pinned), 'The header cleared the pinned entry');

		entries = await seed();
		await click(headerButton());
		await waitFor(() => headerCheckbox().width > 0, 'The header checkbox has no size');
		await click(headerCheckbox());
		assert(
			headerCheckbox().checked && headerButton().label === 'Confirm',
			'The header checkbox click did not check it',
		);
		await stillThere('The header checkbox click', entries.plain, entries.pinned);
		await Scripting.sleep(doubleClick + 50);
		await click(headerButton());
		await waitFor(
			() => !has(entries.plain) && !has(entries.pinned),
			'The header checkbox did not clear the pinned entry',
		);

		await closeDialog();
		entries = await seed();
		await openMenu();
		const item = menuItem();
		const menuCheckbox = () => item['_checkbox'] as St.Button;
		await clickLeftPair(item);
		assert(indicator.menu.isOpen, 'The first menu click closed the menu');
		assert(
			item.label.text === 'Confirm' && menuCheckbox().visible && !menuCheckbox().checked,
			'The menu did not arm',
		);
		await stillThere('The menu clicks', entries.plain, entries.pinned);
		assert(indicator.menu.isOpen && item.label.text === 'Confirm', 'The immediate menu click confirmed');

		item.grab_key_focus();
		await tap(Clutter.KEY_Right);
		assert(menuCheckbox().has_key_focus(), 'Right did not focus the menu checkbox');
		await tap(Clutter.KEY_space);
		assert(menuCheckbox().checked, 'Space did not check the menu checkbox');
		assert(indicator.menu.isOpen, 'Checking the menu checkbox closed the menu');
		await stillThere('The menu checkbox key', entries.plain, entries.pinned);
		await click(menuCheckbox());
		assert(!menuCheckbox().checked, 'The menu checkbox click did not toggle it');
		assert(indicator.menu.isOpen && item.label.text === 'Confirm', 'The menu checkbox click confirmed');
		await stillThere('The menu checkbox click', entries.plain, entries.pinned);

		indicator.menu.close(0);
		await openMenu();
		assert(item.label.text === 'Clear History' && !menuCheckbox().visible, 'Closing the menu did not disarm');
		item.grab_key_focus();
		await tap(Clutter.KEY_Return);
		assert(indicator.menu.isOpen && item.label.text === 'Confirm', 'Return did not arm the menu');
		await tap(Clutter.KEY_Tab);
		assert(menuCheckbox().has_key_focus(), 'Tab did not focus the menu checkbox');
		indicator.menu.close(0);
		await openMenu();
		assert(item.label.text === 'Clear History', 'The menu stayed armed');

		await click(item.label);
		await Scripting.sleep(doubleClick + 50);
		await click(item.label);
		await waitFor(() => !has(entries.plain), 'The menu did not clear the plain entry');
		assert(has(entries.pinned), 'The menu cleared the pinned entry');
		assert(!indicator.menu.isOpen, 'Confirm left the menu open');

		entries = await seed();
		await openMenu();
		await click(item.label);
		await waitFor(() => menuCheckbox().width > 0, 'The menu checkbox has no size');
		await click(menuCheckbox());
		assert(menuCheckbox().checked, 'The menu checkbox click did not check it');
		assert(indicator.menu.isOpen, 'Checking the menu checkbox from a click closed the menu');
		await stillThere('The menu checkbox before confirm', entries.plain, entries.pinned);
		await Scripting.sleep(doubleClick + 50);
		await click(item.label);
		await waitFor(
			() => !has(entries.plain) && !has(entries.pinned),
			'The menu checkbox did not clear the pinned entry',
		);
		assert(!indicator.menu.isOpen, 'The menu stayed open after clearing');
	} finally {
		indicator.menu.close(0);
		if (dialog.opened) {
			dialog.close();
			await waitFor(() => !dialog.mapped, 'The dialog did not close after the clear test');
		}
		settings.set_enum('clipboard-orientation', orientation);
		settings.set_boolean('incognito', incognito);
		settings.set_boolean('show-at-pointer', showAtPointer);
		settings.set_enum('clipboard-position-horizontal', positionHorizontal);
		settings.set_enum('clipboard-position-vertical', positionVertical);
	}
}

export async function run() {
	const extension = await waitForExtensionState();
	const settings = extension.settings;
	const keys = [
		'dynamic-item-height',
		'auto-hide-search',
		'item-width',
		'item-height',
		'clipboard-orientation',
		'clipboard-size',
		'header-controls-visibility',
		'middle-click-action',
		'exclude-pinned',
		'exclude-tagged',
	] as const;
	const values = keys.map((key) => settings.get_value(key));

	// The history is loaded without waiting for it
	await waitFor(() => !!extension['entryTracker']?.['_database'], 'the database did not become ready');
	await Scripting.sleep(1000);

	try {
		await testClearConfirmation(extension);
		await testDialog(extension);
		await testUnredirect(extension);
	} finally {
		keys.forEach((key, i) => settings.set_value(key, values[i]!));
	}

	await testDisable(extension);
}
