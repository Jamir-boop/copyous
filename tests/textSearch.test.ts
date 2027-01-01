import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTextSearch } from '../src/lib/misc/textSearch.js';

const search = createTextSearch('en');

function expectSearch(
	contains: (text: string, query: string) => boolean,
	expected: boolean,
	pairs: [string, string][],
) {
	for (const [text, query] of pairs) {
		assert.equal(contains(text, query), expected, `${JSON.stringify(query)} in ${JSON.stringify(text)}`);
	}
}

void test('ignores case and accents in the text and in the query', () => {
	expectSearch(search, true, [
		['The Café', 'cafe'],
		['the cafe', 'CAFÉ'],
		['smørrebrød', 'smorrebrod'],
		['Łódź', 'lodz'],
		['don’t', "don't"],
		['İstanbul', 'istanbul'],
		['first\nsecond\tthird', 'FIRST\nsecond\tth'],
		['anything', ''],
	]);
});

void test('does not find other text', () => {
	expectSearch(search, false, [
		['cafe', 'cafes'],
		['', 'a'],
		['a-b', 'ab'],
		['a\nb', 'a b'],
		['日本', 'a'],
	]);
});

void test('searches other scripts, emoji and letters without an ASCII character', () => {
	expectSearch(search, true, [
		['Привет мир', 'МИР'],
		['日本語', '本'],
		['done 😀!', '😀'],
		['Straße', 'STRAßE'],
	]);
	expectSearch(search, false, [
		['Привет', 'мир'],
		['😀', '😁'],
	]);
});

void test('ignores characters that are not visible', () => {
	expectSearch(search, true, [
		['cafe\u0301 noir', 'cafe noir'],
		['zero\u200bwidth', 'zerowidth'],
		['soft\u00adhyphen', 'softhyphen'],
	]);
});

void test('follows the language', () => {
	assert.equal(search('öl', 'ol'), true);
	assert.equal(createTextSearch('sv')('öl', 'ol'), false);
	assert.equal(createTextSearch('lt')('Lietuvy', 'lietuvi'), true);
});
