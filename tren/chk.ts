import { basename, dirname, join } from 'node:path'
import { type Context, defineCommand } from '../lib/cli/index.ts'
import { usesReactCompiler } from './compiler.ts'
import { gitRoot, readManifest, trackedFiles } from './repo.ts'
import { eslint, eslintArgs, fmt, nextTypegen, repoRoot, runSteps, stepsResult } from './run.ts'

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

/** React Compiler runs per app, but a workspace app compiles its sibling packages' source too, so the git root checks every file once, and a member leaves it to the root */
const compilesReact = async (files: readonly string[]) => {
	const root = process.cwd()
	if (gitRoot(root) !== root) return false
	const manifests = files.filter((file) => basename(file) === 'package.json')
	const uses = await Promise.all(
		manifests.map(async (path) => usesReactCompiler({ root, files }, path, await readManifest(join(root, path)))),
	)
	return uses.some(Boolean)
}

export const runChecks = async (args: readonly string[], context: Context) => {
	const typegen = await nextTypegen(context.dataOnly ? 2 : 'inherit')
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
			/** a release trigger comes due only by a bump made here, so it gates like unicorn's; issue and support triggers ask the network, so they stay doctor's */
			[
				'tren doctor release-triggers',
				[process.execPath, join(import.meta.dir, 'index.ts'), 'doctor', 'release-triggers'],
			],
			...((await compilesReact(files))
				? [['tren compiler', [process.execPath, join(import.meta.dir, 'index.ts'), 'compiler']] as const]
				: []),
		],
		context,
		{ keepGoing: true },
	)
}

export default defineCommand({
	summary: 'typecheck, format check, lint and due release TODOs; the gate before a commit',
	...stepsResult,
	input: { args: eslintArgs },
	run: ({ args }, context) => {
		repoRoot()
		return runChecks(args, context)
	},
})
