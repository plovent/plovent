/**
 * `personKeyFor` is a column of an immutable stream schema and the grouping
 * key of every pre-aggregated row, so its output is frozen. These are golden
 * values: if one of them changes, every rollup ever written has been split
 * into before and after, and the change is wrong however reasonable it looked.
 *
 * The values were cross-checked against the same fold expressed in DuckDB —
 * `xor(('0x'||substr(hex,1,16))::UBIGINT, ('0x'||substr(hex,17,16))::UBIGINT)`
 * — so SQL written for DuckDB and the Worker agree on what a person is.
 */

import { describe, expect, it } from "vitest";
import { isUnlinked, NO_PERSON_ID, NO_PERSON_KEY, personKeyFor } from "./person.ts";

describe("personKeyFor", () => {
	it("folds a UUID to the bytes DuckDB folds it to", () => {
		// Golden. Do not update these to match a change; change back instead.
		expect(personKeyFor("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6")).toBe("8ed2521398f898c8");
		expect(personKeyFor("932979b4-65c3-4424-8467-0b66ec27bc22")).toBe("174e72d289e4f806");
	});

	it("is always sixteen lowercase hex characters", () => {
		for (const id of [
			"0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6",
			"00000000-0000-0000-0000-000000000001",
			"ffffffff-ffff-ffff-ffff-fffffffffffe",
			"not-a-uuid-at-all",
			"",
		]) {
			expect(personKeyFor(id)).toMatch(/^[0-9a-f]{16}$/);
		}
	});

	it("does not care how the UUID was cased or hyphenated", () => {
		const lower = personKeyFor("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6");
		expect(personKeyFor("0192F3A1-5B2C-7D3E-8F40-A1B2C3D4E5F6")).toBe(lower);
		expect(personKeyFor("0192f3a15b2c7d3e8f40a1b2c3d4e5f6")).toBe(lower);
	});

	it("falls back to a hash for an id that is not a UUID", () => {
		// Nothing here produces one, but the column is required, so an id that
		// arrived some other way still gets a key rather than an exception.
		expect(personKeyFor("legacy-id-from-somewhere")).toMatch(/^[0-9a-f]{16}$/);
		expect(personKeyFor("legacy-id-from-somewhere")).toBe(personKeyFor("legacy-id-from-somewhere"));
		expect(personKeyFor("a")).not.toBe(personKeyFor("b"));
	});

	it("reads both halves of the UUID, not just one", () => {
		// A derivation that took only the low 64 bits would miss the first of
		// these, and one that took only the high 64 bits would miss the second.
		const base = personKeyFor("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6");
		expect(personKeyFor("1192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6")).not.toBe(base);
		expect(personKeyFor("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f7")).not.toBe(base);
	});

	it("collides only where any 64-bit key would", () => {
		// XOR folding has a structure worth stating rather than discovering:
		// flipping bit i of the high half and bit i of the low half give the same
		// key. So these two ids share one, by construction.
		expect(personKeyFor("0192f3a1-5b2c-7d3f-8f40-a1b2c3d4e5f6")).toBe(
			personKeyFor("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f7"),
		);
		// It costs nothing in practice. `person_id` is UUIDv5 — SHA-1 of a fixed
		// namespace and `<project>:<distinct_id>` — so its bits are uniform and
		// the fold's output is uniform with them: the chance two *derived* ids
		// collide is 2^-64 per pair, which is what truncating to 64 bits would
		// also give. Colliding with a chosen person's key means a second preimage
		// on SHA-1, and colliding two ids of one's own achieves nothing but
		// merging one's own two rows.
	});

	it("gives a thousand derived person ids a thousand distinct keys", () => {
		// The property the rollup depends on: two people must not become one.
		const keys = new Set(
			Array.from({ length: 1000 }, (_, i) =>
				personKeyFor(`0192f3a1-5b2c-7d3e-8f40-${i.toString(16).padStart(12, "0")}`),
			),
		);
		expect(keys.size).toBe(1000);
	});
});

describe("no person", () => {
	it("is the key questions read as no one", () => {
		expect(personKeyFor(NO_PERSON_ID)).toBe(NO_PERSON_KEY);
	});

	it("is what an event kept on its own is given, by its distinct id", () => {
		expect(isUnlinked("cookieless_unlinked_0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6")).toBe(true);
		expect(isUnlinked("user-42")).toBe(false);
		expect(isUnlinked("$posthog_cookieless")).toBe(false);
	});
});
