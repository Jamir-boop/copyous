import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTextSearch } from '../src/lib/misc/textSearch.js';

/** The search this one replaces: compares every part of the text with the query */
function containsSlow(locale: string, text: string, query: string): boolean {
	const collator = new Intl.Collator(locale, { sensitivity: 'base' });
	for (let offset = 0; offset <= text.length - query.length; offset++) {
		if (collator.compare(text.substring(offset, offset + query.length), query) === 0) return true;
	}
	return false;
}

const LOCALES = ['en', 'es', 'sv', 'de', 'ru', 'el', 'ja', 'ko'];

void test('finds the same text as the old search', () => {
	const pairs: [string, string][] = [
		['The Café', 'CAFÉ'],
		['smørrebrød', 'smorrebrod'],
		['Łódź', 'lodz'],
		['İstanbul', 'istanbul'],
		['Lietuvy', 'lietuvi'],
		['mañana', 'MAÑANA'],
		['n\u0303o', 'ño'],
		['cañón', 'n\u0303on'],
		['Straße', 'straße'],
		['Straße', 'strasse'],
		['Öl', 'ol'],
		['Ελληνικά', 'ελληνικά'],
		['ΣΙΓΜΑ', 'σιγμα'],
		['Привет мир', 'привет'],
		['안녕하세요', '안녕'],
		['日本語', '本'],
		['カタカナ', 'かたかな'],
		['パ', 'は'],
		['ヴ', 'う'],
		['ぁ', 'あ'],
		['done 😀!', '😀'],
		['cafe\u0301', 'café'],
		['zero\u200bwidth', 'zerowidth'],
		['soft\u00adhyphen', 'softhyphen'],
		['ﬁle', 'file'],
		['œufs', 'oeufs'],
		['ß', 'ss'],
		['v', 'w'],
		['café', 'cafes'],
	];

	const lost: string[] = [];
	const extra: string[] = [];
	for (const locale of LOCALES) {
		const search = createTextSearch(locale);
		for (const [text, query] of pairs) {
			const folded = search(text, query);
			const old = containsSlow(locale, text, query);
			const name = `${locale}: ${JSON.stringify(query)} in ${JSON.stringify(text)}`;
			if (old && !folded) lost.push(name);
			else if (!old && folded) extra.push(name);
		}
	}

	// Small and large kana are equal for the collator, but the fold keeps them apart
	assert.deepEqual(lost.sort(), LOCALES.flatMap((locale) => [`${locale}: "あ" in "ぁ"`]).sort());
	// The fold drops characters the collator ignores, so it also finds text the old search of equal length misses
	const ignored = (locale: string) =>
		[
			'"n\u0303on" in "cañón"',
			'"softhyphen" in "soft\u00adhyphen"',
			'"zerowidth" in "zero\u200bwidth"',
			'"ño" in "n\u0303o"',
		].map((pair) => `${locale}: ${pair}`);
	assert.deepEqual(extra.sort(), LOCALES.flatMap(ignored).sort());
});

void test('follows the language', () => {
	assert.equal(createTextSearch('en')('Öl', 'ol'), true);
	assert.equal(createTextSearch('sv')('Öl', 'ol'), false);
	assert.equal(createTextSearch('de')('Straße', 'strasse'), false);
	assert.equal(createTextSearch('lt')('Lietuvy', 'lietuvi'), true);
	assert.equal(createTextSearch('en')('Lietuvy', 'lietuvi'), false);
	assert.equal(createTextSearch('da')('bær', 'baer'), false);
	assert.equal(createTextSearch('da')('bær', 'bær'), true);
});
