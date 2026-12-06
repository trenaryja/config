import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { defineCommand, Refusal } from '../cli/index.ts'
import { git } from './repo.ts'
import { repoRoot } from './run.ts'

/** what the fleet's .gitignore files ignore that a build regenerates; they also ignore private/, .env and local databases, so the list names outputs rather than taking everything ignored */
const OUTPUTS = ['.next', '.turbo', 'coverage', 'dist', 'target', 'next-env.d.ts', '*.tsbuildinfo', '*.bun-build']

/**
 * ignored entries under `cwd` whose name matches OUTPUTS or `names`
 * - git lists an ignored directory as one entry, so nothing inside `private/` is matched on its own
 * - `git clean -X` with `**` pathspecs deleted a whole ignored `private/` and `node_modules/` (git 2.54): never use it here
 */
export const cleanable = (cwd: string, names: readonly string[]) => {
	const globs = [...OUTPUTS, ...names].map((name) => new Bun.Glob(name))
	return git(cwd, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')
		.split('\0')
		.filter((entry) => globs.some((glob) => glob.match(basename(entry))))
}

export const removeIgnored = async (cwd: string, names: readonly string[]) => {
	const entries = cleanable(cwd, names)
	await Promise.all(entries.map((entry) => rm(join(cwd, entry), { recursive: true, force: true })))
	return entries
}

export default defineCommand({
	summary: 'delete git-ignored build output (.next, dist, …), never ignored data like private/ or .env',
	returns: 'the removed paths as an array',
	input: {
		names: z.array(z.string()).default([]).meta({ positional: true, placeholder: 'name' }),
		dryRun: z.boolean().optional().describe('list what would go without deleting it'),
	},
	description: `Deletes git-ignored build output under the current directory: ${OUTPUTS.join(', ')}.
Each <name> (a file or directory name, globs allowed: node_modules, '*.log') adds to that list.
Never touches a tracked file, an untracked file git doesn't ignore, or anything inside an ignored directory the list doesn't name (private/, .env, a local database).`,
	run: async ({ names, dryRun }) => {
		repoRoot()
		const path = names.find((name) => name.includes('/'))
		if (path)
			throw new Refusal('invalid_input', `${path} is a path`, 'give its name and run from the directory above it')
		const cwd = process.cwd()
		return dryRun ? cleanable(cwd, names) : removeIgnored(cwd, names)
	},
	text: (entries, { dryRun }) =>
		entries.map((entry) => `${dryRun ? 'would remove' : 'removed'} ${entry}`).join('\n') || 'nothing to remove',
})
