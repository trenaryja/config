import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * the ignore files git reads for `directory`, in git's order: info/exclude, then each of `names` from the repo root down; `base` is the folder its patterns are relative to
 * @param {string} directory
 * @param {readonly string[]} names
 */
export const ignoreFiles = (directory, names) => {
	const { status, stdout } = spawnSync('git', ['rev-parse', '--show-toplevel', '--git-path', 'info/exclude'], {
		cwd: directory,
		encoding: 'utf8',
	})
	if (status !== 0) return []
	const [root = '', exclude = ''] = stdout.trim().split('\n', 2)
	/** @type {string[]} */
	const dirs = []
	for (let dir = realpathSync(directory); ; dir = dirname(dir)) {
		dirs.unshift(dir)
		if (dir === root || dir === dirname(dir)) break
	}
	return [
		{ path: resolve(directory, exclude), base: root },
		...dirs.flatMap((dir) => names.map((name) => ({ path: join(dir, name), base: dir }))),
	].filter((file) => existsSync(file.path))
}
