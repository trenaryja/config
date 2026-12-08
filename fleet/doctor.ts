import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { defineCommand } from '../lib/cli/index.ts'
import { messageOf } from '../lib/index.ts'
import {
	CHECKS,
	DETAILS,
	diagnose,
	failing,
	format,
	SELECT_INPUT,
	selectChecks,
	shown,
	toJson,
} from '../tren/doctor.ts'
import { npmRegistry } from '../tren/versions.ts'
import { eachRepo, findConsumers, GIT } from './discover.ts'

/** one repo that cannot be read is reported and fails the run, but never hides the others */
export const doctor = defineCommand({
	summary: "tren doctor's findings for the named repos, or every consumer",
	returns: '[{ root, findings, failing }], one per repo, as tren doctor --json prints it, failing when unreadable',
	input: {
		names: z.array(z.string()).default([]).meta({ positional: true, placeholder: 'repo|check' }),
		...SELECT_INPUT,
	},
	description: `A name that is a check selects it; any other names a repo under ${GIT}.\n\n${DETAILS}`,
	run: async ({ names, ...values }) => {
		const [named, repositories] = R.partition(names, (name) => R.isIncludedIn(name, CHECKS))
		const checks = selectChecks(named, values)
		const registry = npmRegistry()
		const results = await eachRepo(
			repositories.length > 0 ? repositories : await findConsumers(),
			async (repository) => {
				const root = resolve(GIT, repository)
				try {
					if (!existsSync(root))
						throw new Error(`${root} doesn't exist: name a repo under ${GIT} or pass an absolute path`)
					return { root, findings: await diagnose(root, { checks, registry }), unreadable: false }
				} catch (error) {
					console.error(`${repository}: ${messageOf(error)}`)
					return { root, findings: [], unreadable: true }
				}
			},
		)
		return results.map(({ root, findings, unreadable }) => ({
			root,
			findings: shown(findings, values.holds).map(toJson),
			failing: unreadable || failing(findings),
		}))
	},
	text: (results) =>
		results
			.filter(({ findings }) => findings.length > 0)
			.map(({ root, findings }) => [`\n${root}`, ...findings.map((finding) => `  ${format(finding)}`)].join('\n'))
			.join('\n'),
	failed: (results) => results.some((result) => result.failing),
})
