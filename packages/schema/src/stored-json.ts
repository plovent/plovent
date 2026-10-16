/**
 * A JSON object as the tables store it: `JSON.stringify`'s text, the members
 * whose values nest written after the rest.
 *
 * Basin SQL's JSON functions take 2,000 bytes at most, so a query reads a
 * bigger document by a regular expression first (`json.ts` in
 * `@plovent/query`), which steps over the members before the one asked for.
 * It steps over a value nested ten deep at most, and cannot pass a deeper
 * one. Written first, a member whose value is a string, a number, a boolean,
 * null, or an array of those, is never behind one, and so is read exactly
 * however big the document. The rest keep their order, and every key and
 * value is what it was: a reader that parses the text sees the same object.
 *
 * On ingest's path, for each event's `properties` and `person_properties`,
 * so the work is one pass over the keys, and none more where nothing nested
 * comes before something that does not.
 */
export function storedJson(object: Readonly<Record<string, unknown>>): string {
	let nested = false;
	for (const key of Object.keys(object)) {
		if (!flat(object[key])) nested = true;
		else if (nested) return reordered(object);
	}
	return JSON.stringify(object);
}

/** A value with nothing nested in it: one that is not an object, or an array of such. */
function flat(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	return Array.isArray(value) && value.every((item) => item === null || typeof item !== "object");
}

/** The members with flat values, then the rest, each as `JSON.stringify` writes it. */
function reordered(object: Readonly<Record<string, unknown>>): string {
	const first: string[] = [];
	const after: string[] = [];
	for (const key of Object.keys(object)) {
		const value = object[key];
		const text = JSON.stringify(value);
		// What `JSON.stringify` leaves out of an object: `undefined`, a function.
		if (text === undefined) continue;
		(flat(value) ? first : after).push(`${JSON.stringify(key)}:${text}`);
	}
	return `{${[...first, ...after].join(",")}}`;
}
