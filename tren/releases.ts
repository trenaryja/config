import { join } from 'node:path'
import { todoTriggerFindings } from './comments.ts'
import { type Ctx, depsOf, findUp, readManifest } from './repo.ts'

/**
 * unicorn's expiring-todo-comments reads `[<pkg>@>version]` against the consumer's package.json alone, so it skips two triggers in silence:
 * - a package config brings, which the repo must not declare (doctor's `unused` refuses it), e.g. `[@types/bun@>1.4.5]`
 * - the Bun runtime, `[engine:bun@>1.4.5]`, since unicorn knows only `engine:node`
 */
export const TRIGGER =
	/[[,]\s*(?<name>engine:bun|(?:@[\w.-]+\/)?[\w.-]+)@(?<condition>>=?)(?<version>\d[\w.+-]*)\s*[\],]/

export const releaseTriggerFindings = async ({ root, manifests }: Ctx) => {
	const declared = new Set(
		(
			await Promise.all(manifests.map(async (path) => Object.keys(depsOf(await readManifest(join(root, path))))))
		).flat(),
	)
	return todoTriggerFindings(root, TRIGGER, async ({ name = '', condition = '', version = '' }) => {
		/** unicorn reports a declared one */
		if (declared.has(name)) return
		const manifest = name === 'engine:bun' ? undefined : findUp(root, `node_modules/${name}/package.json`)
		const installed = name === 'engine:bun' ? Bun.version : manifest && (await readManifest(manifest)).version
		if (!installed) throw new Error(`${name} is neither declared nor installed, so nothing ever fires it`)
		if (Bun.semver.satisfies(installed, `${condition}${version}`))
			return `${name === 'engine:bun' ? 'Bun' : name} is ${installed}`
	})
}
