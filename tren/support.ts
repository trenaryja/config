import { z } from 'zod'
import { scan } from './comments.ts'
import type { Found } from './doctor.ts'
import { type Ctx, messageOf } from './repo.ts'

const BCD = 'https://raw.githubusercontent.com/mdn/browser-compat-data/main'
/**
 * a to-do that waits on an engine names it in words doctor checks against MDN's browser-compat-data:
 * - `once <browser> ships <key>`, e.g. `once safari_ios ships javascript.builtins.Temporal`: a released version supports it in full
 */
export const TRIGGER = /\bonce (?<browser>[a-z_]+) ships (?<key>[a-z]\w*(?:\.[\w-]+)+)/
const statementSchema = z
	.object({
		version_added: z.union([z.string(), z.boolean(), z.null()]),
		version_removed: z.unknown().optional(),
		partial_implementation: z.boolean().optional(),
		flags: z.unknown().optional(),
		prefix: z.string().optional(),
		alternative_name: z.string().optional(),
	})
	/** only released, unflagged, unprefixed, complete support counts */
	.transform((statement) => ({
		added: statement.version_added,
		full:
			statement.version_removed === undefined &&
			!statement.partial_implementation &&
			!statement.flags &&
			!statement.prefix &&
			!statement.alternative_name,
	}))
const supportSchema = z.union([z.literal('mirror'), statementSchema, z.array(statementSchema)])
const releasesSchema = z.record(z.string(), z.object({ status: z.string() }))
/** mirror = BCD derives the browser's data from another's: iOS Safari from Safari, Android browsers from Chromium's */
const UPSTREAM: Record<string, string> = {
	chrome_android: 'chrome',
	edge: 'chrome',
	firefox_android: 'firefox',
	opera: 'chrome',
	opera_android: 'chrome_android',
	safari_ios: 'safari',
	samsunginternet_android: 'chrome_android',
	webview_android: 'chrome_android',
	webview_ios: 'safari_ios',
}
const RELEASED = new Set(['current', 'esr', 'retired'])

/** one fetch per BCD file per run: a repo's TODOs share their category files and every browser file */
const bcdReader = () => {
	const fetched = new Map<string, Promise<unknown>>()
	return (path: string) => {
		const pending =
			fetched.get(path) ??
			fetch(`${BCD}/${path}.json`).then(async (response) => (response.ok ? await response.json() : undefined))
		fetched.set(path, pending)
		return pending
	}
}
type Read = ReturnType<typeof bcdReader>

const at = (data: unknown, keys: readonly string[]) =>
	keys.reduce<unknown>(
		(node, key) => (node !== null && typeof node === 'object' ? Reflect.get(node, key) : undefined),
		data,
	)

/** BCD splits files at no fixed depth (`javascript/statements.json` holds `using`), so the longest file that exists wins */
const featureCompat = async (read: Read, key: string) => {
	const parts = key.split('.')
	const files = await Promise.all(parts.map((_, index) => read(parts.slice(0, index + 1).join('/'))))
	const compat = at(
		files.findLast((data) => data !== undefined),
		[...parts, '__compat', 'support'],
	)
	if (compat === undefined) throw new Error(`MDN compat has no ${key}`)
	return z.record(z.string(), supportSchema).parse(compat)
}

/** the first released version with full support, else undefined */
const shippedIn = async (read: Read, browser: string, key: string) => {
	const support = await featureCompat(read, key)
	let engine = browser
	while (support[engine] === 'mirror') engine = UPSTREAM[engine] ?? ''
	const entry = support[engine]
	if (entry === undefined) throw new Error(`MDN compat lists no ${browser} support for ${key}`)
	const browsers = z.object({ browsers: z.record(z.string(), z.object({ releases: releasesSchema })) })
	const releases = browsers.parse(await read(`browsers/${engine}`)).browsers[engine]?.releases ?? {}
	return [entry]
		.flat()
		.filter((statement) => statement !== 'mirror')
		.flatMap(({ added, full }) => {
			if (!full || typeof added !== 'string' || added === 'preview') return []
			const version = added.replace(/^≤/, '')
			const status = releases[version]?.status
			/** a `≤` range predates BCD's release list, so it shipped */
			return status === undefined || RELEASED.has(status) ? version : []
		})
		.at(0)
}

/** a to-do whose engine trigger happened fails where it sits; one naming no trigger is the comments check's to hold */
export const supportTriggerFindings = async ({ root }: Ctx) => {
	const todos = (await scan(root)).hits.filter((hit) => hit.rule === 'todo')
	const read = bcdReader()
	const found = await Promise.all(
		todos.map(async ({ file, line, text }): Promise<Found | []> => {
			const { browser, key } = TRIGGER.exec(text)?.groups ?? {}
			if (!browser || !key) return []
			try {
				const version = await shippedIn(read, browser, key)
				return version
					? { path: file, line, message: `${browser} ${version} ships ${key}, so this can go: ${text}` }
					: []
			} catch (error) {
				return { path: file, line, message: `names a trigger that couldn't be checked: ${messageOf(error)}` }
			}
		}),
	)
	return found.flat()
}
