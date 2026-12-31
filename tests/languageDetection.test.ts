/// <reference types="node" />
import type { HLJSApi } from 'highlight.js';
import allLanguages from 'highlight.js';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { detectLanguage } from '../src/lib/misc/languageDetection.js';

/** The clipboard detects the language from the first 2000 characters */
const MAX_LENGTH = 2000;

// The languages of highlight.js/lib/common, which has no types
const COMMON =
	'xml bash c cpp csharp css markdown diff ruby go graphql ini java javascript json kotlin less lua makefile perl objectivec php php-template plaintext python python-repl r rust scss shell sql swift yaml typescript vbnet wasm';

const SAMPLES: Record<string, string> = {
	word: 'hello',
	prose: 'The meeting moved to Thursday, because the room is in use for the whole week.\nPlease bring your notes, and let me know if you cannot be there.\n',
	log: '2024-03-01 12:00:01 [INFO] server: listening on 0.0.0.0:8080\n2024-03-01 12:00:07 [ERROR] worker-3: timeout after 3000 ms (attempt 2/5)\n',
	json: '{ "name": "example", "tags": ["a", "b"], "count": 3, "enabled": true, "parent": null }\n',
	yaml: 'services:\n  web:\n    image: "nginx:1.25"\n    ports:\n      - 8080:80\n    restart: always # keep it up\n',
	ini: '[server]\nhost = localhost\nport=8080\n; a comment\n[paths]\ndata = /var/lib/example\n',
	diff: 'diff --git a/a.txt b/a.txt\nindex 123..456 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-old line\n+new line\n same line\n',
	shell: '$ cd /tmp && ls -la\ntotal 0\n$ echo "done" | grep -c done\n1\n',
	bash: '#!/bin/bash\nset -eu\nfor file in *.txt; do\n  if [ -f "$file" ]; then echo "${file%.txt}"; fi\ndone\n',
	c: '#include <stdio.h>\nint main(void) {\n\tint i = 0;\n\twhile (i < 10) printf("%d\\n", i++);\n\treturn 0;\n}\n',
	cpp: '#include <vector>\ntemplate <typename T>\nclass Stack {\npublic:\n\tvoid push(const T& v) { items.push_back(v); }\nprivate:\n\tstd::vector<T> items;\n};\n',
	arduino:
		'void setup() {\n  Serial.begin(9600);\n  pinMode(LED_BUILTIN, OUTPUT);\n}\nvoid loop() { digitalWrite(LED_BUILTIN, HIGH); delay(500); }\n',
	csharp: 'using System;\nnamespace Example {\n\tpublic class Program {\n\t\tpublic static void Main(string[] args) => Console.WriteLine($"Hi {args.Length}");\n\t}\n}\n',
	java: 'import java.util.List;\npublic final class Example {\n\t@Override\n\tpublic String toString() { return "x" + List.of(1, 2); }\n}\n',
	kotlin: 'data class User(val name: String, val age: Int)\nfun main() {\n\tval users = listOf(User("a", 1))\n\tusers.filter { it.age > 0 }.forEach { println(it.name) }\n}\n',
	javascript:
		"import fs from 'fs';\nconst read = async (path) => {\n\tconst data = await fs.promises.readFile(path);\n\treturn data?.toString() ?? null;\n};\n",
	typescript:
		'export interface Point { readonly x: number; y?: number }\nexport function add(a: Point, b: Point): Point {\n\treturn { x: a.x + b.x } as Point;\n}\n',
	python: 'import os\n\nclass Example(object):\n    def run(self, path: str) -> None:\n        with open(path) as f:\n            print(f"{len(f.read())} bytes")\n',
	ruby: 'require \'json\'\nmodule Example\n  def self.call(items)\n    items.map { |i| i.to_s }.each do |s|\n      puts "#{s}"\n    end\n  end\nend\n',
	rust: "use std::fmt;\npub fn first<'a>(items: &'a [String]) -> Option<&'a str> {\n\tlet mut iter = items.iter();\n\tmatch iter.next() { Some(s) => Some(s.as_str()), None => None }\n}\n",
	go: 'package main\n\nimport "fmt"\n\nfunc main() {\n\tch := make(chan int)\n\tgo func() { ch <- 1 }()\n\tfmt.Println(<-ch)\n}\n',
	php: '<?php\nnamespace App;\nfunction greet(string $name): string {\n\treturn "Hello {$name}";\n}\necho greet($_GET["name"] ?? "you");\n',
	html: '<!DOCTYPE html>\n<html>\n<head><style>body { color: red; }</style></head>\n<body><script>let a = 1;</script><p class="x">Hi</p></body>\n</html>\n',
	css: '@media (max-width: 600px) {\n\t.card > a:hover { color: #ff0000; margin: 0 auto; display: flex; }\n}\n',
	sql: "SELECT u.id, COUNT(*) AS total FROM users u\nLEFT JOIN orders o ON o.user_id = u.id\nWHERE u.name LIKE 'a%' GROUP BY u.id ORDER BY total DESC;\n",
	markdown: '# Title\n\nSome *text* with a [link](https://example.com).\n\n- one\n- two\n\n```js\nlet a = 1;\n```\n',
	makefile: 'CC := gcc\n.PHONY: all\nall: main.o\n\t$(CC) -o main $^\n%.o: %.c\n\t$(CC) -c $< -o $@\n',
	lua: 'local M = {}\nfunction M.sum(t)\n  local s = 0\n  for _, v in ipairs(t) do s = s + v end\n  return s\nend\nreturn M\n',
	symbols: '-> => :: {} [] <> /* */ // ## $$ %% @@ && || !! ;; "" \'\'\n',
};

/** Deterministic random integers in [0, max) */
function createRandom(seed: number): (max: number) => number {
	let state = seed;
	return (max) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * max);
	};
}

async function assertSameAsHighlightAuto(hljs: HLJSApi, code: string, message: string) {
	const { language, relevance } = hljs.highlightAuto(code);
	const actual = await detectLanguage(hljs, code, () => Promise.resolve(true));
	assert.deepEqual(actual, { language, relevance }, message);
}

function createCommon(): HLJSApi {
	const hljs = allLanguages.newInstance();
	for (const name of COMMON.split(' ')) {
		hljs.registerLanguage(name, allLanguages.getLanguage(name)!.rawDefinition!);
	}
	return hljs;
}

const common = createCommon();

test('short and long samples', async () => {
	const detected = new Set<string | undefined>();
	for (const [name, sample] of Object.entries(SAMPLES)) {
		const long = sample.repeat(Math.ceil(MAX_LENGTH / sample.length)).slice(0, MAX_LENGTH);
		await assertSameAsHighlightAuto(common, sample, `${name}, short`);
		await assertSameAsHighlightAuto(common, long, `${name}, long`);
		await assertSameAsHighlightAuto(allLanguages, sample, `${name}, all languages`);
		detected.add(common.highlightAuto(sample).language);
	}

	assert.ok(detected.size > 15, `the samples are too similar: ${[...detected].join(', ')}`);
});

test('random slices of repository files', async () => {
	const root = join(import.meta.dirname, '..');
	const files = ['src', 'resources', 'scripts', 'tests']
		.flatMap((dir) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true }))
		.filter((file) => file.isFile() && /\.(ts|js|cjs|scss|css|xml|sql|po|sh|json|svg)$/.test(file.name))
		.map((file) => join(file.parentPath, file.name))
		.sort();

	const random = createRandom(1);
	for (let i = 0; i < 150; i++) {
		const file = files[random(files.length)]!;
		const text = readFileSync(file, 'utf8');
		const start = random(text.length);
		const length = 1 + random(MAX_LENGTH);
		await assertSameAsHighlightAuto(common, text.slice(start, start + length), `${file} ${start}+${length}`);
	}
});

test('ties, supersets, illegal syntax and disabled languages', async () => {
	const random = createRandom(2);
	for (let i = 0; i < 300; i++) {
		const hljs = allLanguages.newInstance();
		const count = 2 + random(40);
		for (let j = 0; j < count; j++) {
			const relevance = random(3);
			const language = {
				name: `l${j}`,
				disableAutodetect: random(8) === 0,
				contains: [{ begin: /x/, relevance }],
				...(random(8) === 0 && { illegal: /!/ }),
				...(random(2) === 0 && { supersetOf: `l${random(count)}` }),
			};
			hljs.registerLanguage(`l${j}`, () => language);
		}

		await assertSameAsHighlightAuto(hljs, 'x x !', `round ${i}`);
	}
});

test('waits before each language', async () => {
	const events: string[] = [];
	const hljs: HLJSApi = {
		...common,
		highlight: (code: string, options: unknown) => {
			events.push('highlight');
			return common.highlight(code, options as { language: string });
		},
	};

	await detectLanguage(hljs, SAMPLES['json']!, async () => {
		events.push('wait');
		await setImmediate();
		events.push('continue');
		return true;
	});

	const count = common.listLanguages().filter(common.autoDetection).length;
	assert.ok(count > 30);
	assert.deepEqual(events, Array(count).fill(['wait', 'continue', 'highlight']).flat());
});

test('stopping halfway returns null and runs no more steps', async () => {
	let highlighted = 0;
	let waited = 0;
	const hljs: HLJSApi = {
		...common,
		highlight: (code: string, options: unknown) => {
			highlighted++;
			return common.highlight(code, options as { language: string });
		},
	};

	const result = await detectLanguage(hljs, SAMPLES['json']!, () => Promise.resolve(++waited <= 10));
	assert.equal(result, null);
	assert.equal(highlighted, 10);
	assert.equal(waited, 11);
});

test('languages unregistered halfway are skipped', async () => {
	const code = SAMPLES['json']!;
	const { language: winner } = common.highlightAuto(code);
	assert.equal(winner, 'json');

	// Before and after the step of the winner
	const index = common.listLanguages().filter(common.autoDetection).indexOf(winner);
	for (const step of [index, index + 2]) {
		const hljs = createCommon();
		let waited = 0;
		const result = await detectLanguage(hljs, code, () => {
			if (waited++ === step) hljs.unregisterLanguage(winner);
			return Promise.resolve(true);
		});

		const { language, relevance } = hljs.highlightAuto(code);
		assert.notEqual(language, winner);
		assert.deepEqual(result, { language, relevance });
	}
});
