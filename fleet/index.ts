import { defineCommand, runCli } from '../cli/index.ts'
import { messageOf } from '../tren/repo.ts'
import { npmRegistry } from '../tren/versions.ts'
import { audit, formatText, holdsDetail } from './audit.ts'
import { ci } from './ci.ts'
import { doctor } from './doctor.ts'
import { formatGit, gitAudit } from './git.ts'
import { formatBoard } from './html.ts'
import page from './index.html'
import { lint, scan, scannedAt } from './lint.ts'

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
		returns: 'the holds, one per line',
		input: {},
		run: async () => holdsDetail(await audit()),
		text: ({ title, lines }) => [title, ...lines.map((line) => `  ${line.text}`)].join('\n'),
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
		summary: 'the dashboard, on a random localhost port; every load re-audits',
		input: {},
		run: () => {
			/** a release's age is judged in days, so npm answers a quarter hour old change nothing; a fresh fetch per load drew npm's 429s */
			const REGISTRY_TTL = 15 * 60_000
			let registry = { cache: npmRegistry(), since: Date.now() }
			const cached = () => {
				if (Date.now() - registry.since > REGISTRY_TTL) registry = { cache: npmRegistry(), since: Date.now() }
				return registry.cache
			}
			const server = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				/** Bun's default 10 s closed /board mid-audit (a cold npm cache measured 11 s), which the page read as "Failed to fetch"; 255 is Bun's max */
				idleTimeout: 255,
				routes: {
					'/': page,
					'/board': async () =>
						new Response(
							formatBoard(await audit(cached()), await gitAudit(), { scanning, scanError, scannedAt: scannedAt() }),
							{
								headers: { 'content-type': 'text/html' },
							},
						),
					'/scan': {
						POST: async (request) => {
							if (!fromOwnPage(request)) return new Response('cross-site', { status: 403 })
							startScan(new URLSearchParams(await request.text()).getAll('repo'))
							return Response.redirect(request.headers.get('referer') ?? '/', 303)
						},
					},
				},
			})
			return `fleet audit re-runs on every load: ${server.url.href}`
		},
	}),
})
