import { defineCommand } from '../cli/index.ts'
import { diagnoseOffline, fixOffline, format, toJson } from './doctor.ts'
import { gitRoot } from './repo.ts'
import { eslint, eslintArgs, fmt, run } from './run.ts'

/** doctor's repairs first so eslint and fmt see them; fmt last so it has the final word on layout; fails only on eslint and fmt, since chk is the gate; unscoped, so outside a repo it still runs eslint and fmt */
export default defineCommand({
	summary: "doctor's offline repairs, then eslint --fix, then format",
	returns:
		'{ fixed, remaining, eslint, fmt } (paths doctor repaired, what it could not, and the exit codes), with eslint and fmt output on stderr',
	input: { args: eslintArgs },
	run: async ({ args }, { dataOnly }) => {
		const root = gitRoot(process.cwd())
		const fixed = root ? await fixOffline(root) : []
		const stdout = dataOnly ? 2 : 'inherit'
		const lintCode = await run(await eslint(['--fix', ...args]), undefined, stdout)
		const fmtCode = await run(await fmt(), undefined, stdout)
		const remaining = root ? (await diagnoseOffline(root)).filter((finding) => !finding.hold) : []
		return { fixed, remaining: remaining.map(toJson), eslint: lintCode, fmt: fmtCode }
	},
	text: ({ remaining }) => remaining.map(format).join('\n'),
	failed: (result) => Boolean(result.eslint || result.fmt),
})
