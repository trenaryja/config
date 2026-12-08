import { basename, dirname } from 'node:path'
import { type Context, defineCommand } from '../lib/cli/index.ts'
import { depsOf, trackedFiles } from './repo.ts'
import { eslint, eslintArgs, fmt, manifest, repoRoot, run, runSteps, stepsResult } from './run.ts'

/** `bun check` fails on "Nothing to check" without one */
const TS_FILE = /\.[cm]?tsx?$/

/** `bun check` reads only the root tsconfig; a nested one (a browser page beside Bun code) is its own project, unless a nested package.json owns it */
const nestedProjects = (files: readonly string[]) => {
	const packages = files.filter((file) => file.includes('/') && basename(file) === 'package.json').map(dirname)
	return files
		.filter((file) => file.includes('/') && basename(file) === 'tsconfig.json')
		.map(dirname)
		.filter((dir) => packages.every((pkg) => dir !== pkg && !dir.startsWith(`${pkg}/`)))
}

export const runChecks = async (args: readonly string[], context: Context) => {
	const next = 'next' in depsOf(await manifest())
	// typegen loads next.config, whose env.ts import would demand runtime secrets a static check never needs
	const typegen = next
		? await run(['bun', 'next', 'typegen'], {
				stdout: context.dataOnly ? 2 : 'inherit',
				env: { SKIP_ENV_VALIDATION: '1' },
			})
		: 0
	if (typegen) return [{ step: 'next typegen', code: typegen }]
	const files = trackedFiles(process.cwd())
	/** every check runs, so one red step doesn't hide the others */
	return runSteps(
		[
			...(files.some((file) => TS_FILE.test(file)) ? [['bun check', ['bun', 'check', '--no-script']] as const] : []),
			...nestedProjects(files).map(
				(dir) => [`bun check -p ${dir}`, ['bun', 'check', '--no-script', '-p', dir]] as const,
			),
			['format', await fmt('--check')],
			['eslint', await eslint(args, '--max-warnings=0')],
		],
		context,
		{ keepGoing: true },
	)
}

export default defineCommand({
	summary: 'typecheck, format check and lint; the gate before a commit',
	...stepsResult,
	input: { args: eslintArgs },
	run: ({ args }, context) => {
		repoRoot()
		return runChecks(args, context)
	},
})
