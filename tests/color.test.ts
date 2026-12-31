/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Color, ColorSpaces } from '../src/lib/common/color.js';

// Defined by GNOME Shell
Math.clamp ??= (x, lower, upper) => Math.min(Math.max(x, lower), upper);

test('names', () => {
	assert.equal(Color.parse('RebeccaPurple')?.toString(), 'rgb(102 51 153)');
	assert.equal(Color.parse('purple rain'), null);

	// Properties that every object inherits
	assert.equal(Color.parse('constructor'), null);
	assert.equal(Color.parse('__proto__'), null);
});

test('long text', () => {
	assert.equal(Color.parse(`rgb(${' '.repeat(1_000_000)}1 2 3)`), null);
});

test('alpha of hex colors', () => {
	assert.equal(Color.parse('#ff000000')?.rgb().toString(), 'rgb(255 0 0 / 0)');
	assert.equal(Color.parse('#f000')?.rgb().toString(), 'rgb(255 0 0 / 0)');
	assert.equal(Color.parse('#f008')?.rgb().toString(), 'rgb(255 0 0 / 0.53)');
	assert.equal(Color.parse('#f00')?.rgb().toString(), 'rgb(255 0 0)');
});

/** Each color in the order of `ColorSpaces` */
const CONVERSIONS = [
	[
		'rgb(255 255 255)',
		'#ffffff',
		'hsl(0 0% 100%)',
		'hwb(0 100% 0%)',
		'color(srgb-linear 1 1 1)',
		'color(xyz 0.9505 1 1.0891)',
		'lab(100 0 0)',
		'lch(100 0 0)',
		'oklab(1 0 0)',
		'oklch(1 0 0)',
	],
	[
		'rgb(255 0 0)',
		'#ff0000',
		'hsl(0 100% 50%)',
		'hwb(0 0% 0%)',
		'color(srgb-linear 1 0 0)',
		'color(xyz 0.4124 0.2126 0.0193)',
		'lab(54.29 80.8 69.89)',
		'lch(54.29 106.84 40.86)',
		'oklab(0.63 0.22 0.13)',
		'oklch(0.63 0.26 29.23)',
	],
	[
		'rgb(0 128 0)',
		'#008000',
		'hsl(120 100% 25%)',
		'hwb(120 0% 50%)',
		'color(srgb-linear 0 0.22 0)',
		'color(xyz 0.0772 0.1544 0.0257)',
		'lab(46.28 -47.55 48.59)',
		'lch(46.28 67.98 134.38)',
		'oklab(0.52 -0.14 0.11)',
		'oklch(0.52 0.18 142.5)',
	],
];

test('conversions', () => {
	for (const expected of CONVERSIONS) {
		const color = Color.parse(expected[0]!)!;
		assert.deepEqual(
			ColorSpaces.map((space) => color.toColor(space).toString()),
			expected,
		);
	}
});

test('colors without hue', () => {
	assert.equal(Color.parse('hwb(0 100% 0%)')?.hex().toString(), '#ffffff');
	assert.equal(Color.parse('hwb(120 50% 50%)')?.hex().toString(), '#808080');
	assert.equal(Color.parse('hwb(120 80% 80%)')?.hex().toString(), '#808080');
	assert.equal(Color.parse('lab(100 0 0)')?.hex().toString(), '#ffffff');
	assert.equal(Color.parse('lch(100 0 0)')?.hex().toString(), '#ffffff');
});

test('lab() and lch() to rgb', () => {
	// https://github.com/web-platform-tests/wpt/blob/master/css/css-color/lab-001.html
	assert.equal(Color.parse('lab(46.2775% -47.5621 48.5837)')?.hex().toString(), '#008000');
	assert.equal(Color.parse('lch(46.2775% 67.9892 134.3912)')?.hex().toString(), '#008000');
});
