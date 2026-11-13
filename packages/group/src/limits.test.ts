// A group's properties within what a person's are held to, PostHog's 512 KB
// (`PERSON_PROPERTIES_MAX_BYTES`), on the real object in workerd: a
// `$groupidentify` that would take them past it leaves the group as it was,
// and one that held more before there was a cap keeps it, shrinks, and takes
// no growth. And the object's SQL here is held to Cloudflare's limits, which
// a local workerd alone is not.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PERSON_PROPERTIES_MAX_BYTES } from "@plovent/ingest";
import { beforeEach, describe, expect, it } from "vitest";
import { groupCell, groupIdFor, poolName } from "./pool.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `limits${runs}x${Math.floor(Math.random() * 1e9)}`;
});

const NOW = Date.parse("2026-10-07T12:00:00.000Z");

const group = async () => groupCell(env.GROUP, project, await groupIdFor("organization", "org::5"));
const pool = async () =>
	env.GROUP.getByName(poolName(project, await groupIdFor("organization", "org::5")));
type Cell = Awaited<ReturnType<typeof group>>;
const identify = (stub: Cell, set: Record<string, unknown>) =>
	stub.identify(project, "organization", "org::5", JSON.stringify(set), NOW);
const propertiesOf = async (stub: Cell) =>
	JSON.parse((await stub.describe()).group?.properties ?? "null") as Record<string, string> | null;
const versionOf = async (stub: Cell) => (await stub.describe()).group?.version;

describe("a group's properties, held to what a person's are", () => {
	it("keeps a group as it was where an identify would pass the cap, and takes the next that fits", async () => {
		const stub = await group();
		expect(await identify(stub, { a: "x".repeat(300_000) })).toBe(true);
		// 600 KB together.
		expect(await identify(stub, { b: "y".repeat(300_000) })).toBe(false);
		expect(await identify(stub, { c: "z".repeat(1_800_000) })).toBe(false);
		expect(Object.keys((await propertiesOf(stub)) ?? {})).toEqual(["a"]);
		expect(await versionOf(stub)).toBe(1);
		expect(await identify(stub, { d: "small" })).toBe(true);
		expect(Object.keys((await propertiesOf(stub)) ?? {})).toEqual(["a", "d"]);
		expect(await versionOf(stub)).toBe(2);
	});

	it("takes a group to the cap exactly, and refuses a byte past it", async () => {
		const stub = await group();
		// `{"a":"…"}`: its eight bytes of JSON and the rest of `x`.
		expect(await identify(stub, { a: "x".repeat(PERSON_PROPERTIES_MAX_BYTES - 8) })).toBe(true);
		expect((await stub.describe()).group?.properties).toHaveLength(PERSON_PROPERTIES_MAX_BYTES);
		expect(await identify(stub, { a: "x".repeat(PERSON_PROPERTIES_MAX_BYTES - 7) })).toBe(false);
		expect(await versionOf(stub)).toBe(1);
	});

	it("makes a group whose first properties are past it without them", async () => {
		const stub = await group();
		expect(await identify(stub, { a: "x".repeat(600_000) })).toBe(true);
		expect(await propertiesOf(stub)).toEqual({});
		expect(await versionOf(stub)).toBe(1);
	});

	it("lets a group that held more before the cap keep it, shrink, and take no growth", async () => {
		const stub = await group();
		expect(await identify(stub, { plan: "pro" })).toBe(true);
		// As a group written before there was a cap: 1.5 MB, which a row took.
		const before = JSON.stringify({ notes: "x".repeat(1_000_000), more: "y".repeat(500_000) });
		await runInDurableObject(await pool(), (_object, state) => {
			state.storage.sql.exec("UPDATE grp SET properties = ?", before);
		});
		expect(await identify(stub, { added: "z" })).toBe(false);
		expect((await stub.describe()).group?.properties).toBe(before);
		// No larger than it was: a value replaced by a shorter one.
		expect(await identify(stub, { more: "short" })).toBe(true);
		expect((await propertiesOf(stub))?.more).toBe("short");
		// Held now to what it holds, 1 MB, and under the cap once that is replaced too.
		expect(await identify(stub, { more: "y".repeat(500_000) })).toBe(false);
		expect(await identify(stub, { notes: "kept" })).toBe(true);
		expect(await identify(stub, { added: "z".repeat(400_000) })).toBe(true);
		expect(await identify(stub, { again: "z".repeat(200_000) })).toBe(false);
		expect(Object.keys((await propertiesOf(stub)) ?? {})).toEqual(["notes", "more", "added"]);
	});
});

describe("the suite's SQL", () => {
	const call = (n: number) =>
		`SELECT json_array(${Array.from({ length: n }, (_, i) => i).join(", ")}) AS a`;

	it("is held to Cloudflare's limits in the object, where a local workerd is not", async () => {
		expect(env.SQL_LIMITS_STRICT).toBe("true");
		await runInDurableObject(await pool(), (object, state) => {
			const held = (object as unknown as { sql: SqlStorage }).sql;
			// A local workerd calls a function with 127 arguments and binds 2,200,000 bytes.
			expect(state.storage.sql.exec(call(33)).toArray()).toHaveLength(1);
			expect(
				state.storage.sql.exec("SELECT length(?) AS n", "x".repeat(2_000_001)).toArray(),
			).toEqual([{ n: 2_000_001 }]);
			// Cloudflare, and the object, 32 and 2,000,000.
			expect(held.exec(call(32)).toArray()).toHaveLength(1);
			expect(() => held.exec(call(33))).toThrow(
				"too many arguments on function json_array at offset 7: SQLITE_ERROR",
			);
			expect(() => held.exec("SELECT length(?) AS n", "x".repeat(2_000_001))).toThrow(
				"string or blob too big: SQLITE_TOOBIG",
			);
		});
	});
});
