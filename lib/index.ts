import { z } from 'zod'

// TODO: once safari_ios ships javascript.builtins.Error.isError -> `Error.isError` in messageOf
/** A thrown value's text: an Error's message, else the value stringified. Never throws, though `String(Object.create(null))` and a revoked proxy's `instanceof` do */
export const messageOf = (thrown: unknown) => {
	try {
		return String(thrown instanceof Error ? thrown.message : thrown)
	} catch {
		return 'a thrown value with no readable message'
	}
}

/** Parses JSON `text` against a zod schema; bad JSON or a mismatch throws one readable error, prefixed with `source` (a path, URL or label) when given, since a CLI prints no stack to say which read failed */
export const parseJsonFromSchema = <Output>(schema: z.ZodType<Output>, text: string, source?: string) => {
	try {
		return schema.parse(JSON.parse(text))
	} catch (error) {
		const reason = error instanceof z.ZodError ? z.prettifyError(error) : messageOf(error)
		throw new Error(source ? `${source}: ${reason}` : reason, { cause: error })
	}
}
