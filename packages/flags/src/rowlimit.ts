/**
 * A row of the project's flags object held to what one row of a Durable
 * Object holds (`SQL_LIMITS.rowBytes`, 2 MB). A document merged from many
 * writes, or added to — a survey, an experiment, the project's settings, an
 * evaluation — is checked before each write, where no one request's body
 * bounds its whole: past the limit, Cloudflare refuses the write with an
 * error nothing could tell from any other. A deliberate difference from
 * PostHog, whose Postgres keeps far larger documents.
 */

import { rowOverflow, rowOverflowDetail } from "@plovent/schema";
import type { ConfigProblem } from "./config.ts";

/**
 * Room a row keeps beside what it is checked with: its small columns, and
 * what the object adds to it after with no check of its own, such as an
 * evaluation's reason for turning it off, at most 2,000 characters.
 */
export const ROW_ROOM = 16_000;

export type RowRefusal = { status: 400; problems: ConfigProblem[] };

/** A row past what one row holds, in a refusal's words: its largest field, and both sizes. */
export interface RowProblem {
	detail: string;
	attr: string;
}

/**
 * Whether a row of `values`, as it would be written, passes what one row
 * holds: null where it fits, and where not, words naming the largest of
 * `fields` (its document's) and both sizes.
 */
export function rowProblem(
	what: string,
	values: readonly unknown[],
	fields: object,
): RowProblem | null {
	const overflow = rowOverflow(values, fields, ROW_ROOM);
	return overflow === null
		? null
		: { detail: rowOverflowDetail(what, overflow), attr: overflow.field };
}

/** A `limit_exceeded` refusal for a row that passes what one row holds, as flags' writes refuse. */
export function rowRefusal(
	what: string,
	values: readonly unknown[],
	fields: object,
): RowRefusal | null {
	const problem = rowProblem(what, values, fields);
	return problem === null
		? null
		: { status: 400, problems: [{ code: "limit_exceeded", ...problem }] };
}
