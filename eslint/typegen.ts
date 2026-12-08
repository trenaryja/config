import next from '@next/eslint-plugin-next'
import { flatConfigsToPlugins, pluginsToRulesDTS } from 'eslint-typegen/core'
import { writeFileSync } from 'node:fs'
import { defineConfig } from './index.js'

/**
 * eslint-typegen's own `typegen()` is skipped (2.3.2): it never awaits its write, so a fresh checkout's `prepare` reads a file that isn't there yet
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
writeFileSync(
	`${import.meta.dir}/rules.gen.d.ts`,
	types.replace(/(?<=^type UnicornPreferHttps = [\s\S]*?ignore\?: \(string \| )/m, 'RegExp | '),
)
