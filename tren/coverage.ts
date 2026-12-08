import { join, relative } from 'node:path'
import ts from 'typescript'
import type { Found } from './doctor.ts'
import { CODE, type Ctx } from './repo.ts'

/** a code file in no tsconfig's program is never type-checked: `**\/*` skips dot-dirs (`.storybook/`), and an exclude can catch more than it meant */
export const coverageFindings = ({ root, files }: Ctx) => {
	const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
	const covered = new Set(
		files
			.filter((file) => /(?:^|\/)tsconfig[\w.]*\.json$/.test(file))
			.flatMap((file) => {
				const path = join(root, file)
				return ts.getParsedCommandLineOfConfigFile(path, {}, host)?.fileNames ?? []
			})
			.map((path) => relative(root, path)),
	)
	return files
		.filter((file) => CODE.test(file) && !covered.has(file))
		.map((file): Found => ({
			path: file,
			message: 'no tsconfig checks this file: include it in one, or give its folder a tsconfig of its own',
		}))
}
