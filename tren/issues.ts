import { z } from 'zod'
import { scan } from './comments.ts'
import type { Found } from './doctor.ts'
import { type Ctx, messageOf } from './repo.ts'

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
export const issueTriggerFindings = async ({ root }: Ctx) => {
	const todos = (await scan(root)).hits
		.filter((hit) => hit.rule === 'todo')
		.flatMap((hit) => {
			const { repo, number } = TRIGGER.exec(hit.text)?.groups ?? {}
			return repo && number ? { ...hit, repo, number } : []
		})
	if (!todos.length) return []
	const auth = await token()
	const found = await Promise.all(
		todos.map(async ({ file, line, text, repo, number }): Promise<Found | []> => {
			try {
				const closed = await closedAt(repo, number, auth)
				return closed
					? { path: file, line, message: `${repo}#${number} closed ${closed}, so this can go: ${text}` }
					: []
			} catch (error) {
				return { path: file, line, message: `names a trigger that couldn't be checked: ${messageOf(error)}` }
			}
		}),
	)
	return found.flat()
}
