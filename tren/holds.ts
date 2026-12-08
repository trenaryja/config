import { join, resolve } from 'node:path'
import { z } from 'zod'
import { messageOf } from '../lib/index.ts'
import type { Found } from './doctor.ts'
import type { Ctx } from './repo.ts'
import { npmRegistry, type Registry, renovateConfig } from './versions.ts'

const NAME = String.raw`@?[^\s@]+`
const VERSION = String.raw`\d+(?:\.\d+)*(?:-\w+(?:\.\w+)*)?`
/**
 * a Renovate hold's description names what ends it, in words doctor checks:
 * - `drop once <pkg> admits <dep>@<version>`: pkg's latest npm release depends on or peers dep with a range that version satisfies
 * - `drop once <pkg> ships past <version>`: npm's latest tag, or for a docker rule a Docker Hub release tag, is past that version
 */
export const TRIGGER = new RegExp(
	String.raw`drop once (?<pkg>${NAME}) (?:admits (?<dep>${NAME})@(?<admits>${VERSION})|ships past (?<past>${VERSION}))(?![\w-]|\.\w)`,
)

/** a version-shaped tag outside a prerelease channel: linuxserver's `4.0.20.3014-ls8` counts, `5.0.0-develop` doesn't */
const RELEASE_TAG = /^v?(?<version>\d+(?:\.\d+)+)(?:-(?<suffix>[\w.]+))?$/
const PRERELEASE = /alpha|beta|rc|dev|nightly|preview|pre/i

/** dotted versions of any length, so Docker's four-part tags compare too; only the numeric core counts */
const numeric = (version: string) => version.replace(/-.*/, '').split('.').map(Number.parseFloat)
const isPast = (version: string, floor: string) => {
	const [left, right] = [numeric(version), numeric(floor)]
	const index = left.findIndex((part, at) => part !== (right[at] ?? 0))
	return index !== -1 && (left[index] ?? 0) > (right[index] ?? 0)
}

const tagsSchema = z.object({ results: z.array(z.object({ name: z.string() })) })

/** Docker Hub only: a registry host in the image name has no shared tag API */
const dockerReleases = async (image: string) => {
	if (/^[^/][^./]*\.[^/]+\//.test(image)) throw new Error(`${image} is not on Docker Hub`)
	const repository = image.includes('/') ? image : `library/${image}`
	const response = await fetch(
		`https://hub.docker.com/v2/repositories/${repository}/tags?page_size=100&ordering=last_updated`,
	)
	if (!response.ok) throw new Error(`Docker Hub answered ${response.status}`)
	return tagsSchema.parse(await response.json()).results.flatMap(({ name }) => {
		const { version, suffix = '' } = RELEASE_TAG.exec(name)?.groups ?? {}
		return version && !PRERELEASE.test(suffix) ? version : []
	})
}

/** undefined = the description names no trigger, false = not met yet, else what met it */
const triggerMet = async (description: string, docker: boolean, registry: Registry) => {
	const { pkg, dep, admits, past } = TRIGGER.exec(description)?.groups ?? {}
	if (!pkg) return
	if (past) {
		if (docker) {
			const passed = (await dockerReleases(pkg)).find((version) => isPast(version, past))
			return passed ? `${pkg} ${passed} shipped` : false
		}
		const latest = await registry.latest(pkg)
		return latest && Bun.semver.order(latest.version, past) > 0 ? `${pkg} ${latest.version} shipped` : false
	}
	const latest = await registry.latest(pkg)
	const range = dep && latest ? { ...latest.dependencies, ...latest.peerDependencies }[dep] : undefined
	return latest && range && admits && Bun.semver.satisfies(admits, range)
		? `${pkg} ${latest.version} admits ${dep}@${admits} (${range})`
		: false
}

const CONFIG_ROOT = resolve(import.meta.dir, '..')

/** a hold whose trigger happened fails in the file that holds it; config's base rules are judged in config alone */
export const holdTriggerFindings = async ({ root, registry = npmRegistry() }: Ctx) => {
	const files = ['renovate.json', ...(resolve(root) === CONFIG_ROOT ? ['renovate/base.json'] : [])]
	const rules = (
		await Promise.all(
			files.map(async (path) =>
				(await renovateConfig(join(root, path)).catch(() => ({ packageRules: [] }))).packageRules.map((rule) => ({
					...rule,
					path,
				})),
			),
		)
	).flat()
	const found = await Promise.all(
		rules
			.filter((rule) => rule.allowedVersions !== undefined && rule.description)
			.map(async ({ path, description = '', allowedVersions, matchDatasources, ...match }): Promise<Found | []> => {
				const held = [...match.matchDepNames, ...match.matchPackageNames].join(', ')
				try {
					const met = await triggerMet(description, matchDatasources.includes('docker'), registry)
					return met ? { path, message: `the hold on ${held} (${allowedVersions}) can go: ${met}; drop the rule` } : []
				} catch (error) {
					return { path, message: `the hold on ${held} names a trigger that couldn't be checked: ${messageOf(error)}` }
				}
			}),
	)
	return found.flat()
}
