/**
 * An event's properties as the SDK sent them, from the events table: the JSON
 * ingest stored, with each property it moved into a column of its own put
 * back (`EVENTS_VIEW` in `@plovent/schema`). PostHog returns those in an
 * event's properties, so every surface that returns one does too: an events
 * list, SQL's `events.properties`, an export.
 *
 * R2 SQL has no function that writes JSON, measured 2026-10-01, so this is
 * text: each property that has a value written as `JSON.stringify` writes a
 * string, ahead of the rest. `$groups` goes back as the object it is, where
 * the event had one. The autocapture chain does not: PostHog deletes both of
 * its forms from the properties.
 *
 * What a column keeps of a property is its text, so a property sent as a
 * number comes back as the string of it.
 */

import { PROMOTED_PROPERTIES } from "@plovent/schema";
import type { Dialect } from "./dialect.ts";
import { literal } from "./dialect.ts";

/** The control characters JSON.stringify writes as a short escape. */
const SHORT: Readonly<Record<number, string>> = {
	8: "\\b",
	9: "\\t",
	10: "\\n",
	12: "\\f",
	13: "\\r",
};

/**
 * A column's text as the inside of a JSON string, as JSON.stringify escapes
 * it: a backslash, a quote, and every control character. Text with none of
 * them, nearly all of it, is taken as it is.
 */
function jsonStringBody(dialect: Dialect, column: string): string {
	let escaped = `replace(replace(${column}, '\\', '\\\\'), '"', '\\"')`;
	for (let code = 0; code < 0x20; code++) {
		const escape = SHORT[code] ?? `\\u${code.toString(16).padStart(4, "0")}`;
		escaped = `replace(${escaped}, chr(${code}), ${literal(escape)})`;
	}
	return `CASE WHEN ${dialect.regex(column, literal('[\\x00-\\x1f"\\\\]'))} THEN ${escaped} ELSE ${column} END`;
}

/** Each property a column holds one value of, and the column. */
const PUT_BACK: ReadonlyArray<readonly [string, string]> = Object.entries(PROMOTED_PROPERTIES);

/** The columns `propertiesSql` reads, beside `properties`. */
export const PROPERTIES_READS: readonly string[] = [
	"properties",
	...new Set([...PUT_BACK.map(([, column]) => column), "groups"]),
];

/** The SQL of an events row's properties as sent, the row's columns under `events` (`e.`). */
export function propertiesSql(dialect: Dialect, events = "e."): string {
	const pieces = PUT_BACK.map(
		([property, column]) =>
			`CASE WHEN ${events}${column} IS NULL THEN '' ELSE ${literal(`,${JSON.stringify(property)}:"`)} || ${jsonStringBody(dialect, `${events}${column}`)} || '"' END`,
	);
	pieces.push(
		`CASE WHEN ${events}groups IS NULL OR ${events}groups = '{}' THEN '' ELSE ',"$groups":' || ${events}groups END`,
	);
	// The moved ones first, then the rest of the stored object, its braces
	// taken off: whichever of them is empty leaves no comma.
	const rest = `CASE WHEN ${events}properties = '{}' THEN '' ELSE ',' || substr(${events}properties, 2, ${dialect.textLength(`${events}properties`)} - 2) END`;
	return `'{' || substr(${[...pieces, rest].join(" || ")}, 2) || '}'`;
}
