import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import type CopyousExtension from '../../extension.js';
import { registerClass } from '../common/gjs.js';
import {
	get_first_visible_child,
	get_last_visible_child,
	get_next_visible_sibling,
	get_previous_visible_sibling,
} from '../misc/actor.js';
import { ClipboardItem } from './items/clipboardItem.js';
import { State, StatusItem } from './items/statusItem.js';
import { SearchQuery } from './searchEntry.js';

/** Time in ms between two slices of warming cards, about one frame */
const WARM_INTERVAL = 16;

/** Time in µs after which a slice of warming cards ends */
const WARM_SLICE = 4000;

/** Maximum number of cards in a slice, which limits the layout and paint work of the next frame */
const WARM_SLICE_CARDS = 4;

/** The position of a card in the last allocation, relative to the start of the scroll direction */
interface CardExtent {
	readonly card: ClipboardItem;
	readonly start: number;
	readonly end: number;
	painted: boolean | null;
}

/**
 * Cards start cold, i.e. without their content. Cards are warmed before they enter the viewport, all other cards are
 * warmed in slices.
 */
@registerClass()
export class ClipboardScrollContainer extends St.BoxLayout {
	private readonly _statusItem: StatusItem;
	private _lastFocus: Clutter.Actor | null = null;
	private _lastQuery: SearchQuery | null = null;

	// The styled children, since styling a child again restyles and relayouts it
	private _firstCard: St.Widget | null = null;
	private _lastCard: St.Widget | null = null;

	// Reading the allocations of all cards in every frame of a scroll animation is slow
	private _extents: CardExtent[] = [];
	private _viewportChanged: boolean = false;
	private _warmSourceId: number = 0;
	private _onWarm: (() => void) | null = null;

	constructor(ext: CopyousExtension) {
		super({
			style_class: 'clipboard-item-list',
			x_align: Clutter.ActorAlign.START,
			x_expand: false,
		});

		this._statusItem = new StatusItem(ext);
		this.updateVisible();

		// The status item is not a child while there are cards
		this.connect('destroy', () => this._statusItem.destroy());
	}

	private updateVisible() {
		// The status item is always the last child
		const showsStatus = this._statusItem.get_parent() !== null;
		const first = get_first_visible_child(this);
		if (first === null || first === this._statusItem) {
			if (!showsStatus) this.add_child(this._statusItem);
			this.x_align = Clutter.ActorAlign.CENTER;
			this.x_expand = true;

			// Without cards, the status item is the only child
			this._statusItem.state = this.get_n_children() === 1 ? State.Empty : State.NoResults;
		} else if (showsStatus) {
			this.remove_child(this._statusItem);
			this.x_align = Clutter.ActorAlign.START;
			this.x_expand = false;
		}

		this.updatePseudoclasses();
		this.queueWarmSlice();
	}

	private get cards(): ClipboardItem[] {
		return this.get_children().filter(
			(child) => child instanceof ClipboardItem && child.visible,
		) as ClipboardItem[];
	}

	private get adjustment(): St.Adjustment {
		return this.orientation === Clutter.Orientation.HORIZONTAL ? this.hadjustment : this.vadjustment;
	}

	private updateExtents(): void {
		const vertical = this.orientation === Clutter.Orientation.VERTICAL;
		const rtl = this.text_direction === Clutter.TextDirection.RTL;
		const upper = this.adjustment.upper;
		this._extents = this.cards.map((card) => {
			const { x1, y1, x2, y2 } = card.allocation;
			const [start, end] = vertical ? [y1, y2] : rtl ? [upper - x2, upper - x1] : [x1, x2];
			return { card, start, end, painted: null };
		});
	}

	/** Whether cards keep their height when they become warm */
	private get hasFixedHeights(): boolean {
		return this._extents[0]?.card.natural_height_set ?? true;
	}

	/**
	 * Warms the cards in the viewport. If cards can change their height, then this includes the cards before the viewport,
	 * since they would move the cards in the viewport.
	 * @param target If set, also warm the cards of the viewport centered on this card
	 */
	private warmCards(target: Clutter.Actor | null = null): void {
		if (!this.mapped) return;

		const { value, page_size: pageSize } = this.adjustment;
		const fixedHeights = this.hasFixedHeights;
		let end = value + pageSize;
		let shrunk = 0;
		for (const { card, start: cardStart, end: cardEnd } of this._extents) {
			if (fixedHeights && cardEnd <= value) continue;
			if (!target && cardStart - shrunk >= end) break;

			if (card.cold) {
				const [, coldHeight] = card.get_preferred_height(card.width);
				card.warm();
				const [, height] = card.get_preferred_height(card.width);
				shrunk += coldHeight - height;
			}

			if (card === target) {
				end = Math.max(end, cardEnd - shrunk + pageSize / 2);
				target = null;
			}
		}
	}

	/** Warms the cards in the viewport before a frame, not directly when it changes since that can be in an allocation */
	public update(): void {
		if (!this._viewportChanged) return;
		this._viewportChanged = false;
		this.warmCards();
	}

	/**
	 * Updates which cards are painted when the viewport or the cards moved. Cards that are more than one page away are
	 * transparent, since the fade effect of the scroll view disables culling.
	 */
	public updateViewport(): void {
		this._viewportChanged = true;

		const { value, page_size: pageSize } = this.adjustment;
		for (const extent of this._extents) {
			const near = extent.end >= value - pageSize && extent.start <= value + 2 * pageSize;
			const painted = near && !extent.card.cold;
			if (extent.painted === painted) continue;

			extent.painted = painted;
			extent.card.opacity = painted ? 255 : 0;
		}
	}

	/**
	 * Warms all cards in slices, including cards that are added later
	 * @param onWarm Called every time that no cold card is left
	 */
	public startWarming(onWarm: () => void = () => {}): void {
		this._onWarm = onWarm;
		this.queueWarmSlice();
	}

	public stopWarming(): void {
		if (this._warmSourceId) GLib.source_remove(this._warmSourceId);
		this._warmSourceId = 0;
		this._onWarm = null;
	}

	private queueWarmSlice(): void {
		if (!this._onWarm || this._warmSourceId) return;

		this._warmSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WARM_INTERVAL, () => {
			const end = GLib.get_monotonic_time() + WARM_SLICE;
			const coldCards = this.cards.filter((card) => card.cold);
			for (const card of coldCards.slice(0, WARM_SLICE_CARDS)) {
				card.warm();
				if (GLib.get_monotonic_time() >= end) break;
			}
			if (coldCards.some((card) => card.cold)) return GLib.SOURCE_CONTINUE;

			this._warmSourceId = 0;
			this._onWarm?.();
			return GLib.SOURCE_REMOVE;
		});
	}

	private updatePseudoclasses(): void {
		const first = get_first_visible_child(this) as St.Widget | null;
		const last = get_last_visible_child(this) as St.Widget | null;
		if (this._firstCard !== first) {
			this._firstCard?.remove_style_pseudo_class('first-child');
			first?.add_style_pseudo_class('first-child');
			this._firstCard = first;
		}
		if (this._lastCard !== last) {
			this._lastCard?.remove_style_pseudo_class('last-child');
			last?.add_style_pseudo_class('last-child');
			this._lastCard = last;
		}
	}

	private nextFocus(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		const newFocus = get_next_visible_sibling(child) ?? get_previous_visible_sibling(child);
		if (newFocus && newFocus !== this._statusItem) {
			this.focusChild(newFocus, animate);
		} else {
			// Navigate to the search entry
			global.focus_manager.get_group(this).grab_key_focus();
		}
	}

	public resetFocus(): void {
		this._lastFocus = null;
	}

	public focusChild(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		this._lastFocus = child;
		child.grab_key_focus();
		this.scrollToChild(child, animate);
	}

	public scrollToFocus(animate: boolean = true): void {
		for (const child of this.get_children()) {
			if (child.has_key_focus()) {
				this._lastFocus = child;
				this.scrollToChild(child, animate);
				return;
			}
		}
	}

	public scrollToChild(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		// Update the layout before and after warming the cards, which is not needed if it does not move the child
		this.get_allocation_box();
		if (!this.hasFixedHeights) {
			this.warmCards(child);
			this.get_allocation_box();
		}

		const box = child.get_allocation_box();
		let adjustment: St.Adjustment;
		let value: number;
		if (this.orientation === Clutter.Orientation.HORIZONTAL) {
			adjustment = this.hadjustment;
			value = box.x1 + box.get_width() * 0.5 - adjustment.page_size * 0.5;
			if (this.text_direction === Clutter.TextDirection.RTL) {
				value = adjustment.get_upper() - adjustment.page_size - value;
			}
		} else {
			adjustment = this.vadjustment;
			value = box.y1 + box.get_height() * 0.5 - adjustment.page_size * 0.5;
		}

		if (animate) {
			adjustment.ease(value, { duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
		} else {
			adjustment.value = value;
		}
	}

	public addItem(item: ClipboardItem): void {
		this.insertOrMoveItem(item);

		// Move item when datetime changes
		item.entry.connectObject('notify::datetime', () => this.insertOrMoveItem(item, false), item);

		// Delete item when deleted
		item.entry.connectObject('delete', () => this.removeItem(item), item);

		// Update search only when properties used by search can change.
		// prettier-ignore
		item.entry.connectObject(
			'notify::content', () => this.updateSearch(item),
			'notify::pinned', () => this.updateSearch(item),
			'notify::tag', () => this.updateSearch(item),
			'notify::type', () => this.updateSearch(item),
			'notify::metadata', () => this.updateSearch(item),
			'notify::title', () => this.updateSearch(item),
			item);
	}

	private insertOrMoveItem(item: ClipboardItem, search: boolean = true): void {
		// Move the item after the others, which are sorted, and then to its place between them
		const others =
			this.get_n_children() - Number(this._statusItem.get_parent() === this) - Number(item.get_parent() === this);
		if (item.get_parent() === this) this.set_child_at_index(item, others);
		else this.insert_child_at_index(item, others);

		let low = 0;
		let high = others;
		while (low < high) {
			const middle = (low + high) >> 1;
			const other = this.get_child_at_index(middle) as ClipboardItem;
			if (other.entry.datetime.compare(item.entry.datetime) <= 0) high = middle;
			else low = middle + 1;
		}
		if (low < others) this.set_child_at_index(item, low);

		if (search && this._lastQuery) {
			this.updateSearch(item);
		} else {
			this.updateVisible();
		}
	}

	public clearItems(): void {
		let focus = false;
		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem) {
				focus ||= child.has_key_focus();
				this.destroyItem(child);
			}
		}
		this.updateVisible();

		if (focus) {
			// Navigate to the search entry
			global.focus_manager.get_group(this).navigate_focus(this, St.DirectionType.UP, true);
		}
	}

	// Settings and other long-living objects have handlers for the item, so it is only freed when it is destroyed
	private destroyItem(item: ClipboardItem): void {
		if (this._lastFocus === item) this._lastFocus = null;
		if (this._firstCard === item) this._firstCard = null;
		if (this._lastCard === item) this._lastCard = null;
		this._extents = [];
		this.remove_child(item);
		item.destroy();
	}

	public removeItem(child: ClipboardItem): void {
		if (child.get_parent() !== this) return;

		const hasKeyFocus = child.has_key_focus();
		let newFocus = null;
		if (hasKeyFocus) {
			newFocus = get_next_visible_sibling(child) ?? get_previous_visible_sibling(child);
		}

		this.destroyItem(child);
		this.updateVisible();

		if (hasKeyFocus) {
			if (newFocus && newFocus !== this._statusItem) {
				this.focusChild(newFocus);
			} else {
				this._lastFocus = null;

				// Navigate to the search entry
				global.focus_manager.get_group(this).navigate_focus(this, St.DirectionType.UP, true);
			}
		}
	}

	public selectItem(index: number): boolean {
		let i = 0;
		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem && child.visible) {
				if (i === index) {
					this.focusChild(child);
					return true;
				}

				i++;
			}
		}

		return false;
	}

	public selectNextItem() {
		let focusChild: ClipboardItem | null = null;

		for (const child of this.get_children()) {
			if (focusChild === null && child instanceof ClipboardItem && child.visible) {
				focusChild = child;
			}

			if (child.has_key_focus()) {
				this.nextFocus(child);
				return;
			}
		}

		if (focusChild !== null) {
			this.focusChild(focusChild);
		}
	}

	public search(query: SearchQuery): void {
		this._lastQuery = query;

		let focusChild: ClipboardItem | null = null;
		let hadFocus = false;
		let firstVisible: ClipboardItem | null = null;
		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem) {
				const hasFocus = child.has_key_focus();
				hadFocus ||= hasFocus;
				child.search(query);
				if (hasFocus) focusChild = child;
				if (child.visible && firstVisible === null) firstVisible = child;
			}
		}
		this.updateVisible();

		if (focusChild && focusChild.visible) {
			this.focusChild(focusChild, false);
		} else if (this._lastFocus && this._lastFocus.visible) {
			this.scrollToChild(this._lastFocus, false);
		} else if (hadFocus && firstVisible !== null) {
			this.focusChild(firstVisible, false);
		}
	}

	private updateSearch(item: ClipboardItem): void {
		if (!this._lastQuery) return;

		const hasKeyFocus = item.has_key_focus();
		item.search(this._lastQuery);
		this.updateVisible();
		if (hasKeyFocus && !item.visible) this.nextFocus(item, false);
	}

	public activateFirst(): void {
		const first = get_first_visible_child(this);
		if (first instanceof St.Button) {
			first.vfunc_clicked(1);
		}
	}

	override vfunc_navigate_focus(from: Clutter.Actor | null, direction: St.DirectionType): boolean {
		// Navigation from the search entry
		if (from?.get_parent() !== this) {
			// If tab navigation is used, then focus on first or last child
			if (direction === St.DirectionType.TAB_FORWARD || direction === St.DirectionType.TAB_BACKWARD) {
				this._lastFocus = null;
				const child =
					direction === St.DirectionType.TAB_BACKWARD
						? get_last_visible_child(this)
						: get_first_visible_child(this);
				if (child !== this._statusItem) {
					this._lastFocus = child;
				}
			}

			// If the last focus is null or not visible, then focus the first visible child
			if (this._lastFocus === null || !this._lastFocus.visible || this._lastFocus.get_parent() !== this) {
				this._lastFocus = null;
				const child = get_first_visible_child(this);
				if (child !== this._statusItem) {
					this._lastFocus = child;
				}
			}

			// Navigate to the search entry
			if (!this._lastFocus) return Clutter.EVENT_PROPAGATE;

			this._lastFocus.grab_key_focus();
			this.scrollToChild(this._lastFocus);
			return Clutter.EVENT_STOP;
		}

		const first = get_first_visible_child(this);
		const last = get_last_visible_child(this);
		if (this.orientation === Clutter.Orientation.HORIZONTAL) {
			// If up or shift tab navigation then focus the search entry
			if (direction === St.DirectionType.UP) {
				this._lastFocus = from;
				// Navigate to the search entry
				return Clutter.EVENT_PROPAGATE;
			}

			// Ignore down navigation
			if (direction === St.DirectionType.DOWN) {
				return Clutter.EVENT_STOP;
			}
		} else {
			// If on the first child then focus the search entry
			if (from === first && direction === St.DirectionType.UP) {
				this._lastFocus = from;
				// Navigate to the search entry
				return Clutter.EVENT_PROPAGATE;
			}

			// If on the last child then focus on footer
			if (from === last && direction === St.DirectionType.DOWN) {
				this._lastFocus = from;
				return Clutter.EVENT_PROPAGATE;
			}

			// Ignore left and right navigation
			if (direction === St.DirectionType.LEFT || direction === St.DirectionType.RIGHT) {
				return Clutter.EVENT_STOP;
			}
		}

		// If on first child and shift tab navigation then focus the search entry
		if (from === first && direction === St.DirectionType.TAB_BACKWARD) {
			this._lastFocus = from;
			// Navigate to the search entry
			return Clutter.EVENT_PROPAGATE;
		}

		// If on last child and tab navigation then focus the footer
		if (from === last && direction === St.DirectionType.TAB_FORWARD) {
			this._lastFocus = from;
			// Navigate to footer
			return Clutter.EVENT_PROPAGATE;
		}

		// Otherwise map navigation to tab navigation due to weird behavior for a larger number of items
		const tabDirection =
			direction === St.DirectionType.TAB_FORWARD ||
			direction === St.DirectionType.RIGHT ||
			direction === St.DirectionType.DOWN
				? St.DirectionType.TAB_FORWARD
				: St.DirectionType.TAB_BACKWARD;
		const res = super.vfunc_navigate_focus(from, tabDirection);
		this.scrollToFocus();
		return res;
	}

	override vfunc_allocate(box: Clutter.ActorBox): void {
		super.vfunc_allocate(box);

		// The scroll offset depends on the total size in right-to-left text direction, but St only updates it on scrolling
		if (this.text_direction === Clutter.TextDirection.RTL) this.invalidate_transform();

		this.updateExtents();
		this.updateViewport();
	}

	override vfunc_unmap(): void {
		this.stopWarming();

		super.vfunc_unmap();
	}

	override vfunc_map(): void {
		this._lastFocus = null;
		this.hadjustment.value = 0;
		this.vadjustment.value = 0;

		super.vfunc_map();
	}
}
