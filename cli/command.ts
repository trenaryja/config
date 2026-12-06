import * as R from 'remeda'
import { z } from 'zod'

declare module 'zod/v4/core' {
	/** What a field's `.meta()` tells an adapter beyond its schema; an adapter ignores what it doesn't present */
	// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- only an interface merges into zod's
	interface GlobalMeta {
		/** Usage placeholder: `--album <id>` */
		placeholder?: string
		/** Env var that fills the field when the caller gives none, before its default and any prompt; a prompt masks it */
		env?: string
		/** Fills from argv words that are no flag, and from everything after `--`; one field per command */
		positional?: true
	}
}

/**
 * Why a command declined its input; `message` names the cause, `repair` what the caller does instead.
 * - `invalid_input`: the input itself is wrong (a CLI prints the usage line).
 * - `precondition_failed`: the input is fine, the place it ran is not (outside a git repository).
 */
export type RefusalCode =
	'invalid_input' | 'not_found' | 'conflict' | 'forbidden' | 'precondition_failed' | 'unavailable'

/** The only failure an adapter shows as a refusal: code, cause and repair, never a stack */
export class Refusal extends Error {
	readonly code: RefusalCode
	readonly repair: string

	constructor(code: RefusalCode, message: string, repair: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'Refusal'
		this.code = code
		this.repair = repair
	}
}

/** What the adapter tells a command about where it runs */
export type Context = {
	/** Stdout carries only the result (`--json`, an MCP server): a child process's stdout goes to stderr */
	dataOnly: boolean
}

/** A run's outcome: `data` for `--json` and an MCP result, `text()` for a reader, `failed` exits 1 */
export type Result = { data: unknown; text: () => string; failed: boolean }

type Shape = Record<string, z.ZodType>

/** What a terminal offers to pick for a field, given the values so far; runs only when prompting */
export type Choices = (
	given: Readonly<Record<string, unknown>>,
) => Promise<readonly { value: string; label?: string }[]>

export type Command = {
	/** One line: the command list and an MCP tool description */
	summary: string
	/** Paragraphs `--help` adds below the flags */
	description?: string
	/** The data's shape in a few words, for `--json`'s help line: `{ root, findings }` */
	returns?: string
	input: Shape
	/** A loader per field whose options only a lookup knows (an album, a channel) */
	choices?: Readonly<Partial<Record<string, Choices>>>
	/** Validates `raw` against `input`, then runs; an input that fails refuses `invalid_input` naming each field */
	run: (raw: Readonly<Record<string, unknown>>, context: Context) => Promise<Result>
}

/** Data a reader sees as is: a string prints, nothing prints nothing, anything else prints as JSON */
const plain = (data: unknown) =>
	typeof data === 'string' ? data : data === undefined ? '' : JSON.stringify(data, null, '\t')

/** A command whose `run` takes its parsed input, typed from `input`, and returns data; `text` and `failed` read that data */
export const defineCommand = <const Input extends Shape, Data>({
	input,
	run,
	text = plain,
	failed = () => false,
	...rest
}: Omit<Command, 'input' | 'choices' | 'run'> & {
	input: Input & { json?: never }
	choices?: Partial<Record<keyof Input, Choices>>
	run: (input: z.output<z.ZodObject<Input>>, context: Context) => Data | Promise<Data>
	/** The reader's rendering; the default prints a string as is and other data as JSON */
	text?: (data: Data, input: z.output<z.ZodObject<Input>>) => string
	failed?: (data: Data) => boolean
}): Command => {
	const schema = z.strictObject(input)
	return {
		...rest,
		input,
		run: async (raw, context) => {
			const parsed = schema.safeParse(raw)
			if (!parsed.success) throw invalidInput(parsed.error)
			const data = await run(parsed.data, context)
			return { data, text: () => text(data, parsed.data), failed: failed(data) }
		},
	}
}

/** One `invalid_input` naming every field the input failed on, each as `nameOf` spells it (`--album` on a CLI) */
export const invalidInput = (error: z.ZodError, nameOf = (field: string) => field) => {
	const named = error.issues.map((issue) => ({ ...issue, field: nameOf(issue.path.join('.') || 'input') }))
	return new Refusal(
		'invalid_input',
		named.map((issue) => `${issue.field}: ${issue.message}`).join('; '),
		`fix ${R.unique(named.map((issue) => issue.field)).join(', ')}`,
		{ cause: error },
	)
}

/** A field's meta, merged out through `.optional()` and `.default()`, outer wins */
export const metaOf = (schema: z.ZodType): z.core.GlobalMeta => ({
	...('innerType' in schema.def && schema.def.innerType instanceof z.ZodType && metaOf(schema.def.innerType)),
	...schema.meta(),
})
