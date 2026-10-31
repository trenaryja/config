import { dirname, join } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { installedDeps } from './deps.ts'
import type { Found } from './doctor.ts'
import { depsOf, messageOf, readJson, readManifest } from './repo.ts'

const latestSchema = z.object({
	version: z.string(),
	deprecated: z.string().optional(),
})
type Latest = z.infer<typeof latestSchema>
const registry = new Map<string, Promise<Latest | undefined>>()
/** undefined for a package the registry doesn't know (private, git); rejects when the registry can't answer */
const latest = (name: string) => {
	const cached =
		registry.get(name) ??
		fetch(`https://registry.npmjs.org/${name}/latest`).then(async (response) => {
			if (response.status === 404) return
			if (!response.ok) throw new Error(`registry answered ${response.status}`)
			return latestSchema.parse(await response.json())
		})
	registry.set(name, cached)
	return cached
}

/** the package a spec installs: `npm:real@^1` under an alias name */
const registryName = (spec: string, dep: string) => /^npm:(.+?)(?:@[^@/]*)?$/.exec(spec)?.[1] ?? dep

const renovateSchema = z.object({
	packageRules: z
		.array(
			z.object({
				matchDepNames: z.array(z.string()).default([]),
				matchPackageNames: z.array(z.string()).default([]),
				allowedVersions: z.string().optional(),
				description: z.string().optional(),
			}),
		)
		.default([]),
})

/** an `allowedVersions` hold lives while engines backs it, or its `description` says why */
const renovateRules = async (root: string) =>
	[
		renovateSchema.parse(await readJson(join(import.meta.dir, '../renovate/base.json'))),
		renovateSchema.parse(await readJson(join(root, 'renovate.json'))),
	].flatMap((config) => config.packageRules)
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
const behindIn = async (root: string, manifest: string, rules: Awaited<ReturnType<typeof renovateRules>>) => {
	type Behind = Found & { dep: string; versions: { current: string; latest: string } }
	const { pkg, deps } = await modelOf(root, manifest)
	const checks = await Promise.all(
		R.entries(deps).map(async ([dep, { spec, current }]) => {
			if (!current) return { dep, problem: 'is not installed: run bun install' }
			try {
				const newest = await latest(registryName(spec, dep))
				const deprecated = newest?.deprecated
				return newest && Bun.semver.order(newest.version, current) > 0
					? { dep, deprecated, candidate: { current, newest } }
					: { dep, deprecated }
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
		rules.filter((rule) => [...rule.matchDepNames, ...rule.matchPackageNames].includes(dep))
	const blockedBy = (dep: string, version: string) =>
		matching(dep).filter(
			(rule) => rule.allowedVersions !== undefined && !Bun.semver.satisfies(version, rule.allowedVersions),
		)
	const moving = new Set(
		candidates
			.entries()
			.filter(([dep, { newest }]) => !engineOf(dep, newest.version) && blockedBy(dep, newest.version).length === 0)
			.map(([dep]) => dep),
	)
	const behind = [...candidates].map(([dep, candidate]): Behind => {
		const { current, newest } = candidate
		const message = `${dep} ${current} is behind ${newest.version}`
		const found = { dep, path: manifest, versions: { current, latest: newest.version } }
		if (moving.has(dep)) return { ...found, message }
		const engine = engineOf(dep, newest.version)
		const holders = engine ? [engine] : []
		const blocking = blockedBy(dep, newest.version)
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
	/** an exact spec holds while a described renovate rule names it; a behind pin is already a `behind` finding */
	const pins = R.entries(deps).flatMap(([dep, { spec, current }]): Found[] => {
		const exact = /^=?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(spec.replace(/^npm:.+@/, ''))
		if (!exact || !current || candidates.has(dep)) return []
		const reasons = matching(dep).flatMap((rule) => (rule.description ? `renovate: ${rule.description}` : []))
		const message = `${dep} is pinned to ${spec}`
		return reasons.length > 0
			? [{ path: manifest, message: `${message}: ${reasons.join('; ')}`, reason: reasons.join('; '), hold: true }]
			: [
					{
						path: manifest,
						message: `${message} with no described renovate rule behind it; use ^${current}, or give a rule a description saying why`,
					},
				]
	})
	return { behind, unknown, pins, deprecated }
}

/** `unknown` = deps the check cannot judge (not installed, registry down); callers fail on them */
export const behindFindings = async (root: string, manifests: readonly string[]) => {
	const rules = await renovateRules(root)
	const found = await Promise.all(manifests.map((manifest) => behindIn(root, manifest, rules)))
	return {
		behind: found.flatMap((result) => result.behind),
		unknown: found.flatMap((result) => result.unknown),
		pins: found.flatMap((result) => result.pins),
		deprecated: found.flatMap((result) => result.deprecated),
	}
}
