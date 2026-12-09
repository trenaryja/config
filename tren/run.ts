import { rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { GENERATED_GLOBS } from '../eslint/generated-globs.js'
import { ignoreFiles, unownedPaths } from '../eslint/ignore-files.js'
import { type Context, Refusal } from '../lib/cli/index.ts'
import { depsOf, findUp, gitRoot, memberDir, readManifest, spawn, trackedFiles } from './repo.ts'

/** from tren's own install, not the repo root, so any linker works */
const own = (specifier: string) => {
	try {
		return Bun.resolveSync(specifier, import.meta.dir)
	} catch {
		throw new Error(`${specifier} is missing from tren's own install (${import.meta.dir}): run bun install`)
	}
}

export const manifest = () => readManifest('package.json')

/** eslint's bin turns on node's compile cache, which keys entries by path and never evicts: every worktree added ~73 MB, with no measurable speedup on a 15 s lint; setting `NODE_COMPILE_CACHE` opts back in */
const compileCache = process.env.NODE_COMPILE_CACHE ? {} : { NODE_DISABLE_COMPILE_CACHE: '1' }

/** exit code of a command with stdio streamed through; `stdout: 2` sends its stdout to stderr, keeping ours for data; `env` reaches this child only */
export const run = (
	cmd: readonly string[],
	{ cwd, stdout = 'inherit', env = {} }: { cwd?: string; stdout?: 'inherit' | 2; env?: Record<string, string> } = {},
) => spawn(cmd, { cwd, env: { ...compileCache, ...process.env, ...env }, stdio: ['inherit', stdout, 'inherit'] }).exited

/** a Next app's route types, which type-aware lint reads: fix and chk both generate them first, so neither lints, nor caches a verdict, against types the other sees differently; typegen loads next.config, whose env.ts import would demand runtime secrets a static check never needs */
export const nextTypegen = async (stdout: 'inherit' | 2) =>
	(await Bun.file('package.json').exists()) && 'next' in depsOf(await manifest())
		? run(['bun', 'next', 'typegen'], { stdout, env: { SKIP_ENV_VALIDATION: '1' } })
		: 0

/** a workspace root leaves its members to their own chk, which turbo filters and caches per package */
const memberDirs = async () => R.unique(((await readManifest('package.json')).workspaces ?? []).map(memberDir))

/** per-file, so one edit re-lints one file; a lint error that a type change plants in an untouched file surfaces in CI, which never caches */
const eslintCache = async () => {
	const root = gitRoot(process.cwd())
	/** eslint's own key covers its config, not plugin versions, tsconfig or the manifests import-x checks dependencies against, so those name the cache */
	const keyFiles = trackedFiles(root, ':(glob)**/bun.lock', ':(glob)**/package.json', ':(glob)**/tsconfig*.json')
	const hasher = new Bun.CryptoHasher('sha1')
	for (const [path, bytes] of await Promise.all(
		keyFiles.map(async (file) => [file, await Bun.file(join(root, file)).bytes()] as const),
	))
		hasher.update(`${path}\0`).update(bytes)
	const dir = join(dirname(findUp(process.cwd(), 'package.json') ?? 'package.json'), 'node_modules/.cache/eslint')
	const location = join(dir, hasher.digest('hex'))
	if (!(await Bun.file(location).exists())) await rm(dir, { recursive: true, force: true })
	return ['--cache', '--cache-strategy', 'content', '--cache-location', location]
}

export const eslint = async (args: readonly string[], ...flags: readonly string[]) => {
	const ignores = (await memberDirs()).flatMap((dir) => ['--ignore-pattern', dir])
	/** CI never reuses a cache */
	const cache = process.env.CI ? [] : await eslintCache()
	return [
		process.execPath,
		/** eslint's exports map hides bin/ from resolve, so its bin is run by path */
		join(dirname(own('eslint/package.json')), 'bin/eslint.js'),
		...cache,
		...flags,
		...ignores,
		...(args.some((arg) => !arg.startsWith('-')) ? [] : ['.']),
		...args,
	]
}

export const fmt = async (...flags: readonly string[]) => {
	const { root, paths } = unownedPaths(process.cwd())
	const unowned = paths
		.map((path) => relative(process.cwd(), join(root, path)))
		.filter((path) => !path.startsWith('..'))
	const skipped = [...(await memberDirs()), ...[...GENERATED_GLOBS, ...unowned].map((glob) => glob.replace(/\/$/, ''))]
	/** bun fmt drops a negation that ends in `/` */
	return [
		'bun',
		'fmt',
		'--no-script',
		/** bun fmt reads ignore files from its cwd only: in a workspace member it checked the files the repo root gitignores, and fix rewrote them (skills' private/config.json) */
		...ignoreFiles(process.cwd(), ['.gitignore', '.prettierignore']).map(({ path }) => `--ignore-path=${path}`),
		...flags,
		'.',
		...skipped.map((path) => `!${path}`),
	]
}

/** One child process's exit, labeled for a reader */
export type Step = { step: string; code: number }

/** Each command in turn, its output streamed, until one fails, or through all of them with `keepGoing`; `env` reaches every command */
export const runSteps = async (
	commands: readonly (readonly [step: string, cmd: readonly string[]])[],
	{ dataOnly }: Context,
	{ keepGoing = false, env = {} }: { keepGoing?: boolean; env?: Record<string, string> } = {},
) => {
	const steps: Step[] = []
	for (const [step, cmd] of commands) {
		const code = await run(cmd, { stdout: dataOnly ? 2 : 'inherit', env })
		steps.push({ step, code })
		if (code && !keepGoing) break
	}
	return steps
}

/** A command whose data is its steps: the children already printed, so the text names only the failures */
export const stepsResult = {
	returns: '[{ step, code }]',
	text: (steps: readonly Step[]) =>
		steps
			.filter((x) => x.code)
			.map(({ step, code }) => `${step} exited ${code}`)
			.join('\n'),
	failed: (steps: readonly Step[]) => steps.some((x) => x.code),
}

/** the git root of the working directory; outside a repository the verb refuses */
export const repoRoot = () => {
	const root = gitRoot(process.cwd())
	if (root) return root
	throw new Refusal('precondition_failed', 'not inside a git repository', 'run it from inside one')
}

export const eslintArgs = z
	.array(z.string())
	.default([])
	.meta({ positional: true, placeholder: 'eslint-arg' })
	.describe('paths, and after -- flags, for eslint')
