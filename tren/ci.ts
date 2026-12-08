import { defineCommand } from '../lib/cli/index.ts'
import { runChecks } from './chk.ts'
import { trackedFiles } from './repo.ts'
import { eslintArgs, manifest, repoRoot, runSteps, stepsResult } from './run.ts'

/** `bun test` exits 1 when it finds no tests */
const TEST_FILE = /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/

/** env.ts would demand runtime secrets CI never holds, on GitHub or locally */
const steps = { env: { SKIP_ENV_VALIDATION: '1' } }

export default defineCommand({
	summary: "the repo's chk script, then its build script, then bun test when it has tests",
	...stepsResult,
	input: { args: eslintArgs },
	run: async ({ args }, context) => {
		repoRoot()
		const { scripts } = await manifest()
		const checks = scripts.chk
			? await runSteps([['bun run chk', ['bun', 'run', 'chk', ...args]]], context, steps)
			: await runChecks(args, context)
		if (stepsResult.failed(checks)) return checks
		return [
			...checks,
			...(await runSteps(
				[
					...('build' in scripts ? [['bun run build', ['bun', 'run', 'build']] as const] : []),
					...(!/\bbun test\b/.test(scripts.chk ?? '') &&
					trackedFiles(process.cwd()).some((file) => TEST_FILE.test(file))
						? [['bun test', ['bun', 'test']] as const]
						: []),
				],
				context,
				steps,
			)),
		]
	},
})
