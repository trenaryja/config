import { dirname, join } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { messageOf } from '../lib/index.ts'
import { installedDeps } from './deps.ts'
import type { Found } from './doctor.ts'
import { depsOf, readJson, readManifest } from './repo.ts'

const latestSchema = z.object({
	version: z.string(),
	deprecated: z.string().optional(),
	dependencies: z.record(z.string(), z.string()).default({}),
	peerDependencies: z.record(z.string(), z.string()).default({}),
})
/** npm answers a burst with 429 and a Retry-After; a fleet audit asks for hundreds of packages at once */
const IN_FLIGHT = 16
const RETRIES = 4

/** fetch, at most IN_FLIGHT at once, waiting out a 429 as npm asks */
const throttled = () => {
	let active = 0
	const waiting: (() => void)[] = []
	return async (url: string) => {
		if (active >= IN_FLIGHT)
			await new Promise<void>((resume) => {
				waiting.push(resume)
			})
		active++
		try {
			for (let attempt = 0; ; attempt++) {
				const response = await fetch(url)
				if (response.status !== 429 || attempt === RETRIES) return response
				await Bun.sleep(Number(response.headers.get('retry-after') ?? 2 ** attempt) * 1000)
			}
		} finally {
			active--
			waiting.shift()?.()
		}
	}
}

/** undefined for a package the registry doesn't know (private, git); rejects when the registry can't answer */
const fetchLatest = async (get: (url: string) => Promise<Response>, name: string) => {
	const response = await get(`https://registry.npmjs.org/${name}/latest`)
	if (response.status === 404) return
	if (!response.ok) throw new Error(`registry answered ${response.status}`)
	return latestSchema.parse(await response.json())
}

/** Each name fetched once per registry, however many manifests or repos list it; a failure is forgotten, so the next ask retries it */
export const memo = <Value>(fetcher: (name: string) => Promise<Value>) => {
	const fetched = new Map<string, Promise<Value>>()
	return (name: string) => {
		const pending =
			fetched.get(name) ??
			fetcher(name).catch((error: unknown) => {
				fetched.delete(name)
				throw error
			})
		fetched.set(name, pending)
		return pending
	}
}

/** the package a spec installs: `npm:real@^1` under an alias name */
const registryName = (spec: string, dep: string) => /^npm:(.+?)(?:@[^@/]*)?$/.exec(spec)?.[1] ?? dep

const packumentSchema = z.object({
	'dist-tags': z.object({ latest: z.string() }),
	versions: z.record(z.string(), z.object({ deprecated: z.string().optional() })),
	time: z.record(z.string(), z.string()),
})
type Packument = z.infer<typeof packumentSchema>
/** the full packument: the abbreviated one npm installs from carries no publish times */
const fetchPackument = async (get: (url: string) => Promise<Response>, name: string) => {
	const response = await get(`https://registry.npmjs.org/${name}`)
	if (!response.ok) throw new Error(`registry answered ${response.status}`)
	return packumentSchema.parse(await response.json())
}
/** stable, non-deprecated versions past `current`, at least `age` ms old and not past the latest tag, oldest first */
const releasesAfter = ({ 'dist-tags': tags, versions, time }: Packument, current: string, age: number) => {
	const cutoff = Date.now() - age
	return R.entries(versions)
		.filter(
			([version, meta]) =>
				!version.includes('-') &&
				!meta.deprecated &&
				Date.parse(time[version] ?? '') <= cutoff &&
				Bun.semver.order(version, current) > 0 &&
				Bun.semver.order(version, tags.latest) <= 0,
		)
		.map(([version]) => version)
		.toSorted(Bun.semver.order)
}

const MS_PER = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 }
/** Renovate's minimumReleaseAge spelling, e.g. `3 days`, in ms */
const parseAge = (age: string) => {
	const [, count, unit] = /^(\d+)\s*(minute|hour|day|week)s?$/.exec(age.trim()) ?? []
	if (!count) throw new Error(`minimumReleaseAge "${age}" isn't <n> minutes|hours|days|weeks`)
	return Number(count) * MS_PER[z.enum(['minute', 'hour', 'day', 'week']).parse(unit)]
}

/** a cache of npm answers for one run; mutable, so its owner decides how long it lives */
export const npmRegistry = () => {
	const get = throttled()
	return {
		latest: memo((name: string) => fetchLatest(get, name)),
		packument: memo((name: string) => fetchPackument(get, name)),
	}
}
export type Registry = ReturnType<typeof npmRegistry>

const renovateSchema = z.object({
	minimumReleaseAge: z.string().nullable().optional(),
	packageRules: z
		.array(
			z.object({
				matchDepNames: z.array(z.string()).default([]),
				matchPackageNames: z.array(z.string()).default([]),
				matchDatasources: z.array(z.string()).default([]),
				allowedVersions: z.string().optional(),
				rangeStrategy: z.string().optional(),
				description: z.string().optional(),
			}),
		)
		.default([]),
})

/** Renovate's name patterns: exact, glob, `/regex/flags`, any of them negated by `!`; an empty list matches all */
const namesMatch = (patterns: readonly string[], name: string) => {
	const test = (pattern: string) => {
		const regex = /^\/(?<source>.+)\/(?<flags>[a-z]*)$/.exec(pattern)?.groups
		if (regex?.source) return new RegExp(regex.source, regex.flags).test(name)
		return /[*?[{]/.test(pattern) ? new Bun.Glob(pattern).match(name) : pattern === name
	}
	const [negated, positive] = R.partition(patterns, (pattern) => pattern.startsWith('!'))
	return (positive.length === 0 || positive.some(test)) && negated.every((pattern) => !test(pattern.slice(1)))
}

export const renovateConfig = async (path: string) => renovateSchema.parse(await readJson(path))

/** an `allowedVersions` hold lives while engines backs it, or its `description` says why; the repo's minimumReleaseAge overrides the preset's, null turning it off */
const renovatePolicy = async (root: string) => {
	const [base, repo] = [
		await renovateConfig(join(import.meta.dir, '../renovate/base.json')),
		await renovateConfig(join(root, 'renovate.json')),
	]
	const age = repo.minimumReleaseAge === undefined ? base.minimumReleaseAge : repo.minimumReleaseAge
	const rules = [
		...base.packageRules.map((rule) => ({ ...rule, source: "config's renovate/base.json" })),
		...repo.packageRules.map((rule) => ({ ...rule, source: 'renovate.json' })),
	]
	return { rules, age: age ? parseAge(age) : 0 }
}
/** each declared dep once: its spec and installed version */
const modelOf = async (root: string, manifest: string) => {
	const pkg = await readManifest(join(root, manifest))
	const specs = R.pickBy(depsOf(pkg), (range) => !range.startsWith('workspace:'))
	const installs = await installedDeps(join(root, dirname(manifest)), R.keys(specs))
	const deps = R.mapValues(specs, (spec, dep) => ({
		spec,
		current: installs[dep]?.version,
	}))
	return { pkg, deps }
}

/** which deps can move to their newest, and what holds the rest */
const behindIn = async (
	root: string,
	manifest: string,
	{ rules, age }: Awaited<ReturnType<typeof renovatePolicy>>,
	registry: Registry,
) => {
	/** `releases`: every version current could move to, oldest first, `latest` the last */
	type Behind = Found & { dep: string; versions: { current: string; latest: string }; releases: string[] }
	const { pkg, deps } = await modelOf(root, manifest)
	const checks = await Promise.all(
		R.entries(deps).map(async ([dep, { spec, current }]) => {
			if (!current) return { dep, problem: 'is not installed: run bun install' }
			try {
				const name = registryName(spec, dep)
				const tagged = await registry.latest(name)
				const deprecated = tagged?.deprecated
				if (!tagged || Bun.semver.order(tagged.version, current) <= 0)
					return { dep, deprecated, tagged: tagged?.version }
				const packument = await registry.packument(name)
				const releases = releasesAfter(packument, current, age)
				const newest = releases.at(-1)
				const candidate = newest ? { current, newest, releases } : undefined
				const published = Date.parse(packument.time[tagged.version] ?? '')
				const ripens = tagged.version.includes('-') || published + age <= Date.now() ? undefined : published + age
				return { dep, deprecated, tagged: tagged.version, candidate, ripens }
			} catch (error) {
				return { dep, problem: `registry unreachable: ${messageOf(error)}` }
			}
		}),
	)
	/** a dep whose state can't be judged: reads as failing, never as up to date */
	const unknown = checks.flatMap(({ dep, problem }) =>
		problem ? { dep, path: manifest, message: `${dep} ${problem}` } : [],
	)
	/** npm marks the whole package dead on its latest version, with the maintainer's pointer to what replaces it */
	const deprecated = checks.flatMap(({ dep, deprecated: notice }) =>
		notice ? { path: manifest, message: `${dep} is deprecated: ${notice}` } : [],
	)
	const candidates = new Map(checks.flatMap(({ dep, candidate }) => (candidate ? [[dep, candidate] as const] : [])))
	const engineOf = (dep: string, version: string) => {
		const engine = pkg.engines[dep.replace(/^@types\//, '')]
		// vsce refuses @types/vscode newer than engines.vscode's floor
		return dep.startsWith('@types/') && engine && Bun.semver.order(version, engine.replace(/^[\^~>=\s]+/, '')) > 0
			? `engines ${engine}`
			: undefined
	}
	const matching = (dep: string) =>
		rules.filter(
			(rule) =>
				rule.matchDepNames.length + rule.matchPackageNames.length > 0 &&
				[rule.matchDepNames, rule.matchPackageNames].every((patterns) => namesMatch(patterns, dep)),
		)
	const blockedBy = (dep: string, version: string) =>
		matching(dep).filter(
			(rule) => rule.allowedVersions !== undefined && !Bun.semver.satisfies(version, rule.allowedVersions),
		)
	const moving = new Set(
		candidates
			.entries()
			.filter(([dep, { newest }]) => !engineOf(dep, newest) && blockedBy(dep, newest).length === 0)
			.map(([dep]) => dep),
	)
	const behind = [...candidates].map(([dep, candidate]): Behind => {
		const { current, newest, releases } = candidate
		const message = `${dep} ${current} is behind ${newest}`
		const found = { dep, path: manifest, versions: { current, latest: newest }, releases }
		if (moving.has(dep)) return { ...found, message }
		const engine = engineOf(dep, newest)
		const holders = engine ? [engine] : []
		const blocking = blockedBy(dep, newest)
		const reasons = [
			...holders,
			...blocking.filter((rule) => rule.description).map((rule) => `renovate: ${rule.description}`),
		]
		const undescribed = blocking.filter((rule) => !rule.description).map((rule) => rule.allowedVersions)
		if (undescribed.length > 0 && holders.length === 0)
			return {
				...found,
				message: `${message}: renovate allows ${undescribed.join(', ')} with no engines behind it; give the rule a description saying why, or drop it`,
			}
		return reasons.length > 0
			? { ...found, message: `${message}: ${reasons.join('; ')}`, reason: reasons.join('; '), hold: true }
			: { ...found, message }
	})
	/** a pin or override holds only while a described renovate rule names its dep */
	const heldBy = (dep: string, message: string, repair: string): Found => {
		const reason = matching(dep)
			.flatMap((rule) => (rule.description ? `renovate: ${rule.description}` : []))
			.join('; ')
		return reason
			? { path: manifest, message: `${message}: ${reason}`, reason, hold: true }
			: { path: manifest, message: `${message} with no described renovate rule naming ${dep}; ${repair}` }
	}
	/** a pin a described `rangeStrategy: pin` rule asks for is the policy, not a hold: Renovate keeps it at latest; a behind pin is already a `behind` finding */
	const pins = R.entries(deps).flatMap(([dep, { spec, current }]) => {
		const exact = /^=?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(spec.replace(/^npm:.+@/, ''))
		const policy = matching(dep).some((rule) => rule.rangeStrategy === 'pin' && rule.description)
		return exact && current && !candidates.has(dep) && !policy
			? heldBy(dep, `${dep} is pinned to ${spec}`, `use ^${current}, or describe a rule saying why`)
			: []
	})
	const overrides = R.keys({ ...pkg.overrides, ...pkg.resolutions }).map((dep) =>
		heldBy(dep, `${dep} is forced by overrides`, 'drop the override, or describe a rule saying why'),
	)
	/** a hold the latest release already meets blocks nothing */
	const stale = checks.flatMap(({ dep, tagged }) =>
		tagged
			? matching(dep)
					.filter((rule) => rule.allowedVersions !== undefined && Bun.semver.satisfies(tagged, rule.allowedVersions))
					.map((rule) => ({
						path: manifest,
						message: `${rule.source} holds ${dep} to ${rule.allowedVersions}, which its latest ${tagged} meets: drop the rule`,
					}))
			: [],
	)
	/** a latest still younger than minimumReleaseAge: no action, it clears once it ages */
	const waiting = checks.flatMap(({ dep, tagged, ripens }): Found | [] =>
		ripens
			? {
					path: manifest,
					message: `${dep} ${tagged} waits out minimumReleaseAge until ${new Date(ripens).toISOString().slice(0, 10)}`,
					waiting: true,
				}
			: [],
	)
	return { behind, unknown, holds: [...pins, ...overrides, ...stale], deprecated, waiting }
}

/**
 * - `unknown` = deps the check cannot judge (not installed, registry down); callers fail on them
 * - a release younger than Renovate's minimumReleaseAge isn't one to move to; `ignoreReleaseAge` counts it anyway
 * - pass one `registry` across repos to fetch each package once per run
 */
export const behindFindings = async (
	root: string,
	manifests: readonly string[],
	{ ignoreReleaseAge = false, registry = npmRegistry() } = {},
) => {
	const stated = await renovatePolicy(root)
	const policy = ignoreReleaseAge ? { ...stated, age: 0 } : stated
	const found = await Promise.all(manifests.map((manifest) => behindIn(root, manifest, policy, registry)))
	return {
		age: policy.age,
		behind: found.flatMap((result) => result.behind),
		unknown: found.flatMap((result) => result.unknown),
		holds: R.uniqueBy(
			found.flatMap((result) => result.holds),
			(finding) => finding.message,
		),
		deprecated: found.flatMap((result) => result.deprecated),
		waiting: found.flatMap((result) => result.waiting),
	}
}
