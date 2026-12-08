import next from '@next/eslint-plugin-next'
import { flatConfigsToPlugins, pluginsToRulesDTS } from 'eslint-typegen/core'
import { writeFileSync } from 'node:fs'
import { defineConfig } from './index.js'

/**
 * eslint-typegen's own `typegen()` is skipped for two of its bugs (2.3.1):
 * - it never awaits its write, so a fresh checkout's `prepare` reads a file that isn't there yet
 * - it emits unicorn/name-replacements' `BooleanObject` twice, so a consumer with `skipLibCheck: false` fails TS2374
 *
 * unicorn/prefer-https (80.0.0) takes RegExp ignores at runtime, but its schema types them `{ [k: string]: unknown }`, which a RegExp fails (TS2322)
 */
const plugins = await flatConfigsToPlugins([
	...defineConfig(),
	{ plugins: { '@next/next': next } }, // this repo has no `next` dependency, so defineConfig() leaves the plugin out; consumers still need its rule types
])
const types = await pluginsToRulesDTS(plugins, {
	includeAugmentation: false, // ESLint 10's RulesRecord rejects the merge: TS2300 duplicate identifier
	includeIgnoreComments: false,
})
const seen = new Set()
writeFileSync(
	`${import.meta.dir}/rules.gen.d.ts`,
	types
		.replaceAll(/^interface \w+ \{\n[\s\S]*?^\}\n/gm, (block) => (seen.size < seen.add(block).size ? block : ''))
		.replace(/(?<=^type UnicornPreferHttps = [\s\S]*?ignore\?: \(string \| )/m, 'RegExp | '),
)
