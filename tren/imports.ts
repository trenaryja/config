import { dirname, join } from 'node:path'
import ts from 'typescript'
import { z } from 'zod'
import type { Found } from './doctor.ts'
import { CODE, type Ctx, findUp, readJson, readText } from './repo.ts'

const BARE = /^(?![./#]|[a-z]+:)/

const moduleType = z.object({ type: z.string().optional() })

/** a CommonJS entry's `module.exports` is its default, so only an ES module can lack one */
const isEsm = async (file: string) => {
	if (file.endsWith('.mjs')) return true
	if (!file.endsWith('.js')) return false
	const manifest = findUp(dirname(file), 'package.json')
	return (
		manifest !== undefined && moduleType.safeParse(await readJson(manifest).catch(() => null)).data?.type === 'module'
	)
}

const transpiler = new Bun.Transpiler({ loader: 'js' })

/**
 * a default import of a package whose ES module entry exports no default: it type-checks against interop or stale types and throws at runtime
 * - measured 2026-12: web-push 4 went ESM with named exports only, while @types/web-push 3 still declared `export =`, so `import webpush from 'web-push'` passed tsc and lint
 */
export const defaultImportFindings = async ({ root, files }: Ctx) =>
	(
		await Promise.all(
			files
				.filter((file) => CODE.test(file) && !file.endsWith('.d.ts'))
				.map(async (file) => {
					const source = ts.createSourceFile(file, await readText(join(root, file)), ts.ScriptTarget.Latest)
					const imports = source.statements.filter(
						(statement): statement is ts.ImportDeclaration & { moduleSpecifier: ts.StringLiteral } =>
							ts.isImportDeclaration(statement) &&
							Boolean(statement.importClause?.name) &&
							statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
							ts.isStringLiteral(statement.moduleSpecifier) &&
							BARE.test(statement.moduleSpecifier.text),
					)
					const found = await Promise.all(
						imports.map(async (statement): Promise<Found | []> => {
							const specifier = statement.moduleSpecifier.text
							let entry: string
							try {
								entry = Bun.resolveSync(specifier, join(root, dirname(file)))
							} catch {
								return []
							}
							if (!entry.includes('/node_modules/') || !(await isEsm(entry))) return []
							if (transpiler.scan(await readText(entry)).exports.includes('default')) return []
							return {
								path: file,
								line: source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1,
								message: `${specifier} is an ES module with no default export: import its named exports`,
							}
						}),
					)
					return found.flat()
				}),
		)
	).flat()
