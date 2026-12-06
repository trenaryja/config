import * as clack from '@clack/prompts'
import { parseArgs } from 'node:util'
import * as R from 'remeda'
import { z } from 'zod'
import { columnLines } from './columns.ts'
import { type Command, invalidInput, metaOf, Refusal } from './command.ts'

export {
	defineCommand,
	Refusal,
	type Choices,
	type Command,
	type Context,
	type RefusalCode,
	type Result,
} from './command.ts'

/** Commands by name; a nested record is a group, named before its commands: `fleet lint scan` */
export type Commands = { readonly [name: string]: Command | Commands }

const isCommand = (entry: Command | Commands): entry is Command => typeof entry.run === 'function'

const EXIT_CODES = 'exit codes: 0 ok · 1 failed · 2 refused (a bad flag, missing input, or the command declined it)'

/** Every command takes `--json`: its data instead of its text */
const inputOf = ({ input, returns = 'the result' }: Command) => ({
	...input,
	json: z.boolean().optional().describe(`print ${returns} as JSON instead of text`),
})

const fieldsOf = (command: Command) => {
	const input: Command['input'] = inputOf(command)
	const { choices = {} } = command
	const { properties = {}, required = [] } = z.toJSONSchema(z.object(input), { io: 'input', unrepresentable: 'any' })
	return R.entries(input).map(([key, schema]) => {
		const json = properties[key]
		const shape = typeof json === 'object' ? json : {}
		const list = shape.type === 'array'
		const item = list && typeof shape.items === 'object' && !Array.isArray(shape.items) ? shape.items : shape
		return {
			key,
			flag: key.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
			schema,
			meta: metaOf(schema),
			loader: choices[key],
			required: required.includes(key),
			list,
			kind:
				item.type === 'boolean'
					? ('boolean' as const)
					: item.type === 'number' || item.type === 'integer'
						? ('number' as const)
						: ('string' as const),
			choices: item.enum?.filter(R.isString),
			default: shape.default,
			description: shape.description ?? '',
		}
	})
}
type Field = ReturnType<typeof fieldsOf>[number]

const nameOf = (field: Field) =>
	field.meta.positional ? `<${field.meta.placeholder ?? field.flag}>` : `--${field.flag}`

const synopsisOf = (field: Field) => {
	const value = field.choices?.join('|') ?? `<${field.meta.placeholder ?? field.flag}>`
	const shown = [
		field.meta.positional ? value : `--${field.flag}${field.kind === 'boolean' ? '' : ` ${value}`}`,
		field.list ? '...' : '',
		typeof field.default === 'string' || typeof field.default === 'number' ? `=${field.default}` : '',
		field.meta.env ? ` or $${field.meta.env}` : '',
	].join('')
	return field.required ? shown : `[${shown}]`
}

/** Number('') is 0, so a blank never reaches it */
const typed = (field: Field, word: string) => (field.kind === 'number' ? (word.trim() ? Number(word) : NaN) : word)

const misuse = (message: string, repair: string) => new Refusal('invalid_input', message, repair)

/** argv as the raw input `run` validates: flags by name, operands under the positional field, an absent flag filled from its env var */
const rawOf = (argv: readonly string[], fields: readonly Field[]) => {
	const options = Object.fromEntries(
		fields
			.filter((field) => !field.meta.positional)
			.map((field) => [field.flag, { type: field.kind === 'boolean' ? 'boolean' : 'string', multiple: true }] as const),
	)
	/** Node quotes the offending token, and a value can be a secret -> name its position only */
	const position = (bad: (word: string) => boolean) => argv.findIndex(bad) + 1
	const parsed = (() => {
		try {
			return parseArgs({ args: [...argv], options, allowPositionals: true, strict: true })
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_PARSE_ARGS_UNKNOWN_OPTION')
				throw misuse(error instanceof Error ? error.message : String(error), 'fix that flag')
			const unknown = position(
				(word) => word.startsWith('-') && !Object.hasOwn(options, word.replace(/^--?/, '').split('=', 1)[0] ?? ''),
			)
			throw misuse(`argument ${unknown} is no flag of this command`, "a value starting with '-' goes as --flag=value")
		}
	})()
	const operand = fields.find((field) => field.meta.positional)
	if (!operand && parsed.positionals.length > 0)
		throw misuse(
			`argument ${position((word) => word === parsed.positionals[0])} is no flag`,
			'every input is named: --<flag> <value>',
		)
	const raw: Record<string, unknown> = {}
	for (const field of fields) {
		const given = field === operand ? parsed.positionals : parsed.values[field.flag]
		if (field.kind === 'boolean') {
			if (Array.isArray(given) && given.length > 0) raw[field.key] = true
			continue
		}
		const words = Array.isArray(given) ? given.filter(R.isString) : []
		if (words.includes('')) throw misuse(`${nameOf(field)} needs a value`, `give it one: ${synopsisOf(field)}`)
		const env = field.meta.env && process.env[field.meta.env]
		const all = words.length > 0 || !env ? words : [env]
		if (all.length === 0) continue
		if (!field.list && all.length > 1) throw misuse(`${nameOf(field)} given ${all.length} times`, 'give one')
		const values = all.map((word) => typed(field, word))
		raw[field.key] = field.list ? values : values[0]
	}
	return raw
}

const enabled = (value?: string) =>
	Boolean(value?.trim()) && !['0', 'false'].includes(value?.trim().toLowerCase() ?? '')

/** As trpc-cli 0.17.1 `isAgent` detects one: an agent can't answer a prompt, so it gets the refusal naming the flag */
const codingAgent = ({ env } = process) =>
	[env.CLAUDECODE, env.CODEX_CI, env.CODEX_THREAD_ID].some(enabled) ||
	(enabled(env.OPENCODE_RUN_ID) && env.OPENCODE_PROCESS_ROLE === 'worker')

/** Both ends on a terminal, so a human can answer and the prompt can't land in a pipe */
const interactive = () => process.stdin.isTTY && process.stdout.isTTY && !codingAgent()

const ask = async (field: Field, given: Readonly<Record<string, unknown>>) => {
	const message = synopsisOf({ ...field, required: true })
	const options = field.loader ? await field.loader(given) : field.choices?.map((value) => ({ value, label: value }))
	const wrap = (value: unknown) => (field.list ? [value] : value)
	const validate = (text?: string) => {
		if (!text) return 'required'
		const result = field.schema.safeParse(wrap(typed(field, text)))
		return result.success ? undefined : result.error.issues[0]?.message
	}
	const answer = options
		? await clack.select({ message, options: [...options] })
		: await (field.meta.env ? clack.password : clack.text)({ message, validate })
	if (clack.isCancel(answer)) throw misuse('cancelled', 'run it again, or give every flag')
	return wrap(typed(field, answer))
}

const helpOf = (usage: string, command: Command, fields: readonly Field[]) =>
	[
		`usage: ${usage}`,
		`\n${command.summary}\n`,
		...columnLines(
			fields.map((field) => [synopsisOf({ ...field, required: true }), field.description]),
			'  ',
		),
		...(command.description ? [`\n${command.description}`] : []),
		`\n${EXIT_CODES}`,
	].join('\n')

/** Every command under `group`, as its full name and summary */
const listOf = (group: Commands, prefix: readonly string[] = []): (readonly [string, string])[] =>
	R.entries(group).flatMap(([word, entry]) =>
		isCommand(entry) ? [[[...prefix, word].join(' '), entry.summary] as const] : listOf(entry, [...prefix, word]),
	)

/** The command argv names and the words after it, or the deepest group it reached */
const resolve = (
	group: Commands,
	argv: readonly string[],
	path: readonly string[] = [],
): { command?: Command; group: Commands; path: readonly string[]; rest: readonly string[] } => {
	const [word = '', ...rest] = argv
	const entry = Object.hasOwn(group, word) ? group[word] : undefined
	if (!entry) return { group, path, rest: argv }
	return isCommand(entry)
		? { command: entry, group, path: [...path, word], rest }
		: resolve(entry, rest, [...path, word])
}

const HELP = new Set(['--help', '-h'])

const listCommands = (prefix: string, group: Commands, word = '') => {
	const list = [`usage: ${prefix} <command> [--help]\n`, ...columnLines(listOf(group), '  '), `\n${EXIT_CODES}`]
	const unknown = word && !HELP.has(word)
	console[unknown ? 'error' : 'log'](
		[...(unknown ? [`${prefix}: unknown command '${word}'\n`] : []), ...list].join('\n'),
	)
	process.exitCode = unknown ? 2 : 0
}

/** argv as `run`'s raw input: missing required flags asked for at a terminal, then refused naming them, then checked against the schema */
const rawInputOf = async (command: Command, fields: readonly Field[], argv: readonly string[]) => {
	const raw = rawOf(argv, fields)
	const missing = () => fields.filter((field) => field.required && raw[field.key] === undefined)
	if (missing().length > 0 && interactive()) for (const field of missing()) raw[field.key] = await ask(field, raw)
	if (missing().length > 0)
		throw misuse(`missing ${missing().map(nameOf).join(' ')}`, 'give it, or run at a terminal to be asked for it')
	const checked = z.strictObject(inputOf(command)).safeParse(raw)
	const names = new Map(fields.map((field) => [field.key, nameOf(field)]))
	if (!checked.success) throw invalidInput(checked.error, (key) => names.get(key) ?? key)
	const { json = false, ...input } = raw
	return { json: json === true, input }
}

/**
 * Runs the command argv names and sets `process.exitCode`: 0, or 1 when its result `failed`.
 * - Prints the result's text, or its data as JSON under `--json`.
 * - Refusal -> exit 2, its message and repair, plus the usage line for `invalid_input`; any other throw -> exit 1, its message, never a stack.
 * - No command, `--help` or `-h` prints the command list; `--help` or `-h` before `--` prints a command's help; both exit 0.
 * - A missing required flag is prompted for only when stdin and stdout are terminals and no coding agent runs it; otherwise it refuses naming the flag.
 */
export const runCli = async (name: string, commands: Commands, argv: readonly string[] = process.argv.slice(2)) => {
	const { command, group, path, rest } = resolve(commands, argv)
	const prefix = [name, ...path].join(' ')
	if (!command) return void listCommands(prefix, group, rest[0])
	const fields = fieldsOf(command)
	const usage = [prefix, ...fields.map(synopsisOf)].join(' ')
	const options = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
	if (options.some((word) => HELP.has(word))) return void console.log(helpOf(usage, command, fields))
	try {
		const { json, input } = await rawInputOf(command, fields, rest)
		const result = await command.run(input, { dataOnly: json })
		const shown = json ? JSON.stringify(result.data ?? null, null, '\t') : result.text()
		if (shown) console.log(shown)
		process.exitCode = result.failed ? 1 : 0
	} catch (error) {
		const refusal = error instanceof Refusal ? error : undefined
		const shown = refusal
			? `${refusal.message}; ${refusal.repair}${refusal.code === 'invalid_input' ? `\nusage: ${usage}` : ''}`
			: error instanceof Error
				? error.message
				: String(error)
		console.error(`${prefix}: ${shown}`)
		process.exitCode = refusal ? 2 : 1
	}
}
