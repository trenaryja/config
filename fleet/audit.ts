import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as R from 'remeda'
import { diagnose, DOCTOR_KINDS, type Finding, kindOf, location, REMOTE } from '../tren/doctor.ts'
import { ESLINT_FILES, presetOf } from '../tren/presets.ts'
import { messageOf, readManifest, readText } from '../tren/repo.ts'
import { npmRegistry, type Registry } from '../tren/versions.ts'
import { eachRepo, findConsumers, findPackageRepos, GIT, manifests } from './discover.ts'
import { lintCells, scannedAt } from './lint.ts'
import { block, detailsOf, formatTable, type Table, type View } from './table.ts'

/** `undefined` = file absent and not expected there; `notes` = holds: they pass, and each is a goal to remove */
export type Cell =
	| {
			path: string
			residue: Finding[]
			notes: Finding[]
			raw: string
			/** the consumer whose lint scan would refresh this cell */
			rescan?: string
	  }
	| undefined

type Probe = { path: string; raw: string; expected: boolean }

/** one directory's files, read once, for every column to compute from */
type Context = {
	directory: string
	lint: Cell
	manifest: string
	tsconfig: string
	eslint: { name: string; raw: string } | undefined
	/** a file that exists or is tracked yet reads as nothing is an error, never an absent cell */
	unreadable: (name: string, raw: string, tracked?: boolean) => Finding[]
	/** a cell exists whenever its file is expected or any finding maps to it, so none is dropped */
	cell: (kind: (typeof DOCTOR_KINDS)[number], probe: Probe, extra?: readonly Finding[]) => Cell
}

const COMPUTE = {
	tsconfig: (x) =>
		x.cell(
			'tsconfig',
			{ path: 'tsconfig.json', raw: x.tsconfig, expected: Boolean(x.tsconfig) },
			x.unreadable('tsconfig.json', x.tsconfig),
		),
	eslint: (x) =>
		x.cell('eslint', {
			path: x.eslint?.name ?? 'eslint.config.mjs',
			raw: x.eslint?.raw ?? '',
			expected: Boolean(x.eslint?.raw) || x.directory === '.',
		}),
	package: (x) =>
		x.cell(
			'package',
			{ path: 'package.json', raw: x.manifest, expected: true },
			x.unreadable('package.json', x.manifest, true),
		),
	deps: (x) => x.cell('deps', { path: 'package.json', raw: x.manifest, expected: true }),
	lint: (x) => (x.directory === '.' ? x.lint : undefined),
} satisfies Record<string, (context: Context) => Cell>

export type Kind = keyof typeof COMPUTE

export const KINDS = R.keys(COMPUTE)

export type Row = {
	repo: string
	dir: string
	role: 'single' | 'workspace' | 'member'
	preset: string
	cells: Partial<Record<Kind, Cell>>
	/** releases inside minimumReleaseAge: no cell shows them, since they ask nothing and clear by themselves */
	waiting: Finding[]
	/** holds a checked trigger ends: no cell shows them, since they ask nothing until it fires and fails them */
	scheduled: Finding[]
}

const describeFinding = (finding: Finding) => `${location(finding)}: ${finding.message}`

const REMOTE_CHECKS = new Set(REMOTE)

let remoteStamp: number | undefined
const remoteRuns = new Map<string, Promise<Finding[]>>()

/** Vercel answers per project and every call goes through the CLI's login, so it runs once per lint scan, not per page load; a failure is a finding in the package column, never a crash or silence */
const remoteFindings = (repository: string) => {
	const run =
		remoteRuns.get(repository) ??
		diagnose(join(GIT, repository), { checks: REMOTE_CHECKS }).catch((error: unknown): Finding[] => [
			{
				check: 'vercel-env',
				path: '.vercel',
				message: `vercel failed, kept until the next lint scan: ${messageOf(error)}`,
			},
		])
	remoteRuns.set(repository, run)
	return run
}

const repoRows = async (repository: string, lint: Cell, registry: Registry) => {
	const root = join(GIT, repository)
	const [local, remote] = await Promise.all([diagnose(root, { registry }), remoteFindings(repository)])
	const [waiting, rest] = R.partition([...local, ...remote], (finding) => finding.waiting === true)
	const [scheduled, findings] = R.partition(rest, (finding) => finding.scheduled === true)
	const directories = manifests(repository).map(dirname).toSorted()
	const ownerOf = (path: string) =>
		directories.findLast((directory) => directory !== '.' && path.startsWith(`${directory}/`)) ?? '.'
	return Promise.all(
		directories.map(async (directory): Promise<Row> => {
			const at = (name: string) => join(root, directory, name)
			const manifest = await readText(at('package.json'))
			const tsconfig = await readText(at('tsconfig.json'))
			const eslint = (
				await Promise.all(ESLINT_FILES.map(async (name) => ({ name, raw: await readText(at(name)) })))
			).find((x) => x.raw)
			const owned = findings.filter((finding) => ownerOf(finding.path) === directory)
			const context: Context = {
				directory,
				lint,
				manifest,
				tsconfig,
				eslint,
				unreadable: (name, raw, tracked = false) => {
					const exists = Boolean(lstatSync(at(name), { throwIfNoEntry: false }))
					if (raw || (!exists && !tracked)) return []
					return [
						{
							check: 'audit',
							path: name,
							message: `${name} is ${exists ? 'unreadable or empty' : 'tracked but missing'}`,
						},
					]
				},
				cell: (kind, { path, raw, expected }, extra = []) => {
					const [notes, residue] = R.partition(
						owned.filter((finding) => kindOf(finding.check) === kind),
						(finding) => finding.hold === true,
					)
					return expected || notes.length || residue.length || extra.length
						? { path, residue: [...extra, ...residue], notes, raw }
						: undefined
				},
			}
			return {
				repo: repository,
				dir: directory,
				role:
					directory === '.' ? ((await readManifest(at('package.json'))).workspaces ? 'workspace' : 'single') : 'member',
				preset: tsconfig ? presetOf(tsconfig) : 'none',
				cells: R.fromKeys(KINDS, (kind) => COMPUTE[kind](context)),
				waiting: waiting.filter((finding) => ownerOf(finding.path) === directory),
				scheduled: scheduled.filter((finding) => ownerOf(finding.path) === directory),
			}
		}),
	)
}

/** every column carries the failure, so no one of them can read as clean */
const errorRow = (repo: string, message: string): Row => {
	const cell: Cell = { path: 'package.json', residue: [{ check: 'audit', path: '.', message }], notes: [], raw: '' }
	return {
		repo,
		dir: '.',
		role: 'single',
		preset: 'none',
		cells: R.fromKeys(KINDS, () => cell),
		waiting: [],
		scheduled: [],
	}
}

/** `registry`: pass one to reuse npm answers across audits, as the dashboard does between loads */
export const audit = async (registry = npmRegistry()) => {
	const [repos, consumers] = await Promise.all([findPackageRepos(), findConsumers()])
	const stamp = scannedAt()
	if (stamp?.getTime() !== remoteStamp) {
		remoteRuns.clear()
		remoteStamp = stamp?.getTime()
	}
	const lintFor = await lintCells(consumers)
	const rows = await eachRepo(repos, (repository) =>
		repoRows(repository, lintFor(repository), registry).catch((error: unknown) => [
			errorRow(repository, messageOf(error)),
		]),
	)
	return rows.flat()
}

export const isClean = (cell: Cell) => !cell?.residue.length

const label = (row: Row) => (row.dir === '.' ? row.repo : `${row.repo}/${row.dir}`)

/** every hold in the fleet, for the dashboard's holds count */
export const holdsDetail = (rows: readonly Row[]) => {
	const lines = rows.flatMap((row) =>
		KINDS.flatMap((kind) => row.cells[kind]?.notes ?? []).map((finding) => ({
			text: `${row.repo}/${describeFinding(finding)}`,
			tone: 'bg-info/10',
		})),
	)
	return { title: `${lines.length} holds, each a goal to remove`, lines }
}

/** the rules a hold switches off: an eslint directive's list, a fleet lint `silenced:` hit, or a `@ts-` directive */
const heldRules = ({ message }: Finding) => {
	const ts = /@ts-(?:expect-error|ignore|nocheck)/.exec(message)?.[0]
	if (ts) return [ts]
	const list = /(?:eslint-disable(?:-next-line|-line)?|^silenced:) (?<list>[^\s*,]+(?:, ?[^\s*,]+)*)/.exec(message)
		?.groups?.list
	return list?.split(',').map((rule) => rule.trim()) ?? []
}

/** a rule held in two or more repos is config's to settle: a preset change, a narrower rule, or a fix the repos share */
export const candidatesDetail = (rows: readonly Row[]) => {
	const repos = Map.groupBy(
		R.uniqueBy(
			rows.flatMap((row) =>
				KINDS.flatMap((kind) => row.cells[kind]?.notes ?? []).flatMap((finding) =>
					heldRules(finding).map((rule) => ({ rule, repo: row.repo })),
				),
			),
			({ rule, repo }) => `${rule} ${repo}`,
		),
		({ rule }) => rule,
	)
	const lines = R.sortBy(
		[...repos].filter(([, held]) => held.length > 1),
		[([, held]) => held.length, 'desc'],
	).map(([rule, held]) => ({ text: `${rule}: ${held.map(({ repo }) => repo).join(', ')}`, tone: 'bg-warning/10' }))
	return { title: `${lines.length} rules held in two or more repos, each a config candidate`, lines }
}

/** every update the fleet takes once it ages past minimumReleaseAge */
export const waitingDetail = (rows: readonly Row[]) => {
	const lines = rows.flatMap((row) =>
		row.waiting.map((finding) => ({ text: `${row.repo}/${describeFinding(finding)}`, tone: 'bg-base-300/40' })),
	)
	return { title: `${lines.length} updates waiting out minimumReleaseAge, taken by tren update once they age`, lines }
}

/** every hold a checked trigger ends, for the dashboard's scheduled count */
export const scheduledDetail = (rows: readonly Row[]) => {
	const lines = rows.flatMap((row) =>
		row.scheduled.map((finding) => ({ text: `${row.repo}/${describeFinding(finding)}`, tone: 'bg-base-300/40' })),
	)
	return { title: `${lines.length} scheduled, each failing on its own once its trigger fires`, lines }
}

export const cleanCount = (rows: readonly Row[]) =>
	rows.filter((row) => KINDS.every((kind) => isClean(row.cells[kind]))).length

const view = (row: Row, cell: Cell): View => {
	if (!cell) return { text: '·' }
	const holds = isClean(cell)
	if (holds && !cell.notes.length) return { text: '✓', tone: 'text-success' }
	const count = holds ? cell.notes.length : cell.residue.length
	return {
		text: holds ? '✓*' : `✗${count}`,
		rescan: cell.rescan,
		detail: {
			title: `${label(row)}/${cell.path}`,
			label: String(count),
			button: `btn-xs btn-soft ${holds ? 'btn-info' : 'btn-warning'}`,
			hint: holds ? 'holds: each passes, and each is a goal to remove' : undefined,
			lines: [
				...cell.residue.map((finding) => ({ text: describeFinding(finding), tone: 'bg-warning/10' })),
				...cell.notes.map((finding) => ({ text: describeFinding(finding), tone: 'bg-info/10', prefix: '* ' })),
			],
			raw: cell.raw,
		},
	}
}

/** absent < clean < holds < failures, each by count: tones stay grouped and an absent file never hides among the ✓; holds map n into [½, 1), below any failure */
const rank = (cell: Cell) => {
	if (!cell) return -1
	return isClean(cell) ? cell.notes.length / (cell.notes.length + 1) : cell.residue.length
}

/** every column's findings in one cell, so one sort brings every row with a failure or hold to the top */
const flagsOf = (row: Row): Cell => {
	const cells = KINDS.flatMap((kind) => row.cells[kind] ?? [])
	return {
		path: 'flags',
		residue: cells.flatMap((cell) => cell.residue),
		notes: cells.flatMap((cell) => cell.notes),
		raw: '',
	}
}

export const CANONICAL: Table<Row> = {
	id: 'canonical',
	name: label,
	tags: (row) => [{ text: row.role }, { text: row.preset, tone: 'badge-primary' }],
	columns: [
		...KINDS.map((kind) => ({
			key: kind,
			view: (row: Row) => view(row, row.cells[kind]),
			sort: (row: Row) => rank(row.cells[kind]),
		})),
		{ key: 'flags', view: (row) => view(row, flagsOf(row)), sort: (row) => rank(flagsOf(row)) },
	],
}

export const formatText = (rows: readonly Row[]) =>
	[
		...formatTable(CANONICAL, rows),
		`\n${cleanCount(rows)}/${rows.length} packages match the canonical pattern (* = holds, each a goal to remove)`,
		...rows.flatMap((row) => detailsOf(CANONICAL, row).flatMap((detail) => block(detail.title, detail.lines))),
		...R.pipe(scheduledDetail(rows), ({ title, lines }) => block(title, lines)),
		...R.pipe(waitingDetail(rows), ({ title, lines }) => block(title, lines)),
	].join('\n')
