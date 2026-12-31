import type { HLJSApi } from 'highlight.js';

export interface DetectedLanguage {
	/** The detected language, or undefined for plain text */
	language: string | undefined;
	relevance: number;
}

/**
 * Makes the same decision as `hljs.highlightAuto(code)`, but waits before each language
 * @param hljs The highlight.js API
 * @param code The code to detect the language of
 * @param waitForNextStep Called before each language, resolves to false to stop the detection
 * @returns The best match or null if the detection was stopped
 */
export async function detectLanguage(
	hljs: HLJSApi,
	code: string,
	waitForNextStep: () => Promise<boolean>,
): Promise<DetectedLanguage | null> {
	const results: DetectedLanguage[] = [{ language: undefined, relevance: 0 }];

	for (const language of hljs.listLanguages().filter(hljs.autoDetection)) {
		// eslint-disable-next-line no-await-in-loop
		if (!(await waitForNextStep())) return null;

		// Languages can be unregistered while waiting
		if (!hljs.getLanguage(language)) continue;

		// Unlike highlightAuto, highlight ignores illegal syntax by default
		const { relevance } = hljs.highlight(code, { language, ignoreIllegals: false });
		results.push({ language, relevance });
	}

	// Not a strict order because of supersetOf, so this must be the same sort on the same input as in highlightAuto
	const [best] = results
		.filter(({ language }) => !language || hljs.getLanguage(language))
		.sort((a, b) => {
			if (a.relevance !== b.relevance) return b.relevance - a.relevance;

			if (a.language && b.language) {
				if (hljs.getLanguage(a.language)?.supersetOf === b.language) return 1;
				if (hljs.getLanguage(b.language)?.supersetOf === a.language) return -1;
			}

			return 0;
		});

	return best!;
}
