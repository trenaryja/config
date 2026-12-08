import { defineCommand, runCli } from '../lib/cli/index.ts'
import { messageOf } from '../lib/index.ts'
import { npmRegistry } from '../tren/versions.ts'
import { audit, candidatesDetail, formatText, holdsDetail } from './audit.ts'
import { ci, gate, type GateRow } from './ci.ts'
import { doctor } from './doctor.ts'
import { formatGit, gitAudit } from './git.ts'
import { formatBoard, type GateState } from './html.ts'
import page from './index.html'
import { lint, scan, scannedAt } from './lint.ts'
import { block } from './table.ts'

let scanning: string | undefined
let scanError: string | undefined
/** a row's rescan clicked mid-scan runs next, not never */
const queued = new Set<string>()

const startScan = (repos: readonly string[]) => {
	if (scanning) {
		for (const repo of repos) queued.add(repo)
		return
	}
	scanning = '0/?'
	scanError = undefined
	void scan(repos, (done, total) => (scanning = `${done}/${total}`))
		.catch((error: unknown) => (scanError = messageOf(error)))
		.finally(() => {
			scanning = undefined
			const next = [...queued]
			queued.clear()
			if (next.length) startScan(next)
		})
}

/**
 * only a page fleet itself served may start a scan
 * - Origin, not Sec-Fetch-Site: Chrome omits it on a plain-http host like config.justin.internal
 * - X-Forwarded-Host first: bin's hub rewrites Host to localhost:<port>; a cross-site form can't set the header, and a cross-site fetch setting it fails preflight
 */
const fromOwnPage = (request: Request) => {
	const origin = request.headers.get('origin')
	const host = request.headers.get('x-forwarded-host') ?? new URL(request.url).host
	return origin !== null && URL.parse(origin)?.host === host
}

await runCli('bun fleet', {
	audit: defineCommand({
		summary: 'every package against the canonical pattern',
		returns: 'the audit table',
		input: {},
		run: () => audit(),
		text: formatText,
	}),
	holds: defineCommand({
		summary:
			"every hold in the fleet: a release prints them so a generic one is ported into config's presets before it ships",
		returns: 'the holds, one per line, then each rule held in two or more repos',
		input: {},
		run: async () => {
			const rows = await audit()
			return { holds: holdsDetail(rows), candidates: candidatesDetail(rows) }
		},
		text: ({ holds, candidates }) =>
			[holds.title, ...holds.lines.map((line) => `  ${line.text}`), ...block(candidates)].join('\n'),
	}),
	git: defineCommand({
		summary: 'every repo under ~/Git: unpushed work, stale clones, unlinked branches',
		returns: 'the git table',
		input: {},
		run: gitAudit,
		text: formatGit,
	}),
	doctor,
	ci,
	lint,
	serve: defineCommand({
		summary: 'the dashboard, on a random localhost port; every load shows the last audit and refreshes it',
		input: {},
		run: () => {
			/** a release's age is judged in days, so npm answers a quarter hour old change nothing; a fresh fetch per load drew npm's 429s */
			const REGISTRY_TTL = 15 * 60_000
			let registry = { cache: npmRegistry(), since: Date.now() }
			const cached = () => {
				if (Date.now() - registry.since > REGISTRY_TTL) registry = { cache: npmRegistry(), since: Date.now() }
				return registry.cache
			}
			/** a load answers with the last board while one audit refreshes it: a full audit measured 6.7 s */
			let shown: string | undefined
			/** the release gate a button started: one at a time, its last result kept until the server stops */
			const release: GateState = {}
			const startGate = (ref: string | undefined) => {
				if (release.running) return
				const rows: GateRow[] = []
				Object.assign(release, { running: '0/?', error: undefined, rows, ref, startedAt: new Date() })
				void gate({ ref }, (row, done, total) => {
					rows.push(row)
					release.running = `${done}/${total}`
				})
					.catch((error: unknown) => (release.error = messageOf(error)))
					.finally(() => (release.running = undefined))
			}
			let refresh: Promise<string> | undefined
			const render = async () =>
				(shown = formatBoard(await audit(cached()), await gitAudit(), {
					scanning,
					scanError,
					scannedAt: scannedAt(),
					release,
				}))
			const refreshed = () => (refresh ??= render().finally(() => (refresh = undefined)))
			const server = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				/** Bun's default 10 s closed /board mid-audit (a cold npm cache measured 11 s), which the page read as "Failed to fetch"; 255 is Bun's max */
				idleTimeout: 255,
				routes: {
					'/': page,
					/** `?fresh` waits for the refresh; a plain load gets the last board at once, `x-stale` set while a newer one is coming */
					'/board': async (request) => {
						const next = refreshed()
						/** a stale answer leaves the refresh to `?fresh`; a failure no request awaits must not kill the server */
						next.catch(() => undefined)
						const stale = shown !== undefined && !new URL(request.url).searchParams.has('fresh')
						return new Response(stale ? shown : await next, {
							headers: { 'content-type': 'text/html', ...(stale && { 'x-stale': '1' }) },
						})
					},
					'/ci': {
						POST: async (request) => {
							if (!fromOwnPage(request)) return new Response('cross-site', { status: 403 })
							startGate(new URLSearchParams(await request.text()).get('ref')?.trim() || undefined)
							return Response.redirect(
								`${new URL(request.headers.get('referer') ?? '/', request.url).pathname}?tab=release`,
								303,
							)
						},
					},
					'/scan': {
						POST: async (request) => {
							if (!fromOwnPage(request)) return new Response('cross-site', { status: 403 })
							startScan(new URLSearchParams(await request.text()).getAll('repo'))
							return Response.redirect(request.headers.get('referer') ?? '/', 303)
						},
					},
				},
			})
			return `fleet dashboard: ${server.url.href}`
		},
	}),
})
