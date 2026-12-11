#!/usr/bin/env bun
import { runCli } from '../lib/cli/index.ts'
import chk from './chk.ts'
import ci from './ci.ts'
import clean from './clean.ts'
import comments from './comments.ts'
import compiler from './compiler.ts'
import doctor from './doctor.ts'
import fix from './fix.ts'
import reinstall from './reinstall.ts'
import update from './update.ts'

/** measured: the first release where `bunx bun@<version> check` and `fmt` both run, the builtins tren calls */
const BUN_FLOOR = '1.4.4'
if (Bun.semver.order(Bun.version, BUN_FLOOR) < 0) {
	console.error(`tren: needs Bun ≥${BUN_FLOOR}, have ${Bun.version}: bun upgrade`)
	process.exit(2)
}

await runCli('tren', { chk, ci, clean, comments, compiler, doctor, fix, reinstall, update })
