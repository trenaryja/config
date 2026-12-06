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

/**
 * what a `.gitattributes` marks `linguist-vendored` or `linguist-generated`, as paths from the repo `root`: code the repo doesn't own, so it is neither linted nor formatted
 * - git resolves the attributes, so its pattern rules hold exactly; files collapse to the highest folder holding nothing else (`dir/`), keeping the list short
 * - measured 0.1 s for portly's 25k tracked files
 * @param {string} directory
 */
export const unownedPaths = (directory) => {
	/** --show-toplevel would resolve symlinks (macOS /var -> /private/var), and paths under it would then never match the caller's */
	const top = spawnSync('git', ['rev-parse', '--show-cdup'], { cwd: directory, encoding: 'utf8' })
	if (top.status !== 0) return { root: directory, paths: [] }
	const root = resolve(directory, top.stdout.trim())
	/** from the root: check-attr reads stdin paths relative to cwd, so root-relative paths fed from a member folder never match */
	const git = (/** @type {string[]} */ args, input = '') =>
		spawnSync('git', args, { cwd: root, encoding: 'utf8', input, maxBuffer: 1 << 30 })
	const files = git(['ls-files', '-z']).stdout.split('\0').filter(Boolean)
	const triples = git(
		['check-attr', '-z', '--stdin', 'linguist-vendored', 'linguist-generated'],
		files.join('\0'),
	).stdout.split('\0')
	/** @type {Set<string>} */
	const unowned = new Set()
	for (let i = 0; i + 2 < triples.length; i += 3)
		if (['set', 'true'].includes(triples[i + 2] ?? '')) unowned.add(triples[i] ?? '')
	if (unowned.size === 0) return { root, paths: [] }
	const mixed = new Set(['.'])
	for (const file of files)
		if (!unowned.has(file)) for (let dir = dirname(file); !mixed.has(dir); dir = dirname(dir)) mixed.add(dir)
	/** @type {Set<string>} */
	const paths = new Set()
	for (const file of unowned) {
		let highest = file
		for (let dir = dirname(file); !mixed.has(dir); dir = dirname(dir)) highest = `${dir}/`
		paths.add(highest)
	}
	return { root, paths: [...paths] }
}
