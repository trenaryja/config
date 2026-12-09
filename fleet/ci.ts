import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { defineCommand, Refusal } from '../lib/cli/index.ts'
import { messageOf } from '../lib/index.ts'
import { readManifest, withoutCompileCache } from '../tren/repo.ts'
import { eachRepo, findConsumers, GIT, manifests } from './discover.ts'

/** measured 2026-10-30, 24 consumers on 10 cores/16 GB: 2 at once 6:50, 4 at once 6:56 with load 40 and free memory near zero; each ci already fans out (turbo, tsc, next) */
const JOBS = 2

const shell = async (cwd: string, cmd: readonly string[]) => {
	const proc = Bun.spawn(['sh', '-c', 'exec "$@" 2>&1', 'sh', ...cmd], {
		cwd,
		stdout: 'pipe',
		stdin: 'ignore',
		/** as ci.yml sets it: env.ts would demand runtime secrets a CI run never holds */
		env: withoutCompileCache({ ...process.env, SKIP_ENV_VALIDATION: '1' }),
	})
	const output = Bun.stripANSI(await proc.stdout.text())
	return { code: await proc.exited, output }
}

/** every step must pass; the first failure's output is what the row shows */
const steps = async (...commands: readonly (readonly [cwd: string, cmd: readonly string[]])[]) => {
	for (const [cwd, cmd] of commands) {
		const result = await shell(cwd, cmd)
		if (result.code) return result
	}
}

/** scratch dirs carry their run's pid: a run killed before its `finally` (the dashboard restarting mid-gate) left three checkouts, 3.7 GB, that only a dead pid marks as orphaned */
const scratchDir = (kind: '' | 'pack-') => mkdtemp(join(tmpdir(), `fleet-ci-${kind}${process.pid}-`))

const alive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		/** EPERM too: a pid another user owns is never one of our runs */
		return false
	}
}

/** a later `git worktree prune` in the consumer drops an orphan's registration once its directory is gone */
const sweepOrphans = async () =>
	Promise.all(
		(await readdir(tmpdir())).flatMap((name) => {
			const pid = Number(/^fleet-ci-(?:pack-)?(\d+)-/.exec(name)?.[1])
			return pid && !alive(pid) ? [rm(join(tmpdir(), name), { recursive: true, force: true })] : []
		}),
	)

const tail = (output: string) => output.trim().split('\n').slice(-6).join('\n')

/** the lines a failing step reports; timings and digests vary run to run, so a whole-output compare would never match */
const failureLines = (output: string) =>
	new Set(
		output
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => /\berror\b|✖|\bFailed\b|\[warn\]/i.test(line))
			/** a tally ("19 files", "265 problems") shrinks when a fix lands, so only a finding with a location keeps its numbers */
			.map((line) => (/^\d+:\d+\s|\(\d+,\d+\)/.test(line) ? line : line.replaceAll(/\b\d+\b/g, 'N'))),
	)

/** wherever the consumer declares this package: a workspace root and its members each get their own `bun add` */
const declaring = async (worktree: string, repository: string, pkg: string) =>
	(
		await Promise.all(
			manifests(repository).map(async (path) => {
				const manifest = await readManifest(join(worktree, path))
				const field = [manifest.devDependencies, manifest.dependencies].findIndex((deps) => Object.hasOwn(deps, pkg))
				return { directory: join(worktree, path, '..'), dev: field === 0, declared: field !== -1 }
			}),
		)
	).filter((found) => found.declared)

const ciCommand = async (worktree: string) =>
	'ci' in (await readManifest(join(worktree, 'package.json'))).scripts
		? ['bun', 'run', 'ci']
		: ['bun', 'run', 'tren', 'ci']

export const MARK = { ok: '✓', hold: 'hold', fail: '✗', error: 'error' }

/** red with the working copy is a pre-existing hold only when the installed version fails with every same failure line: an older red elsewhere must not mask a new one */
const check = async (repository: string, tarball: string, pkg: string, branch?: string) => {
	const root = `${GIT}/${repository}`
	/** a branch with nothing HEAD lacks would test older code than HEAD, so only one carrying its own commits stands in */
	const counted =
		branch && (await shell(root, ['git', 'rev-list', '--left-right', '--count', `HEAD...refs/heads/${branch}`]))
	const [behind = 0, ahead = 0] = counted && !counted.code ? counted.output.trim().split(/\s+/).map(Number) : []
	const ref = branch && ahead > 0 ? branch : 'HEAD'
	/** a red's whole output outlives the run in `log`: a tail too short to name a cause once left a red unexplained */
	const row = (status: keyof typeof MARK, output = '', log?: string) => ({
		repo: repository,
		ref,
		behind: ref === 'HEAD' ? 0 : behind,
		status,
		tail: output,
		log,
	})
	const keep = async (output: string) => {
		const path = join(tmpdir(), 'fleet-ci-logs', `${repository}.log`)
		await Bun.write(path, output)
		return path
	}
	const worktree = await scratchDir('')
	try {
		const added = await shell(root, ['git', 'worktree', 'add', '--detach', worktree, ref])
		if (added.code) return row('error', tail(added.output))
		const targets = await declaring(worktree, repository, pkg)
		if (targets.length === 0) return row('error', `no package.json declares ${pkg} as a dependency`)
		const ci = await ciCommand(worktree)
		const red = await steps(
			...targets.map(
				({ directory, dev }) => [directory, ['bun', 'add', ...(dev ? ['-d'] : []), `${pkg}@file:${tarball}`]] as const,
			),
			[worktree, ci],
		)
		if (!red) return row('ok')
		/** the packed copy carries the published version's number, so `bun install` would keep it as already installed and the baseline would test the candidate twice */
		await Promise.all(
			[worktree, ...targets.map(({ directory }) => directory)].map((directory) =>
				rm(join(directory, 'node_modules', pkg), { recursive: true, force: true }),
			),
		)
		const baseline = await steps(
			[worktree, ['git', 'checkout', '--', '.']],
			[worktree, ['bun', 'install']],
			[worktree, ci],
		)
		if (!baseline) return row('fail', tail(red.output), await keep(red.output))
		const newFailures = [...failureLines(red.output).difference(failureLines(baseline.output))]
		const log = await keep(`${red.output}\n--- with the installed version ---\n${baseline.output}`)
		return newFailures.length > 0
			? row('fail', newFailures.slice(-6).join('\n'), log)
			: row('hold', tail(red.output), log)
	} catch (error) {
		return row('error', messageOf(error))
	} finally {
		await shell(root, ['git', 'worktree', 'remove', '--force', worktree])
		await shell(root, ['git', 'worktree', 'prune'])
	}
}

const GATE_INPUT = {
	repos: z.array(z.string()).default([]).meta({ positional: true, placeholder: 'repo' }),
	jobs: z.number().int().min(1).default(JOBS).meta({ placeholder: 'n' }).describe('repos at once'),
	package: z
		.string()
		.optional()
		.meta({ placeholder: 'dir' })
		.describe('directory of the package to pack (default config)'),
	ref: z
		.string()
		.optional()
		.meta({ placeholder: 'branch' })
		.describe(
			"a local branch to test in place of HEAD wherever it carries commits HEAD lacks: a consumer's fixes for the release, committed without the version bump; a row says how far behind HEAD it is",
		),
}

export type GateRow = Awaited<ReturnType<typeof check>>

/** where a row's code came from, empty for HEAD: a branch behind HEAD is tested without HEAD's newer commits */
export const refLabel = ({ ref, behind }: GateRow) =>
	ref === 'HEAD' ? '' : ` @ ${ref}${behind ? ` (${behind} behind HEAD)` : ''}`

/** the gate itself, for the CLI and the dashboard alike; `onRow` hears each repo as it finishes */
export const gate = async (
	{ repos = [], jobs = JOBS, package: directory, ref }: Partial<z.output<z.ZodObject<typeof GATE_INPUT>>>,
	onRow: (row: GateRow, done: number, total: number) => void = () => undefined,
) => {
	const root = resolve(directory ?? join(import.meta.dir, '..'))
	const pkg = (await readManifest(join(root, 'package.json')).catch(R.doNothing()))?.name
	if (!pkg)
		throw new Refusal(
			'invalid_input',
			`--package ${directory}: no package.json with a name there`,
			"pass the package's directory",
		)
	const consumers = await findConsumers(pkg, basename(root))
	const unknown = repos.filter((name) => !consumers.includes(name))
	if (unknown.length > 0)
		throw new Refusal(
			'invalid_input',
			`not a consumer of ${pkg}: ${unknown.join(', ')}`,
			`valid: ${consumers.join(', ')}`,
		)
	const targets = repos.length > 0 ? repos : consumers
	await sweepOrphans()
	const scratch = await scratchDir('pack-')
	try {
		const tarball = join(scratch, 'package.tgz')
		const packed = await shell(root, ['bun', 'pm', 'pack', '--quiet', '--filename', tarball])
		if (packed.code) throw new Error(`bun pm pack failed:\n${tail(packed.output)}`)
		let done = 0
		return await eachRepo(
			targets,
			async (repository) => {
				const row = await check(repository, tarball, pkg, ref)
				onRow(row, ++done, targets.length)
				return row
			},
			jobs,
		)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}

/** the pre-release gate: every consumer's ci against the package as it would publish, vs the version it has installed */
export const ci = defineCommand({
	summary: "pre-release gate: every consumer's ci against the packed working copy, regressions vs pre-existing reds",
	returns: '[{ repo, ref, behind, status, tail, log? }], one per repo; log is the whole output of a red',
	input: GATE_INPUT,
	description: `Packs the package's working copy once, then per consumer: a detached worktree of HEAD, or of --ref where that branch carries commits HEAD lacks (the checkout itself is never touched), the tarball installed wherever it is declared, then its ci script (or tren ci).\nRed with the tarball: a regression, unless the installed version fails with every same failure line too, which is a pre-existing hold.\nA repo that cannot be tested is an error row and fails the run.`,
	run: (input) =>
		gate(input, (row) =>
			console.error(
				`${MARK[row.status].padEnd(5)} ${row.repo}${refLabel(row)}${row.log ? `  ${row.log}` : ''}${row.tail ? `\n${row.tail.replaceAll(/^/gm, ' '.repeat(8))}` : ''}`,
			),
		),
	text: (rows) => {
		const counts = R.countBy(rows, (row) => row.status)
		return `${rows.length} repos: ${R.keys(MARK)
			.map((status) => `${counts[status] ?? 0} ${status}`)
			.join(', ')}`
	},
	failed: (rows) => rows.some((row) => row.status === 'fail' || row.status === 'error'),
})
