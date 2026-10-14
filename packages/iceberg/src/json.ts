/**
 * JSON that keeps 64-bit integers exact.
 *
 * Iceberg's table metadata is JSON, and its snapshot ids are random 64-bit
 * integers — `3271760341381217680` is a real one — that a JavaScript number
 * rounds to the nearest double: `3271760341381218000`, which names no snapshot.
 * A commit that asserts the table is still at that snapshot then fails for
 * ever, or worse, a parent id written back rounded points at nothing.
 *
 * So integers a double cannot hold are read as `bigint`, from their source
 * text, and every snapshot id is, whatever its size, so code handling one
 * never meets two types. Writing does the reverse: a `bigint` goes out as the
 * bare integer it is.
 */

const SNAPSHOT_ID = /snapshot-id$/;

/**
 * `JSON.rawJSON` and the reviver's `context.source` — the "JSON.parse source
 * text access" proposal, in V8 since 11.4, so in workerd and Node 22 alike —
 * which TypeScript's libraries do not declare yet.
 */
const Json = JSON as unknown as JSON & { rawJSON(text: string): unknown };

/** Parses JSON, reading snapshot ids and integers beyond 2^53 as `bigint`. */
export function parseJson(text: string): unknown {
	return JSON.parse(text, function (key, value: unknown, context?: { source?: string }) {
		if (typeof value !== "number" || context?.source === undefined) return value;
		const exact = /^-?\d+$/.test(context.source);
		if (exact && (SNAPSHOT_ID.test(key) || !Number.isSafeInteger(value)))
			return BigInt(context.source);
		return value;
	});
}

/** Serialises JSON, writing each `bigint` as the integer it is. */
export function stringifyJson(value: unknown): string {
	return JSON.stringify(value, (_, item: unknown) =>
		typeof item === "bigint" ? Json.rawJSON(item.toString()) : item,
	);
}
