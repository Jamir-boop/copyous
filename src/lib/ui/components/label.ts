import GObject from 'gi://GObject';
import St from 'gi://St';

import { registerClass } from '../../common/gjs.js';

// Smaller than any readable text, so that a preview limited by them always fills its area
const MIN_GLYPH_WIDTH = 2;

export const MIN_LINE_HEIGHT = 8;

/**
 * A long text is cut to this many times the length that fits before its indentation is normalized, since that takes time
 * and makes the text shorter
 */
export const NORMALIZE_MARGIN = 4;

interface ConstructorProps {
	tabWidth: number;
}

/**
 * Remove leading/trailing blank lines (empty lines or lines containing just spaces/tabs)
 * @param text The text to trim
 */
export function trim(text: string): string {
	// Not a regex for the trailing lines, since that takes quadratic time for many blank lines
	const end = text.indexOf('\n', text.trimEnd().length);
	return (end === -1 ? text : text.slice(0, end)).replace(/^([ \t]*\n)*/, '');
}

/**
 * Normalize indentation by replacing tabs with spaces and removing any leading indentation
 * @param text The text to normalize
 * @param tabWidth The number of spaces in a tab
 */
export function normalizeIndentation(text: string, tabWidth: number): string {
	// Replace tabs with spaces
	text = text.replaceAll('\t', ' '.repeat(tabWidth));

	// Remove leading indentation
	let length = Number.MAX_SAFE_INTEGER;
	for (const match of text.matchAll(/^ *(?! |$)/gm)) {
		length = Math.min(length, match[0].length);
	}

	if (length === Number.MAX_SAFE_INTEGER) return text;

	return text.replace(new RegExp('^' + ' '.repeat(length), 'gm'), '');
}

/**
 * The maximum number of characters that fit in an area
 * @param width The width of the area in pixels
 * @param height The height of the area in pixels
 */
export function getPreviewLength(width: number, height: number): number {
	return Math.ceil((width * height) / (MIN_GLYPH_WIDTH * MIN_LINE_HEIGHT));
}

/**
 * Cut text without splitting a surrogate pair
 * @param text The text to cut
 * @param maxLength The maximum number of characters
 */
export function cut(text: string, maxLength: number): string {
	return text.length > maxLength ? text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '') : text;
}

@registerClass({
	Properties: {
		'label': GObject.ParamSpec.string('label', null, null, GObject.ParamFlags.READWRITE, ''),
		'tab-width': GObject.ParamSpec.int('tab-width', null, null, GObject.ParamFlags.READWRITE, 1, 8, 4),
	},
})
export class Label extends St.Label {
	private _tabWidth: number = 4;
	private _label: string = '';
	private _maxLength: number = Infinity;

	constructor(props: Partial<St.Label.ConstructorProps> & Partial<ConstructorProps>) {
		super(props);

		const params = {
			...{ tabWidth: 4 },
			...props,
		} as ConstructorProps;

		this._tabWidth = params.tabWidth;
		this.updateLabel();
	}

	get label() {
		return this._label;
	}

	set label(text: string) {
		if (this._label === text) return;

		this._label = text;
		this.updateLabel();
		this.notify('label');
	}

	get tabWidth() {
		return this._tabWidth;
	}

	set tabWidth(tabWidth: number) {
		if (this._tabWidth === tabWidth) return;
		this._tabWidth = tabWidth;
		this.updateLabel();
		this.notify('tab-width');
	}

	/** Limits the rendered text to what fits in an area of `width` by `height`, `label` keeps the full text */
	public setPreviewSize(width: number, height: number) {
		const maxLength = getPreviewLength(width, height);
		if (this._maxLength === maxLength) return;
		this._maxLength = maxLength;
		this.updateLabel();
	}

	private updateLabel() {
		const text = cut(trim(this.label), this._maxLength * NORMALIZE_MARGIN);
		this.text = cut(normalizeIndentation(text, this.tabWidth), this._maxLength);
	}
}
