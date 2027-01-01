/** The old search: compares every part of the text with the query, which is slow but works for all languages */
function containsSlow(collator: Intl.Collator, text: string, query: string): boolean {
	for (let offset = 0; offset <= text.length - query.length; offset++) {
		if (collator.compare(text.substring(offset, offset + query.length), query) === 0) return true;
	}
	return false;
}

/**
 * Creates a function that checks whether a text contains a query, ignoring case and accents like the collator does.
 *
 * Replaces each character by the ASCII character that the collator calls equal, so that a plain search is enough. This
 * follows the language, for example `ö` is equal to `o` in English, but not in Swedish.
 *
 * shortcut: a letter that the collator splits, for example `œ`, is not split here, upgrade when somebody misses `oe`
 * @param locale The language, the one of the system by default
 */
export function createTextSearch(locale?: string): (text: string, query: string) => boolean {
	const collator = new Intl.Collator(locale, { sensitivity: 'base' });
	const asciiCharacters = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

	const foldedCharacters = new Map<string, string>();

	function foldCharacter(character: string): string {
		let folded = foldedCharacters.get(character);
		if (folded === undefined) {
			// The collator ignores some characters, for example combining accents
			if (collator.compare(character, '') === 0) folded = '';
			else folded = asciiCharacters.find((ascii) => collator.compare(ascii, character) === 0) ?? character;
			foldedCharacters.set(character, folded);
		}
		return folded;
	}

	// Some languages have equal letters in ASCII, for example `v` and `w` in Finnish
	const equalLetters = asciiCharacters.filter((c) => foldCharacter(c).toLowerCase() !== c.toLowerCase()).join('');
	const foldable = new RegExp(`[^ -~\\t\\n\\r]${equalLetters && `|[${equalLetters}]`}`, 'gu');
	const fold = (text: string) => text.replace(foldable, foldCharacter).toLowerCase();

	return (text, query) => {
		if (query.length === 0) return true;

		const foldedQuery = fold(query);
		if (!/^[\t\n\r -~]+$/.test(foldedQuery)) return containsSlow(collator, text, query);
		return fold(text).includes(foldedQuery);
	};
}
