import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import * as R from 'remeda'
import self from '../package.json' with { type: 'json' }
import {
	captures,
	type Ctx,
	depsOf,
	findUp,
	jsonObject,
	type Manifest,
	readJson,
	readManifest,
	readText,
	within,
} from './repo.ts'

/** code and config only: kindle's epubs alone took 3.5s and name no package; a package.json naming one isn't usage */
const SOURCE =
	/(?:\.(?:[cm]?[jt]sx?|jsonc?|css|scss|html|vue|svelte|astro|ya?ml|toml|sh|mdx)|(?:^|\/)(?:Dockerfile|Makefile))$/

const quoted = (name: string) => new RegExp(String.raw`(['"])${RegExp.escape(name)}(?:/[^'"]*)?\1`)
const word = (name: string, flags = '') => new RegExp(String.raw`(?<![\w@/-])${RegExp.escape(name)}(?![\w-])`, flags)

const installed = async (from: string, dep: string) => {
	const path = findUp(from, `node_modules/${dep}/package.json`)
	return path ? { ...(await readManifest(path)), directory: dirname(path) } : undefined
}
type Installed = NonNullable<Awaited<ReturnType<typeof installed>>>

type Provided = { via: string; version?: string }

/** each package config's install brings in: the direct dependency it comes through, and its version */
const providedByConfig = async () => {
	const provided = new Map<string, Provided>()
	const visit = async (dep: string, from: string, via: string): Promise<void> => {
		if (provided.has(dep)) return
		provided.set(dep, { via })
		const install = await installed(from, dep)
		if (!install) return
		provided.set(dep, { via, version: install.version })
		await Promise.all(R.keys(install.dependencies).map((child) => visit(child, install.directory, via)))
	}
	await Promise.all(R.keys(self.dependencies).map((dep) => visit(dep, dirname(import.meta.dir), dep)))
	return provided
}

export const installedDeps = async (directory: string, names: readonly string[]) =>
	R.fromEntries(await Promise.all(names.map(async (name) => [name, await installed(directory, name)] as const)))

const ownTypes = (pkg: Manifest) =>
	Boolean(pkg.types ?? pkg.typings) || JSON.stringify(pkg.exports ?? {}).includes('"types"')

const bins = (dep: string, pkg: Installed) =>
	R.entries(typeof pkg.bin === 'string' ? { [dep.split('/').at(-1) ?? dep]: pkg.bin } : (pkg.bin ?? {})).map(
		([name, path]) => ({ name, path: join(pkg.directory, path) }),
	)

const typedPackage = (dep: string) => {
	const name = dep.slice('@types/'.length)
	return name.includes('__') ? `@${name.replace('__', '/')}` : name
}

const major = (version: string) => version.split('.', 1)[0]

/** DefinitelyTyped versions `@types/x` by x's major.minor, so another major describes another API */
export const typesMajorFindings = async ({ root }: Ctx, manifest: string, pkg: Manifest) => {
	const directory = join(root, dirname(manifest))
	const found = await Promise.all(
		R.keys(depsOf(pkg))
			.filter((dep) => dep.startsWith('@types/'))
			.map(async (dep) => {
				const target = typedPackage(dep)
				const [types, typed] = await Promise.all([installed(directory, dep), installed(directory, target)])
				if (!types?.version || !typed?.version || ownTypes(typed) || major(types.version) === major(typed.version))
					return []
				return {
					path: manifest,
					message: `${dep} ${types.version} describes ${target} ${major(types.version)}, but ${typed.version} is installed: declare the module locally and drop ${dep}`,
				}
			}),
	)
	return found.flat()
}

/** any quoted local path, not just import statements: plugin-react loads babel-plugin-react-compiler via `import.meta.resolve('#babelPreset')` */
const LOCAL_PATH = /['"]((?:\.\.?\/|#)[^'"\s]+)['"]/g
const PACKAGE_ROOT = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+\//

const resolved = (specifier: string, from: string) => {
	try {
		return [Bun.resolveSync(specifier, from)]
	} catch {
		return []
	}
}

const loadedText = (starts: readonly string[]) => {
	const seen = new Set(starts)
	const queue = [...seen]
	const texts: string[] = []
	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		const text = readFileSync(file, 'utf8')
		texts.push(text)
		const root = PACKAGE_ROOT.exec(file)?.[0] ?? dirname(file)
		for (const [, specifier = ''] of text.matchAll(LOCAL_PATH))
			for (const path of resolved(specifier, dirname(file))) {
				if (!path.startsWith(root) || seen.has(path)) continue
				seen.add(path)
				queue.push(path)
			}
	}
	return texts.join('\n')
}

const importedModules = (directory: string, haystack: string, dependent: string) =>
	R.unique(captures(haystack, new RegExp(`['"](${RegExp.escape(dependent)}(?:/[^'"]*)?)['"]`, 'g'))).flatMap(
		(specifier) => resolved(specifier, directory),
	)

/** a package preset named by `extends` (release-it, tsconfig) loads plugins the repo itself never names */
const extendedPresets = async (directory: string, text: string) =>
	Promise.all(
		R.unique(captures(text, /"extends":\s*"([^".][^"]*)"/g))
			.flatMap((specifier) => resolved(specifier, directory))
			.map((path) => readText(path)),
	)

type PeerEdge = { dependent: string; range: string }

type Context = {
	directory: string
	haystack: string
	declared: ReadonlySet<string>
	requiredPeerOf: Readonly<Record<string, readonly PeerEdge[]>>
	optionalPeerOf: Readonly<Record<string, readonly string[]>>
	installs: Readonly<Record<string, Installed | undefined>>
	provided: ReadonlyMap<string, Provided>
	/** bins the repo runs: drizzle-kit loads its driver (pg) from its bin, undeclared */
	runBins: readonly string[]
}

const peerConfigSatisfies = (peerOf: readonly PeerEdge[], provided: Provided | undefined) => {
	const version = provided?.version
	if (!provided || !version || peerOf.some(({ range }) => !Bun.semver.satisfies(version, range))) return
	return `is a peer of ${peerOf.map((edge) => edge.dependent).join(', ')} that @trenaryja/config already satisfies: ${version} through ${provided.via}`
}

const reason = async (dep: string, context: Context) => {
	const imported = quoted(dep).test(context.haystack)
	const provided = context.provided.get(dep)
	// config's own bins run from its install, so only an import needs a repo's own declaration
	if (provided?.via === dep) return imported ? undefined : 'ships with @trenaryja/config and nothing imports it'
	if (imported) return
	const peerOf = context.requiredPeerOf[dep]
	if (peerOf) return peerConfigSatisfies(peerOf, provided)
	const pkg = context.installs[dep]
	if (!pkg) return `is not installed; run bun install in ${context.directory}`
	if (dep.startsWith('@types/')) {
		const target = typedPackage(dep)
		const targetPkg = await installed(context.directory, target)
		if (targetPkg && ownTypes(targetPkg)) return `is a stub: ${target} ships its own types`
		// a declared target answers for itself; a global namespace (GeoJSON, NodeJS) shows up as a word, not an import
		if (context.declared.has(target) || word(target, 'i').test(context.haystack)) return
		return `types ${target}, which nothing uses`
	}
	if (bins(dep, pkg).some((bin) => word(bin.name).test(context.haystack))) return
	const dependents = context.optionalPeerOf[dep] ?? []
	const loaders = [
		...dependents.flatMap((dependent) => importedModules(context.directory, context.haystack, dependent)),
		...context.runBins,
	]
	if (loaders.length > 0 && quoted(dep).test(loadedText(loaders))) return
	return dependents.length > 0
		? `is an optional peer of ${dependents.join(', ')}, but nothing the repo imports or runs loads it`
		: 'nothing imports it, runs its bin, or loads it'
}

/** a published package's runtime imports live in its build output, which git ignores */
const buildOutput = async (packageDirectory: string, entries: readonly string[]) =>
	(
		await Promise.all(
			entries.map(async (entry) =>
				Array.fromAsync(new Bun.Glob(`${entry}/**/*.{js,mjs,cjs}`).scan({ cwd: packageDirectory, absolute: true })),
			),
		)
	)
		.flat()
		.map((path) => Bun.file(path).text())

const checkManifest = async (
	root: string,
	manifest: string,
	files: readonly { path: string; text: string }[],
	provided: ReadonlyMap<string, Provided>,
) => {
	const directory = dirname(manifest)
	const packageDirectory = join(root, directory)
	const raw = jsonObject.parse(await readJson(join(root, manifest)))
	const pkg = await readManifest(join(root, manifest))
	const versions = depsOf(pkg)
	/** turbo orders builds by workspace deps, imported or not; config's own dependencies are what it ships */
	const declared = R.keys(versions).filter(
		(dep) =>
			!versions[dep]?.startsWith('workspace:') && (pkg.name !== self.name || !Object.hasOwn(pkg.dependencies, dep)),
	)
	const installs = await installedDeps(packageDirectory, declared)
	const peerEdges = R.entries(installs).flatMap(([dependent, install]) =>
		install
			? R.entries(install.peerDependencies).map(([peer, range]) => ({
					dependent,
					peer,
					range,
					optional: Boolean(install.peerDependenciesMeta[peer]?.optional),
				}))
			: [],
	)
	const own = files.filter((file) => within(directory, file.path))
	const repoText = [
		...own.map((file) => file.text),
		// config kept in package.json (postcss, prettier) names packages too
		JSON.stringify(R.omit(raw, ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])),
		// JSX compiles to an import nobody writes
		own.some((file) => /\.[jt]sx$/.test(file.path)) ? "'react/jsx-runtime'" : '',
		// the React Compiler targeting 17 or 18 compiles to imports of its runtime polyfill
		own.some((file) => /react-?compiler/i.test(file.text) && /target:\s*['"]1[78]['"]/.test(file.text))
			? "'react-compiler-runtime'"
			: '',
		...(await Promise.all(await buildOutput(packageDirectory, pkg.files))),
	].join('\n')
	const haystack = [repoText, ...(await extendedPresets(packageDirectory, repoText))].join('\n')
	const context = {
		directory: packageDirectory,
		haystack,
		declared: new Set(declared),
		requiredPeerOf: R.groupBy(
			peerEdges.filter((edge) => !edge.optional),
			(edge) => edge.peer,
		),
		optionalPeerOf: R.mapValues(
			R.groupBy(
				peerEdges.filter((edge) => edge.optional),
				(edge) => edge.peer,
			),
			(edges) => edges.map((edge) => edge.dependent),
		),
		installs,
		provided,
		runBins: R.entries(installs).flatMap(([dep, install]) =>
			install
				? bins(dep, install)
						.filter((bin) => word(bin.name).test(haystack))
						.map((bin) => bin.path)
				: [],
		),
	}
	const findings = await Promise.all(
		declared.map(async (dep) => {
			const why = await reason(dep, context)
			return why ? { check: 'unused', path: manifest, message: `${dep} ${why}` } : undefined
		}),
	)
	return findings.filter((finding) => finding !== undefined)
}

export const unusedDeps = async ({ root, files: tracked, manifests }: Ctx) => {
	const files = await Promise.all(
		tracked
			.filter((path) => SOURCE.test(path) && basename(path) !== 'package.json')
			.map(async (path) => ({
				path,
				text: await readText(join(root, path)),
			})),
	)
	const provided = await providedByConfig()
	return (await Promise.all(manifests.map(async (manifest) => checkManifest(root, manifest, files, provided)))).flat()
}
