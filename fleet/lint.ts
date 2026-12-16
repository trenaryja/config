import { statSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { defineCommand } from '../lib/cli/index.ts'
import { type Finding, location } from '../tren/doctor.ts'
import { ESLINT_FILES } from '../tren/presets.ts'
import { CODE, findUp, git, trackedFiles } from '../tren/repo.ts'
import type { Cell } from './audit.ts'
import { envNumber, findConsumers, GIT } from './discover.ts'
import { ownOffRules, redundant } from './redundant.ts'

const CACHE = Bun.env.FLEET_LINT_CACHE ?? '/tmp/eslint-fleet-lint.json'
const DIRECTIVE = '<directive>'
const LINT_PATH = 'eslint/index.js (working copy)'

/**
 * type-aware lint holds the whole program, so a chunk's RSS tracks the program, not its file count: halving a chunk rarely shrinks it
 * - measured 2026-12-08: ui's eslint peaks 2.4 GB, health's 3.9 GB; under a 2 GB chunk cap ui respawned 10 times (84 s, vs 33 s at 4 GB)
 * - measured 2026-10-18: one googleapis file ~3.2 GB; four repos in parallel took the machine past 10 GB
 */
const lintCapKb = () => envNumber('LINT_CAP_KB', 5_000_000)

// a fatal parse error carries no position
const lintMessage = z.object({
	ruleId: z.string().nullable(),
	line: z.number().optional(),
	column: z.number().optional(),
	message: z.string(),
})

const lintResults = z.array(
	z.object({
		filePath: z.string(),
		messages: z.array(lintMessage),
		suppressedMessages: z.array(lintMessage).default([]),
	}),
)

const hitSchema = z.object({
	check: z.string(),
	path: z.string(),
	line: z.number().optional(),
	column: z.number().optional(),
	message: z.string(),
	/** an inline directive covers it: the eslint column already holds it */
	suppressed: z.literal(true).optional(),
})

/** an entry from before `scannedAt` existed reads as 0: scanned at the epoch, so stale */
const scanSchema = z.object({
	repo: z.string(),
	scannedAt: z.number().default(0),
	/** a hash, not a date: a checkout that restores eslint/index.js unchanged keeps every scan fresh */
	config: z.string().default(''),
	baseline: z.array(hitSchema),
	working: z.array(hitSchema),
})
type Scan = z.infer<typeof scanSchema>

const treeRss = (root: number) => {
	const rows = Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,rss='])
		.stdout.toString()
		.trim()
		.split('\n')
		.map((line) => {
			const [pid = 0, ppid = 0, rss = 0] = line.trim().split(/\s+/).map(Number)
			return { pid, ppid, rss }
		})
	const family = (pid: number): number[] => [
		pid,
		...rows.filter((row) => row.ppid === pid).flatMap((row) => family(row.pid)),
	]
	const pids = family(root)
	return {
		kb: R.sumBy(
			rows.filter((row) => pids.includes(row.pid)),
			(row) => row.rss,
		),
		pids,
	}
}

type Batch = { cwd: string; files: readonly string[]; working: boolean; flags: readonly string[] }

/** `undefined` = killed at the cap, or out of heap */
const runEslint = async ({ cwd, files, working, flags }: Batch) => {
	const capKb = lintCapKb()
	const eslintPath = findUp(cwd, 'node_modules/.bin/eslint')
	if (!eslintPath) throw new Error(`${cwd}: no node_modules/.bin/eslint at or above it; run bun install there`)
	/** consumers install from npm -> `working` swaps in this repo's eslint config; node, as consumers' eslint shebang runs: bun peaks 2.8GB where node peaks 1.6GB (health/apps/web) */
	const swap = working ? ['--import', `${import.meta.dir}/swap-eslint.ts`] : []
	const proc = Bun.spawn(
		[
			/** utility QoS: the scan yields the cores to whatever Justin is doing, and still takes performance cores when they're idle (background QoS pins efficiency cores) */
			...(process.platform === 'darwin' ? ['taskpolicy', '-c', 'utility'] : []),
			'node',
			`--max-old-space-size=${Math.floor(capKb / 1024)}`,
			...swap,
			eslintPath,
			'--format',
			'json',
			'--no-warn-ignored',
			...flags,
			...files,
		],
		{
			cwd,
			stderr: 'pipe',
		},
	)
	const watch = { killed: false }
	const watchdog = setInterval(() => {
		const { kb, pids } = treeRss(proc.pid)
		if (kb <= capKb) return
		watch.killed = true
		for (const pid of pids)
			try {
				process.kill(pid, 'SIGKILL')
			} catch {
				// ESRCH: the process exited between ps and kill
			}
	}, 200)
	const [stdout, stderr] = await Promise.all([proc.stdout.text(), proc.stderr.text()])
	clearInterval(watchdog)
	/** V8's own heap limit can trip below the cap: health's whole-repo run died at a 4 GB heap (2026-12-08), so a heap OOM splits too */
	if (watch.killed || stderr.includes('JavaScript heap out of memory')) return
	/** eslint exits 1 on lint errors, 2 when it crashed, and a crash prints no JSON */
	const start = stdout.indexOf('[')
	if (start === -1)
		throw new Error(
			`${cwd}: eslint exited ${await proc.exited} without results: ${stderr.trim().split('\n').slice(-5).join('\n') || '(no stderr)'}`,
		)
	return lintResults.parse(JSON.parse(stdout.slice(start)))
}

const lintSplit = async (batch: Batch): Promise<{ results: z.infer<typeof lintResults>; unlinted: string[] }> => {
	const single = batch.files.length === 1
	const results = await runEslint(batch)
	if (results) return { results, unlinted: [] }
	if (single) return { results: [], unlinted: [...batch.files] }
	const [head, tail] = R.splitAt(batch.files, Math.ceil(batch.files.length / 2))
	const [left, right] = [await lintSplit({ ...batch, files: head }), await lintSplit({ ...batch, files: tail })]
	return { results: [...left.results, ...right.results], unlinted: [...left.unlinted, ...right.unlinted] }
}

/** each eslint config lints from its own dir: the config reads tsconfig, .gitignore and package.json from cwd */
const lintRepository = async (repository: string, working: boolean, ...flags: readonly string[]) => {
	const root = `${GIT}/${repository}`
	const tracked = trackedFiles(root)
	const configDirectories = R.sortBy(
		tracked.filter((file) => ESLINT_FILES.includes(basename(file))).map((file) => dirname(file)),
		[(directory) => directory.length, 'desc'],
	)
	const owner = (file: string) =>
		configDirectories.find((directory) => directory === '.' || file.startsWith(`${directory}/`))
	const hits: Finding[] = []
	for (const directory of configDirectories) {
		const cwd = join(root, directory)
		const files = tracked
			.filter((file) => CODE.test(file) && owner(file) === directory)
			.map((file) => relative(directory, file))
		/** one run per tsconfig project: a run holds every program its files touch, so health's whole-repo run peaked 5.3 GB in 121 s (2026-12-08) */
		const projects = Object.values(R.groupBy(files, (file) => findUp(join(cwd, dirname(file)), 'tsconfig.json') ?? ''))
		const runs = []
		/** one at a time: the cap is per run, and parallel runs add up */
		for (const project of projects) runs.push(await lintSplit({ cwd, files: project, working, flags }))
		const results = runs.flatMap((run) => run.results)
		const unlinted = runs.flatMap((run) => run.unlinted)
		hits.push(
			...results.flatMap((result) =>
				[
					...result.messages,
					...result.suppressedMessages.map((message) => ({ ...message, suppressed: true as const })),
				].map((message) => ({
					check: message.ruleId ?? DIRECTIVE,
					path: relative(root, result.filePath),
					line: message.line,
					column: message.column,
					message: message.message,
					...('suppressed' in message && { suppressed: message.suppressed }),
				})),
			),
			...unlinted.map((file) => ({
				check: '<unlinted>',
				path: join(directory, file),
				message: `over ${lintCapKb()} KB RSS`,
			})),
		)
	}
	return hits
}

/** a scan is stale once this passes its `scannedAt` */
const changedAt = (repository: string) => {
	const root = `${GIT}/${repository}`
	const mtime = (path: string) => statSync(resolve(root, path), { throwIfNoEntry: false })?.mtimeMs ?? 0
	return Math.max(
		Number(git(root, 'log', '-1', '--format=%ct')) * 1000,
		/** the index moves on every add and checkout, which a commit date alone misses */
		mtime(git(root, 'rev-parse', '--git-path', 'index')),
		/** an install moves the plugins both passes lint with, committed or not */
		mtime('bun.lock'),
		/** a reinstall against an unchanged lockfile still swaps what the baseline lints with: bun touches node_modules on every install */
		mtime('node_modules'),
	)
}

/** named repos merge into the cache and every other entry stays; none named scans every consumer */
export const scan = async (repos: readonly string[] = [], onProgress?: (done: number, total: number) => void) => {
	const consumers = await findConsumers()
	const unknown = repos.filter((name) => !consumers.includes(name))
	if (unknown.length) throw new Error(`not a consumer: ${unknown.join(', ')}; consumers: ${consumers.join(', ')}`)
	const targets = repos.length ? R.unique(repos) : consumers
	console.error(
		`Scanning ${targets.length} consumers (RSS cap ${lintCapKb()} KB per eslint run): ${targets.join(', ')}\n`,
	)
	const out: Scan[] = []
	onProgress?.(0, targets.length)

	const [cached, config] = [await readScans(), await configHash()]
	for (const repository of targets) {
		/** stamped before linting: a commit landing mid-scan leaves the entry stale */
		const scannedAt = Date.now()
		/** the baseline lints with the repo's own install, so only a repo change moves it: a config-only rescan halves the eslint runs */
		const prior = cached.find((entry) => entry.repo === repository && changedAt(repository) <= entry.scannedAt)
		const baseline = prior?.baseline ?? (await lintRepository(repository, false, '--report-unused-disable-directives'))
		/** most consumers aren't green today: raw counts are noise, only the diff vs the installed config means anything */
		const [working, reuse] =
			prior?.config === config
				? [prior.working, 'repo and config unchanged: nothing linted']
				: (await installsWorking(repository))
					? [baseline, 'installed config is the working one: working pass skipped']
					: [await lintRepository(repository, true, '--report-unused-disable-directives'), undefined]
		const result = { repo: repository, scannedAt: prior?.scannedAt ?? scannedAt, config, baseline, working }
		console.error(`  ${repository}: ${working.length} live${reuse ? ` (${reuse})` : ''}`)
		out.push(result)
		onProgress?.(out.length, targets.length)
	}

	const kept = repos.length ? cached.filter((entry) => !targets.includes(entry.repo)) : []
	const temp = `${CACHE}.${process.pid}.tmp`
	await Bun.write(temp, JSON.stringify([...kept, ...out], null, 2))
	await rename(temp, CACHE)
	return { cache: CACHE, live: out.map(({ repo, working }) => ({ repo, hits: working.length })) }
}

/** a fresh handle each time: a handle made at import would keep serving the mtime it first read */
const cache = () => Bun.file(CACHE)

/** `size` is 0 for a missing file and an empty one alike (mktemp makes one): neither was ever scanned */
const loadScans = async () => {
	if (!cache().size) throw new Error(`never linted: no ${CACHE}; run bun fleet lint scan`)
	const parsed = z.array(scanSchema).safeParse(
		await cache()
			.json()
			.catch(() => null),
	)
	if (!parsed.success) throw new Error(`stale: ${CACHE} is not in the current format; run bun fleet lint scan`)
	return parsed.data
}

/** a cache that is missing or in an unreadable format has no entries: every repo reads as never linted */
const readScans = () => loadScans().catch(() => [])

export const scannedAt = () => (cache().size ? new Date(cache().lastModified) : undefined)

const ROOT = resolve(import.meta.dir, '..')
const eslintSources = () => [...new Bun.Glob('eslint/*.js').scanSync(ROOT)].toSorted()

/** what the working pass lints with: the eslint sources, and the plugin versions config's own lockfile resolves them against */
const configHash = async () => {
	const hasher = new Bun.CryptoHasher('sha1')
	for (const file of [...eslintSources(), 'bun.lock']) hasher.update(await Bun.file(join(ROOT, file)).bytes())
	return hasher.digest('hex')
}

const versionAt = async (directory: string, dep: string) => {
	const manifest = findUp(directory, `node_modules/${dep}/package.json`)
	return manifest && z.object({ version: z.string() }).parse(await Bun.file(manifest).json()).version
}

/** the installed config matches the working one byte for byte and resolves every dependency to the same version: its working pass would repeat the baseline */
const installsWorking = async (repository: string) => {
	const manifest = findUp(`${GIT}/${repository}`, 'node_modules/@trenaryja/config/package.json')
	if (!manifest) return false
	const installed = dirname(manifest)
	const self = z
		.object({ dependencies: z.record(z.string(), z.string()) })
		.parse(await Bun.file(join(ROOT, 'package.json')).json())
	const sources = await Promise.all(
		eslintSources().map(async (file) =>
			Bun.file(join(installed, file))
				.exists()
				.then(
					async (exists) =>
						exists && (await Bun.file(join(installed, file)).text()) === (await Bun.file(join(ROOT, file)).text()),
				),
		),
	)
	const deps = await Promise.all(
		Object.keys(self.dependencies).map(
			async (dep) => (await versionAt(installed, dep)) === (await versionAt(ROOT, dep)),
		),
	)
	return [...sources, ...deps].every(Boolean)
}

const rescanCommand = (repos: readonly string[]) => `bun fleet lint scan ${repos.join(' ')}`

/** a rule switched on since a repo's scan reads as 0 hits there, not as unscanned */
const freshScans = async () => {
	const [scans, config] = [await loadScans(), await configHash()]
	const old = scans.filter((entry) => entry.config !== config).map((entry) => entry.repo)
	if (old.length)
		throw new Error(
			`stale: ${old.join(', ')} scanned before config's eslint sources or lockfile changed; run ${rescanCommand(old)}`,
		)
	return scans
}

const key = (hit: Finding & { repo?: string }) =>
	`${hit.repo ?? ''}/${hit.path}:${hit.line}:${hit.column}:${hit.check}:${hit.message}`

const lintCell = (residue: Finding[], notes: Finding[] = []): Cell => ({ path: LINT_PATH, residue, notes, raw: '' })

const scanCell = (result: Scan) => {
	const [before, after] = [new Set(result.baseline.map(key)), new Set(result.working.map(key))]
	return lintCell(
		result.working
			.filter((hit) => !hit.suppressed)
			.map((hit) => ({
				...hit,
				message: `${hit.check}: ${hit.message}${before.has(key(hit)) ? '' : ' (new)'}`,
			})),
		result.baseline
			.filter((hit) => !after.has(key(hit)))
			.map((hit) => ({ ...hit, message: `silenced: ${hit.check}`, hold: true as const })),
	)
}

const unlint = (message: string, rescan: string): Cell => ({
	path: LINT_PATH,
	residue: [{ check: 'lint', path: LINT_PATH, message }],
	notes: [],
	raw: '',
	rescan,
})

/** a consumer's lint cell, or the reason it has none: a repo missing from the cache, or scanned before it or the config changed, never reads as clean */
export const lintCells = async (consumers: readonly string[]) => {
	const [scans, config] = [await readScans(), await configHash()]
	return (repository: string) => {
		if (!consumers.includes(repository)) return
		const command = rescanCommand([repository])
		const cached = scans.find((found) => found.repo === repository)
		if (!cached) return unlint(`never linted: ${repository} is not in ${CACHE}; run ${command}`, repository)
		if (changedAt(repository) > cached.scannedAt)
			return unlint(`stale: ${repository} changed after its last scan; run ${command}`, repository)
		return cached.config === config
			? scanCell(cached)
			: unlint(
					`stale: ${repository} was scanned before config's eslint sources or lockfile changed; run ${command}`,
					repository,
				)
	}
}

const tagged = (data: readonly Scan[], side: 'baseline' | 'working') =>
	data.flatMap(({ repo, ...scans }) => scans[side].map((hit) => ({ ...hit, repo })))

const report = async () => {
	const data = await freshScans()
	const baseline = tagged(data, 'baseline')
	const after = tagged(data, 'working')
	const [beforeKeys, afterKeys] = [new Set(baseline.map(key)), new Set(after.map(key))]
	const live = after.filter((hit) => hit.check !== DIRECTIVE)
	return {
		added: after.filter((hit) => hit.check !== DIRECTIVE && !beforeKeys.has(key(hit))),
		removed: baseline.filter((hit) => hit.check !== DIRECTIVE && !afterKeys.has(key(hit))),
		unused: baseline.filter((hit) => hit.message.includes('Unused eslint-disable')),
		byRule: R.pipe(
			live,
			R.groupBy((hit) => hit.check),
			R.entries(),
			R.sortBy([([, hits]) => hits.length, 'desc']),
			R.map(([rule, hits]) => ({ rule, hits: hits.length, repos: R.unique(hits.map((hit) => hit.repo)) })),
		),
		live: live.length,
	}
}

const reportText = ({ added, removed, unused, byRule, live }: Awaited<ReturnType<typeof report>>) =>
	[
		`## New errors the working config introduces — ${added.length}\n`,
		...added.map((hit) => `  ${hit.repo}/${location(hit)}  ${hit.check}\n      ${hit.message}`),
		`\n## Errors the working config silences — ${removed.length}\n`,
		...removed.map((hit) => `  ${hit.repo}/${location(hit)}  ${hit.check}`),
		`\n## Now-redundant disables — ${unused.length}\n`,
		...unused.map((hit) => `  ${hit.repo}/${location(hit)}  ${hit.message}`),
		`\n## Working-config hits by rule, disables ignored — ${live} total\n`,
		...byRule.map(({ rule, hits, repos }) => `  ${String(hits).padStart(3)}  ${rule}  (${repos.join(', ')})`),
	].join('\n')

/** every rule config turns off, run at error across the named consumers or every one: a rule with no hits costs nothing to turn back on */
const off = async (repos: readonly string[]) => {
	const rules = ownOffRules()
	const consumers = repos.length ? repos : await findConsumers()
	const flags = ['--rule', JSON.stringify(Object.fromEntries(rules.map((ruleId) => [ruleId, 'error'])))]
	const hits = []
	for (const repository of consumers) {
		console.error(`  ${repository}`)
		hits.push(
			...(await lintRepository(repository, true, ...flags))
				.filter((hit) => rules.includes(hit.check))
				.map((hit) => ({ ...hit, repo: repository })),
		)
	}
	const byRule = R.groupBy(hits, (hit) => hit.check)
	return R.sortBy(
		rules.map((ruleId) => ({ rule: ruleId, hits: byRule[ruleId] ?? [] })),
		({ hits: found }) => found.length,
	)
}

export const lint = {
	scan: defineCommand({
		summary: 'lint the named consumers, or every one, with the installed and the working config, and cache the hits',
		returns: '{ cache, live: [{ repo, hits }] }',
		input: { repos: z.array(z.string()).default([]).meta({ positional: true, placeholder: 'repo' }) },
		run: ({ repos }) => scan(repos),
		text: ({ cache: path, live }) =>
			[...live.map(({ repo, hits }) => `  ${repo}: ${hits} live`), `\nCached to ${path}`].join('\n'),
	}),
	report: defineCommand({
		summary: 'what the working config adds, silences and leaves, from the cache',
		returns: '{ added, removed, unused, byRule, live }',
		input: {},
		run: report,
		text: reportText,
	}),
	rule: defineCommand({
		summary: 'every hit of one rule with inline disables ignored, from the cache',
		returns: 'the hits',
		input: { ruleId: z.string().meta({ positional: true }) },
		choices: {
			ruleId: async () =>
				R.pipe(
					R.countBy(tagged(await freshScans(), 'working'), (hit) => hit.check),
					R.entries(),
					R.sortBy([([, hits]) => hits, 'desc']),
					R.map(([value, hits]) => ({ value, label: `${value} (${hits})` })),
				),
		},
		run: async ({ ruleId }) => tagged(await freshScans(), 'working').filter((hit) => hit.check === ruleId),
		text: (hits, { ruleId }) =>
			[
				`## ${ruleId} — ${hits.length} violations with every inline disable ignored\n`,
				...hits.map((hit) => `  ${hit.repo}/${location(hit)}\n      ${hit.message}`),
			].join('\n'),
	}),
	off: defineCommand({
		summary: "every rule config turns off, run at error across the named consumers or every one, with each one's hits",
		returns: '[{ rule, hits }], fewest hits first',
		input: { repos: z.array(z.string()).default([]).meta({ positional: true, placeholder: 'repo' }) },
		run: ({ repos }) => off(repos),
		text: (rules) =>
			rules
				.map(({ rule, hits }) =>
					[
						`${String(hits.length).padStart(4)}  ${rule}`,
						...hits.slice(0, 3).map((hit) => `        ${hit.repo}/${location(hit)}  ${hit.message}`),
					].join('\n'),
				)
				.join('\n'),
	}),
	redundant: defineCommand({
		summary: 'config entries that resolve the same without them',
		returns: 'one line per finding',
		input: {},
		run: redundant,
		text: (findings) => findings.join('\n'),
		failed: (findings) => findings.length > 0,
	}),
}
