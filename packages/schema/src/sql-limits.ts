/**
 * The limits of a SQLite-backed Durable Object's SQL, as Cloudflare lists
 * them (developers.cloudflare.com/durable-objects/platform/limits/, read
 * 2026-10-07), and how a list is bound, a row kept and a search made within
 * them. Past one, a statement is refused when it runs, in words such as
 * `too many SQL variables: SQLITE_ERROR` or `string or blob too big:
 * SQLITE_TOOBIG`; `node:sqlite`, which tests stand in with, takes far more
 * unless told, and `packages/destinations/src/sql.fixture.ts` tells it.
 */

/**
 * Cloudflare's numbers, its KB and MB read as thousands: workerd refuses a
 * statement of 100,001 bytes, and a row is held to 2,000,000, the least its
 * 2 MB can mean (workerd itself takes 2,200,000; its 32 arguments are
 * Cloudflare's, where a local workerd takes 127).
 */
export const SQL_LIMITS = {
	/** Values bound to one statement. */
	parameters: 100,
	/** Arguments to one call of a SQL function. */
	functionArguments: 32,
	/** A statement's text, in UTF-8 bytes. */
	statementBytes: 100_000,
	/** A string, a BLOB, or a row as SQLite records it, in bytes. */
	rowBytes: 2_000_000,
	/** Columns of a table, and of what a query answers. */
	columns: 100,
	/** A LIKE or GLOB pattern, in bytes. */
	likePatternBytes: 50,
} as const;

/**
 * A list in parts, each small enough to bind whole beside a statement's
 * `others` values: `IN (?, …)` asked of each part in turn, and the answers
 * joined. Where the answer must be one — ordered, limited, grouped or counted
 * across the whole list — bind the list as one JSON array instead,
 * `IN (SELECT value FROM json_each(?))`.
 */
export function inParts<T>(values: readonly T[], others = 0): T[][] {
	const size = SQL_LIMITS.parameters - others;
	if (size < 1) throw new RangeError(`a statement binding ${others} values has no room for a list`);
	const parts: T[][] = [];
	for (let at = 0; at < values.length; at += size) parts.push(values.slice(at, at + size));
	return parts;
}

/** Text's size in UTF-8: a lone surrogate as the three bytes of the U+FFFD it is written as. */
export function utf8Bytes(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (
			unit >= 0xd800 &&
			unit <= 0xdbff &&
			i + 1 < text.length &&
			(text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
		) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

/**
 * The most a row of these values takes as SQLite records it: text in UTF-8,
 * a BLOB as it is, a number in eight bytes, and nine of header each and for
 * the row. A Durable Object refuses a row past `SQL_LIMITS.rowBytes`.
 */
export function rowBytes(...values: readonly unknown[]): number {
	let bytes = 9;
	for (const value of values) {
		bytes += 9;
		if (typeof value === "string") bytes += utf8Bytes(value);
		else if (value instanceof Uint8Array || value instanceof ArrayBuffer) bytes += value.byteLength;
		else if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean")
			bytes += 8;
	}
	return bytes;
}

/** A row past what one row holds: its size, and the field of its document that holds the most of it. */
export interface RowOverflow {
	/** The row's size as `rowBytes` counts it, with the room kept for its other columns. */
	bytes: number;
	field: string;
	/** That field's size: a string's in UTF-8, anything else's as JSON. */
	fieldBytes: number;
}

/**
 * Whether a row of `values`, as it would be written, passes what one row
 * holds, with `room` kept for what its other columns may grow to without a
 * check: null where it fits, and where not, its size and the largest of
 * `fields` (its document's), for a refusal to name. A document merged from
 * many writes, or added to, is checked so before each write, where nothing
 * else bounds its whole.
 */
export function rowOverflow(
	values: readonly unknown[],
	fields: object,
	room = 0,
): RowOverflow | null {
	const bytes = rowBytes(...values) + room;
	if (bytes <= SQL_LIMITS.rowBytes) return null;
	let field = "";
	let fieldBytes = 0;
	for (const [name, value] of Object.entries(fields) as [string, unknown][]) {
		const size = utf8Bytes(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
		if (size > fieldBytes) {
			field = name;
			fieldBytes = size;
		}
	}
	return { bytes, field, fieldBytes };
}

/** A refusal's words for an overflow, `what` the document: `A survey`. */
export function rowOverflowDetail(what: string, overflow: RowOverflow): string {
	return `${what} holds at most ${SQL_LIMITS.rowBytes} bytes, what one row of its Durable Object holds; this one would hold ${overflow.bytes}, ${overflow.fieldBytes} of them in \`${overflow.field}\`.`;
}

/**
 * PostgreSQL's `column ILIKE '%search%'`, as PostHog searches logs, in a
 * Durable Object's SQLite: a LIKE pattern while `%search%` fits the 50 bytes
 * SQLite allows one, `%` and `_` in the search matching as patterns; past
 * that, where the pattern would be refused, the search found as written, `%`
 * and `_` too. Either way only ASCII's case is folded, as SQLite's LIKE and
 * `lower` fold it.
 */
export function containsText(column: string, search: string): { sql: string; value: string } {
	const pattern = `%${search}%`;
	return utf8Bytes(pattern) <= SQL_LIMITS.likePatternBytes
		? { sql: `lower(${column}) LIKE lower(?)`, value: pattern }
		: { sql: `instr(lower(${column}), lower(?)) > 0`, value: search };
}
