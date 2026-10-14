/**
 * The compiler's errors, after PostHog's: a `SyntaxError` from the parser, a
 * `QueryError` from the bytecode compiler (`posthog/hogql/errors.py`). Both
 * carry the offending span as UTF-16 offsets into the source.
 */

export class HogSyntaxError extends Error {
	override name = "HogSyntaxError";
	/**
	 * Set where a construct committed to its parse and then failed a check:
	 * a speculative alternative does not roll it back (PostHog's `fatal`).
	 */
	fatal = false;

	start?: number;
	end?: number;

	constructor(message: string, start?: number, end?: number) {
		super(message);
		this.start = start;
		this.end = end;
	}
}

export class HogCompileError extends Error {
	override name = "HogCompileError";

	start?: number;
	end?: number;

	constructor(message: string, start?: number, end?: number) {
		super(message);
		this.start = start;
		this.end = end;
	}
}
