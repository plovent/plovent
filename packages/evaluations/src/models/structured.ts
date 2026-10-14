/**
 * Reading a model's reply, whichever adapter received it. Above all its
 * structured output: the text parsed as JSON and read into the asked format,
 * every failure one `StructuredOutputParseError` saying "Failed to parse
 * structured output", as PostHog's adapters wrap pydantic's
 * `model_validate_json` (products/ai_observability/backend/llm/providers/
 * anthropic.py and gemini.py at 019dfc5109). The judge skips a run on that
 * class rather than retrying it, so a reply that is not JSON and one that is
 * JSON of the wrong shape must fail the same way.
 */

import { StructuredOutputParseError } from "./errors.ts";
import type { ResponseFormat } from "./types.ts";

/** A JSON object: what `isinstance(value, dict)` asks of a parsed reply. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** What an error says, whatever was thrown. */
export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** A token count a reply reports, 0 where it reports none (Python's `x or 0`). */
export const tokenCount = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) ? value : 0;

/** A value already parsed from JSON, read into the format. */
export function readStructuredValue<T>(format: ResponseFormat<T>, value: unknown): T {
	try {
		return format.parse(value);
	} catch (error) {
		throw new StructuredOutputParseError(
			`Failed to parse structured output: ${errorMessage(error)}`,
			{ cause: error },
		);
	}
}

/** A reply's text, parsed as JSON and read into the format. */
export function parseStructuredOutput<T>(format: ResponseFormat<T>, text: string): T {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new StructuredOutputParseError(
			`Failed to parse structured output: ${errorMessage(error)}`,
			{ cause: error },
		);
	}
	return readStructuredValue(format, value);
}
