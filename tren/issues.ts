import { z } from 'zod'
import { todoTriggerFindings } from './comments.ts'
import type { Ctx } from './repo.ts'

/** a to-do that waits on an upstream issue names it in parentheses after the word, `(<owner>/<repo>#<number>)`; GitHub showing it closed fails the to-do */
export const TRIGGER = /\bTODO\((?<repo>[\w.-]+\/[\w.-]+)#(?<number>\d+)\)/

const issueSchema = z.object({ state: z.enum(['open', 'closed']), closed_at: z.string().nullable() })

/** `gh`'s login lifts GitHub's 60-an-hour anonymous limit to 5,000; without one, the anonymous limit applies */
const token = async () => {
	const env = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
	if (env) return env
	if (!Bun.which('gh')) return
	const proc = Bun.spawn(['gh', 'auth', 'token'], { stdout: 'pipe', stderr: 'ignore' })
	const out = (await proc.stdout.text()).trim()
	return (await proc.exited) === 0 && out ? out : undefined
}

const closedAt = async (repo: string, number: string, auth: string | undefined) => {
	const res = await fetch(`https://api.github.com/repos/${repo}/issues/${number}`, {
		headers: { accept: 'application/vnd.github+json', ...(auth && { authorization: `Bearer ${auth}` }) },
	})
	if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo}#${number}`)
	const issue = issueSchema.parse(await res.json())
	return issue.state === 'closed' ? (issue.closed_at?.slice(0, 10) ?? 'an unknown date') : undefined
}

/** a to-do whose upstream issue closed fails where it sits */
export const issueTriggerFindings = ({ root }: Ctx) => {
	/** asked only once a to-do names an issue: most repos name none */
	let auth: Promise<string | undefined> | undefined
	return todoTriggerFindings(root, TRIGGER, async ({ repo = '', number = '' }) => {
		auth ??= token()
		const closed = await closedAt(repo, number, await auth)
		return closed && `${repo}#${number} closed ${closed}`
	})
}
