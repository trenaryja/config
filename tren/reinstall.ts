import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { defineCommand, Refusal } from '../lib/cli/index.ts'
import { removeIgnored } from './clean.ts'
import { repoRoot, run, stepsResult } from './run.ts'

/** a hoisted workspace still installs a member's conflicting versions inside it, so every node_modules goes, with the build output; the lockfile waits aside so a failed install leaves it in place */
export default defineCommand({
	summary: 'tren clean plus every node_modules and the lockfile, then install',
	...stepsResult,
	input: {
		args: z
			.array(z.string())
			.default([])
			.meta({ positional: true, placeholder: 'bun-install-flag' })
			.describe('after --, flags for bun install'),
	},
	run: async ({ args }, { dataOnly }) => {
		const root = repoRoot()
		const names = args.filter((arg) => !arg.startsWith('-'))
		if (names.length > 0)
			throw new Refusal(
				'invalid_input',
				`takes no package names, got ${names.join(' ')}`,
				'bun install would add them: use bun add, or tren update to move one',
			)
		const lockfile = join(root, 'bun.lock')
		const aside = existsSync(lockfile)
		if (aside) renameSync(lockfile, `${lockfile}.tren-old`)
		await removeIgnored(root, ['node_modules'])
		let code = 1
		try {
			code = await run(['bun', 'install', ...args], { cwd: root, stdout: dataOnly ? 2 : 'inherit' })
		} finally {
			if (aside && code) renameSync(`${lockfile}.tren-old`, lockfile)
			else rmSync(`${lockfile}.tren-old`, { force: true })
		}
		return [{ step: 'bun install', code }]
	},
})
