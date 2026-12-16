import { transformSync } from '@babel/core'
import reactCompiler, { type CompilerPipelineValue, type Logger } from 'babel-plugin-react-compiler'
import { dirname, join, relative, resolve } from 'node:path'
import * as R from 'remeda'
import ts from 'typescript'
import { z } from 'zod'
import { defineCommand, Refusal } from '../lib/cli/index.ts'
import {
	bunIn,
	captures,
	type Ctx,
	depsOf,
	editText,
	type Fix,
	gitRoot,
	type Manifest,
	readText,
	trackedFiles,
} from './repo.ts'
import { repoRoot } from './run.ts'

const propertyNamed = (object: ts.ObjectLiteralExpression, name: string) =>
	object.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText() === name)

const unwrap = (node: ts.Expression): ts.Expression =>
	ts.isSatisfiesExpression(node) || ts.isAsExpression(node) || ts.isParenthesizedExpression(node)
		? unwrap(node.expression)
		: node

const exportedObject = (source: ts.SourceFile) => {
	const exported = source.statements.find(ts.isExportAssignment)?.expression
	if (!exported) return
	const value = unwrap(exported)
	if (ts.isObjectLiteralExpression(value)) return value
	if (!ts.isIdentifier(value)) return
	const initializer = source.statements
		.filter(ts.isVariableStatement)
		.flatMap((statement) => statement.declarationList.declarations)
		.find((declaration) => declaration.name.getText() === value.text)?.initializer
	const object = initializer && unwrap(initializer)
	return object && ts.isObjectLiteralExpression(object) ? object : undefined
}

const NEXT_SETTINGS = [
	{
		key: 'agentRules',
		value: 'false',
		note: 'next dev otherwise writes AGENTS.md at the root whenever an agent runs it',
	},
	{ key: 'reactCompiler', value: 'true' },
	{ key: 'turbopackRustReactCompiler', value: 'true', parent: 'experimental' },
] as const

const missingNextSettings = (config: string) =>
	NEXT_SETTINGS.filter(({ key, value }) => !new RegExp(String.raw`${key}:\s*${value}`).test(config)).map(
		(setting) => `next without ${'parent' in setting ? `${setting.parent}.` : ''}${setting.key}: ${setting.value}`,
	)

/** the text a fix would leave; unchanged for a config shape it cannot edit, such as `export default wrap({...})` */
const nextConfigEdit = (path: string, text: string) => {
	const config = exportedObject(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true))
	if (!config) return text
	const experimental = propertyNamed(config, 'experimental')
	const experimentalObject =
		experimental && ts.isPropertyAssignment(experimental) && ts.isObjectLiteralExpression(experimental.initializer)
			? experimental.initializer
			: undefined
	const added: string[] = []
	const edits = NEXT_SETTINGS.flatMap((setting) => {
		const { key, value } = setting
		const parent = 'parent' in setting
		const target = parent ? experimentalObject : config
		const property = target && propertyNamed(target, key)
		if (property)
			return ts.isPropertyAssignment(property) && property.initializer.getText() !== value
				? { at: property.initializer.getStart(), end: property.initializer.getEnd(), insert: value }
				: []
		if (!parent) added.push(...('note' in setting ? [`// ${setting.note}`] : []), `${key}: ${value},`)
		else if (experimentalObject) {
			const at = experimentalObject.getStart() + 1
			return { at, end: at, insert: ` ${key}: ${value},` }
		} else if (!experimental) added.push(`${setting.parent}: { ${key}: ${value} },`)
		return []
	})
	const start = config.getStart() + 1
	const topLevel = `${added.map((line) => `\n\t${line}`).join('')}${config.properties.length === 0 && added.length > 0 ? '\n' : ''}`
	return R.sortBy([...edits, { at: start, end: start, insert: topLevel }], [(edit) => edit.at, 'desc']).reduce(
		(result, { at, end, insert }) => `${result.slice(0, at)}${insert}${result.slice(end)}`,
		text,
	)
}

/** ui's vite config pulls its compiler from build-shared.ts */
const configText = async (root: string, path: string | undefined) => {
	if (!path) return ''
	const read = (file: string) => readText(join(root, file))
	const text = await read(path)
	const imports = captures(text, /from\s+['"](\.{1,2}\/[^'"]+)['"]/g).map((specifier) => join(dirname(path), specifier))
	return [text, ...(await Promise.all(imports.map(read)))].join('\n')
}

/** Where React Compiler would run: Next compiles it in Rust; vite or tsdown through the babel plugin their config names. Ink and Raycast build without a compiler hook (Bun.build, ray build), so none */
const compilerSetup = async (
	{ root, files }: Pick<Ctx, 'root' | 'files'>,
	manifest: string,
	deps: ReturnType<typeof depsOf>,
) => {
	const directory = dirname(manifest)
	const configIn = (pattern: RegExp) => files.find((file) => dirname(file) === directory && pattern.test(file))
	if (deps.next) return { bundler: 'next', path: configIn(/next\.config\.[cm]?[jt]s$/) } as const
	const bundler = deps.vite ? 'vite' : deps.tsdown ? 'tsdown' : undefined
	if (!bundler) return
	const config = await configText(root, configIn(new RegExp(String.raw`${bundler}\.config\.[cm]?[jt]s$`)))
	return { bundler, compiles: /reactCompiler|react-compiler/.test(config) } as const
}

/** whether the package's build runs React Compiler, so its dropped caches cost renders; tren chk gates `tren compiler` on it */
export const usesReactCompiler = async (ctx: Pick<Ctx, 'root' | 'files'>, manifest: string, pkg: Manifest) => {
	const deps = depsOf(pkg)
	if (!deps.react) return false
	const setup = await compilerSetup(ctx, manifest, deps)
	return setup?.bundler === 'next' || Boolean(setup?.compiles)
}

export const compilerFindings = async ({ root, files }: Ctx, manifest: string, pkg: Manifest) => {
	const deps = depsOf(pkg)
	if (!deps.react) return []
	const finding = (message: string, fix?: Fix, path = manifest) => ({ path, message, fix })
	const setup = await compilerSetup({ root, files }, manifest, deps)
	if (!setup) return []
	if (setup.bundler === 'next') {
		const { path } = setup
		const text = path ? await readText(join(root, path)) : ''
		const fix =
			path && nextConfigEdit(path, text) !== text
				? editText(root, path, (current) => nextConfigEdit(path, current))
				: undefined
		return [
			...missingNextSettings(await configText(root, path)).map((message) => finding(message, fix, path)),
			...(deps['babel-plugin-react-compiler']
				? [
						finding(
							"declares babel-plugin-react-compiler, which Next's Rust compiler replaces",
							bunIn(root, manifest, 'remove', 'babel-plugin-react-compiler'),
						),
					]
				: []),
		]
	}
	return setup.compiles ? [] : [finding(`${setup.bundler} without the React Compiler`)]
}

type ReactiveStatement = Extract<CompilerPipelineValue, { kind: 'reactive' }>['value']['body'][number]
type PrunedScope = Extract<ReactiveStatement, { kind: 'pruned-scope' }>

const SOURCE = /\.[cm]?tsx?$/
const isPrunedScope = (node: unknown): node is PrunedScope => R.isPlainObject(node) && node.kind === 'pruned-scope'

/** The reactive IR is a graph of plain objects, Maps and Sets; `seen` breaks its cycles */
const collectPruned = (node: unknown, found: PrunedScope[], seen = new Set<unknown>()): PrunedScope[] => {
	if (typeof node !== 'object' || node === null || seen.has(node)) return found
	seen.add(node)
	if (isPrunedScope(node)) found.push(node)
	const children =
		node instanceof Map || node instanceof Set ? node.values().toArray() : Array.isArray(node) ? node : R.values(node)
	for (const child of children) collectPruned(child, found, seen)
	return found
}

/**
 * The passes that turn a scope into a `pruned-scope`, and what each costs; the log names each pass
 * - `PruneUnusedScopes` is absent: it prunes scopes with nothing of their own to cache, so nothing is lost
 */
const DROPPED_BY = {
	FlattenScopesWithHooksOrUseHIR: {
		reason: 'spans a hook or use()',
		fix: 'a value built before a hook and passed to a function, spread or method-called after it (a `...rest` object, an object literal, a ternary holding `use()`): call every hook and `use()` first, then derive; use `if` statements around `use()`',
	},
	FlattenReactiveLoopsHIR: {
		reason: 'inside a loop',
		fix: 'a loop cannot hold a cache: render each item through its own component, which memoizes on its props',
	},
	PruneAlwaysInvalidatingScopes: {
		reason: 'depends on a value that changes every render',
		fix: 'an object, array or function built during render and left unmemoized feeds it: hoist that value out of the component, or derive it inside the scope that uses it',
	},
} as const
const isDroppingPass = (name: string): name is keyof typeof DROPPED_BY => Object.hasOwn(DROPPED_BY, name)

/** the compiler's defaults (`target: '19'`, `compilationMode: 'infer'`) match every repo tren checks; `target` changes the runtime import, not which caches it drops */
const droppedIn = (file: string, source: string) => {
	/** Last reactive IR per function: the passes log in order, the final one is what codegen reads */
	const finalIr = new Map<unknown, unknown>()
	/** The scope object survives from HIR into the reactive IR, so it keys the pass that first pruned it */
	const prunedBy = new Map<PrunedScope['scope'], keyof typeof DROPPED_BY>()
	transformSync(source, {
		filename: file,
		babelrc: false,
		configFile: false,
		code: false,
		parserOpts: { plugins: file.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'] },
		plugins: [
			[
				reactCompiler,
				{
					logger: {
						logEvent: () => undefined,
						debugLogIRs: (entry) => {
							if (entry.kind === 'reactive') finalIr.set(entry.value.loc, entry.value.body)
							const { name } = entry
							if (isDroppingPass(name) && 'value' in entry)
								for (const { scope } of collectPruned(entry.value, []))
									if (!prunedBy.has(scope)) prunedBy.set(scope, name)
						},
					} satisfies Logger,
				},
			],
		],
	})
	return finalIr
		.values()
		.flatMap((body) =>
			collectPruned(body, []).flatMap(({ scope }) => {
				const pass = prunedBy.get(scope)
				/** a scope whose outputs were all dropped as unused later (a setState during render, an `await`) has nothing to cache */
				if (!pass || scope.declarations.size + scope.reassignments.size === 0) return []
				const names = scope.declarations
					.values()
					.map((x) => x.identifier.name?.value)
					.filter((name): name is string => name !== undefined && !/^t\d+$/.test(name))
					.toArray()
				const lines = typeof scope.loc === 'symbol' ? '?' : `${scope.loc.start.line}-${scope.loc.end.line}`
				return { at: `${file}:${lines}`, pass, values: names }
			}),
		)
		.toArray()
}

const finding = z.object({
	at: z.string(),
	pass: z.enum(R.mapValues(DROPPED_BY, (_value, pass) => pass)),
	values: z.array(z.string()),
})
type Finding = z.infer<typeof finding>

const cacheSchema = z.object({
	salt: z.string(),
	files: z.record(z.string(), z.object({ hash: z.string(), findings: z.array(finding) })),
})

/** The compiler reads one file at a time: a file's findings hold while it, this module and the compiler are unchanged */
const salt = async () =>
	String(
		Bun.hash(
			(
				await Promise.all(
					[import.meta.path, Bun.resolveSync('babel-plugin-react-compiler/package.json', import.meta.dir)].map((path) =>
						Bun.file(path).text(),
					),
				)
			).join('\0'),
		),
	)

export const droppedCaches = async (root: string, files: readonly string[]) => {
	const cachePath = join(root, 'node_modules/.cache/tren-compiler.json')
	const currentSalt = await salt()
	const cached = cacheSchema.safeParse(
		await Bun.file(cachePath)
			.json()
			.catch(() => null),
	).data
	const previous = cached?.salt === currentSalt ? cached.files : {}
	const reported: typeof previous = {}
	for (const file of files) {
		const source = await Bun.file(join(root, file)).text()
		const hash = String(Bun.hash(source))
		const hit = previous[file]
		reported[file] = hit?.hash === hash ? hit : { hash, findings: droppedIn(file, source) }
	}
	await Bun.write(cachePath, JSON.stringify({ salt: currentSalt, files: { ...previous, ...reported } }))
	return files.flatMap((file) => reported[file]?.findings ?? [])
}

/** one line per finding, then each fix once, for the passes that dropped them */
const report = (findings: readonly Finding[]) =>
	findings.length === 0
		? ''
		: [
				...findings.map(
					({ at, pass, values }) =>
						`${at} dropped (${DROPPED_BY[pass].reason}): ${values.join(', ') || 'temporaries only'}`,
				),
				'',
				...R.unique(findings.map((x) => x.pass)).map(
					(pass) => `${DROPPED_BY[pass].reason}, usually ${DROPPED_BY[pass].fix}`,
				),
				'',
				'Each dropped cache recomputes its values every render.',
			].join('\n')

/**
 * Where React Compiler builds a memo cache, then drops it, so its values recompute every render
 * - Only the compiler's own IR shows this: eslint-plugin-react-hooks reports where the compiler bails out (`react-hooks/todo`), not caches it prunes
 * - Reads the compiler's debug IR (`debugLogIRs`, `pruned-scope`), which is internal and can move in any compiler release
 * - Drop this verb once eslint-plugin-react-hooks reports pruned scopes
 */
export default defineCommand({
	summary: 'where React Compiler drops a memo cache it built; fails on any',
	returns: '[{ at, pass, values }]',
	input: {
		files: z
			.array(z.string())
			.default([])
			.meta({ positional: true, placeholder: 'file' })
			.describe('files to check (default: every tracked .ts/.tsx file but .d.ts)'),
	},
	run: async ({ files }) => {
		const root = repoRoot()
		const targets =
			files.length > 0
				? files.map((file) => {
						const absolute = resolve(file)
						if (!SOURCE.test(file) || gitRoot(dirname(absolute)) !== root)
							throw new Refusal(
								'invalid_input',
								`${file} is not a .ts or .tsx file in this repository`,
								'pass source files inside it',
							)
						return relative(root, absolute)
					})
				: trackedFiles(root).filter((file) => SOURCE.test(file) && !file.endsWith('.d.ts'))
		return droppedCaches(
			root,
			R.sort(targets, (a, b) => a.localeCompare(b)),
		)
	},
	text: report,
	failed: (findings) => findings.length > 0,
})
