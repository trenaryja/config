import * as R from 'remeda'
import {
	candidatesDetail,
	CANONICAL,
	cleanCount,
	holdsDetail,
	isClean,
	type Kind,
	KINDS,
	type Row,
	scheduledDetail,
	waitingDetail,
} from './audit.ts'
import { type GateRow, MARK, refLabel } from './ci.ts'
import { byStatus, GIT_TABLE, type RepositoryGit, totals } from './git.ts'
import { escape, modal, renderTable } from './table.ts'

const stat = (title: string, value: string | number, tone: string) =>
	`<div class="stat bg-base-100 rounded-box shadow-md p-4"><div class="stat-title">${title}</div><div class="stat-value text-3xl sm:text-4xl ${tone}">${value}</div></div>`

const detailStat = (title: string, detail: Parameters<typeof modal>[0], tone: string) =>
	stat(
		title,
		modal({ ...detail, button: `btn-ghost btn-lg text-3xl sm:text-4xl ${tone} px-0` }, String(detail.lines.length)),
		tone,
	)

/** the release gate the dashboard's button runs; rows fill in as repos finish */
export type GateState = { running?: string; error?: string; rows?: GateRow[]; ref?: string; startedAt?: Date }

const GATE_TONE: Record<GateRow['status'], string> = {
	ok: 'badge-success',
	hold: 'badge-info',
	fail: 'badge-error',
	error: 'badge-warning',
}

const releasePanel = ({ running, error, rows = [], ref, startedAt }: GateState) => {
	const counts = R.countBy(rows, (row) => row.status)
	return `<form method="post" action="/ci" class="flex flex-wrap items-center gap-2">
<input name="ref" class="input input-sm w-56" placeholder="branch to test, else HEAD" value="${escape(ref ?? '')}" ${running ? 'disabled' : ''}>
<button class="btn btn-sm btn-primary" ${running ? 'disabled' : ''} title="bun fleet ci${ref ? ` --ref ${escape(ref)}` : ''}">${running ? `<span class="loading loading-spinner loading-xs"></span>gating ${running}` : 'run release gate'}</button>
<span class="text-sm text-base-content/60">${startedAt ? `started ${startedAt.toLocaleString()}` : 'not run since the dashboard started'}</span>
${error ? `<span class="badge badge-error badge-soft">gate failed: ${escape(error)}</span>` : ''}</form>
<div class="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3">${R.keys(MARK)
		.map((status) => stat(status, counts[status] ?? 0, GATE_TONE[status].replace('badge-', 'text-')))
		.join('')}</div>
${
	rows.length
		? `<ul class="card bg-base-100 border border-base-content/10 shadow-md mt-3 divide-y divide-base-content/10">${R.sortBy(
				rows,
				(row) => row.repo,
			)
				.map(
					(row) =>
						`<li class="flex flex-wrap items-center gap-2 p-2"><span class="badge badge-soft ${GATE_TONE[row.status]}">${row.status}</span><span class="font-mono grow">${escape(row.repo)}<span class="text-base-content/50">${escape(refLabel(row))}</span></span>${row.tail ? modal({ title: row.repo, lines: row.log ? [{ text: `whole output: ${row.log}`, tone: 'text-base-content/60' }] : [], raw: row.tail }, 'output') : ''}</li>`,
				)
				.join('')}</ul>`
		: ''
}`
}

/** the board's markup; the shell page fetches it, so the bundle never needs the data */
export const formatBoard = (
	rows: readonly Row[],
	gitRows: readonly RepositoryGit[],
	{
		scanning,
		scanError,
		scannedAt,
		release = {},
	}: { scanning?: string; scanError?: string; scannedAt?: Date; release?: GateState } = {},
) => {
	const { unpushed, unlinked, clean } = totals(gitRows)
	const offCount = (kind: Kind) => rows.filter((row) => !isClean(row.cells[kind])).length
	const stale = R.unique(rows.flatMap((row) => row.cells.lint?.rescan ?? []))
	return `<header class="flex flex-wrap items-center gap-3"><h1 class="grow text-2xl font-bold">fleet</h1>
<span class="text-sm text-base-content/60">${scannedAt ? `linted ${scannedAt.toLocaleString()}` : 'never linted'}</span>
${scanError ? `<span class="badge badge-error badge-soft" title="${escape(scanError)}">scan failed: ${escape(scanError)}</span>` : ''}<form method="post" action="/scan"><button class="btn btn-sm btn-primary" ${scanning ? 'disabled' : ''}>${scanning ? `<span class="loading loading-spinner loading-xs"></span>linting ${scanning}` : 'lint fleet'}</button></form>${stale.length ? `<form method="post" action="/scan">${stale.map((repo) => `<input type="hidden" name="repo" value="${escape(repo)}">`).join('')}<button class="btn btn-sm btn-soft btn-primary" ${scanning ? 'disabled' : ''}>lint ${stale.length} stale</button></form>` : ''}</header>
<div role="tablist" class="tabs tabs-lift">
<input type="radio" name="board" role="tab" class="tab" aria-label="canonical" checked>
<div role="tabpanel" class="tab-content bg-base-200 border-base-300 rounded-box p-3 sm:p-4">
<div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
${stat('canonical', `${cleanCount(rows)}/${rows.length}`, 'text-success')}${detailStat('holds', holdsDetail(rows), 'text-info')}${detailStat('config candidates', candidatesDetail(rows), 'text-warning')}${detailStat('scheduled', scheduledDetail(rows), 'text-base-content/60')}${detailStat('waiting', waitingDetail(rows), 'text-base-content/60')}${KINDS.map((kind) => stat(`${kind} off`, offCount(kind), 'text-warning')).join('')}</div>
${renderTable(CANONICAL, rows)}</div>
<input type="radio" name="board" role="tab" class="tab" aria-label="git">
<div role="tabpanel" class="tab-content bg-base-200 border-base-300 rounded-box p-3 sm:p-4"><div class="grid grid-cols-3 gap-3">
${stat('unpushed', unpushed, 'text-warning')}${stat('unlinked', unlinked, 'text-error')}${stat('clean', `${clean}/${gitRows.length}`, 'text-success')}</div>
${renderTable(GIT_TABLE, byStatus(gitRows))}</div>
<input type="radio" name="board" role="tab" class="tab" aria-label="release">
<div role="tabpanel" class="tab-content bg-base-200 border-base-300 rounded-box p-3 sm:p-4">${releasePanel(release)}</div>
</div>`
}
