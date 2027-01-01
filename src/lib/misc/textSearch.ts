/**
 * Creates a function that checks whether a text contains a query, ignoring case and accents like the collator does.
 *
 * Replaces each character by a simpler one that the collator calls equal, so that a plain search is enough. This
 * follows the language, for example `ö` is equal to `o` in English, but not in Swedish.
 *
 * shortcut: compares one character at a time, so `œ` does not find `oe`, and small kana do not find large kana, upgrade
 * when somebody misses them
 * @param locale The language, the one of the system by default
 */
export function createTextSearch(locale?: string): (text: string, query: string) => boolean {
	const collator = new Intl.Collator(locale, { sensitivity: 'base' });
	const asciiCharacters = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i).toLowerCase());
	// The Nordic languages have equal letters without an ASCII character, for example `ä` and `æ`
	const simpleCharacters = [...asciiCharacters, 'æ', 'ø'];
	const foldedCharacters = new Map<string, string>();
	let unchanged = '';

	function foldCharacter(character: string): string {
		let folded = foldedCharacters.get(character);
		if (folded === undefined) {
			// The upper case first, since `σ` and `ς` only have that in common
			const base = character.normalize('NFKD').toUpperCase().toLowerCase().charAt(0);
			const hiragana = String.fromCharCode(base.charCodeAt(0) - 0x60);
			// The collator ignores some characters, for example zero-width spaces
			const candidates = ['', ...simpleCharacters, hiragana, base];
			folded = candidates.find((candidate) => collator.compare(candidate, character) === 0) ?? character;
			foldedCharacters.set(character, folded);
			if (folded === character && character > '~') unchanged += character;
		}
		return folded;
	}

	// Some languages have equal letters in ASCII, for example `i` and `y` in Lithuanian
	const equalLetters = simpleCharacters.filter((c) => foldCharacter(c) !== c).join('');

	function fold(text: string): string {
		// Skip the characters that stay the same, since calling a function for each of them is slow
		const foldable = new RegExp(
			`[^ -~\\t\\n\\r\u3400-\u9fff\uac00-\ud7a3${unchanged}]${equalLetters && `|[${equalLetters}]`}`,
			'gu',
		);
		return text.normalize('NFC').toLocaleLowerCase(locale).replace(foldable, foldCharacter);
	}

	return (text, query) => fold(text).includes(fold(query));
}
