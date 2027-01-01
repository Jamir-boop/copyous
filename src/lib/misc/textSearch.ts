/**
 * Creates a function that checks whether a text contains a query, ignoring case and accents like the collator does.
 *
 * Replaces each character by the ASCII character that the collator calls equal, or otherwise by the base letter of the
 * character, so that a plain search is enough. This follows the language, for example `ö` is equal to `o` in English,
 * but not in Swedish.
 *
 * shortcut: a letter that the collator splits, for example `œ`, is not split here, upgrade when somebody misses `oe`
 * shortcut: kana with a voicing mark, for example `パ`, is not folded onto `は`, upgrade when a Japanese search misses it
 * @param locale The language, the one of the system by default
 */
export function createTextSearch(locale?: string): (text: string, query: string) => boolean {
	const collator = new Intl.Collator(locale, { sensitivity: 'base' });
	const asciiCharacters = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

	const foldedCharacters = new Map<string, string>();

	function foldCharacter(character: string): string {
		let folded = foldedCharacters.get(character);
		if (folded === undefined) {
			if (collator.compare(character, '') === 0) folded = '';
			else {
				const base = character.normalize('NFD')[0]!.toLowerCase();
				const katakana = String.fromCharCode(character.charCodeAt(0) - 0x60);
				const equal = asciiCharacters.find((ascii) => collator.compare(ascii, character) === 0);
				folded = (
					equal ??
					(collator.compare(base, character) === 0
						? base
						: collator.compare(katakana, character) === 0
							? katakana
							: character)
				).toLowerCase();
			}
			foldedCharacters.set(character, folded);
		}
		return folded;
	}

	// Some languages have equal letters in ASCII, for example `v` and `w` in Finnish
	const equalLetters = asciiCharacters.filter((c) => foldCharacter(c) !== c.toLowerCase()).join('');
	const foldable = new RegExp(`[^ -~\\t\\n\\r]${equalLetters && `|[${equalLetters}]`}`, 'gu');
	const fold = (text: string) => text.replace(foldable, foldCharacter).toLowerCase();

	return (text, query) => query.length === 0 || fold(text).includes(fold(query));
}
