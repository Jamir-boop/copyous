/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Color } from '../src/lib/common/color.js';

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
