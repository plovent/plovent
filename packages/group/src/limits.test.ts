// A group's row within a Durable Object's 2 MB (`SQL_LIMITS`), on the real
// object in workerd: a `$groupidentify` whose properties would pass it leaves
// the group as it was, rather than failing the object's write. A local
// workerd takes rows to 2,200,000 bytes; a group is held to the 2,000,000
// Cloudflare promises. And the object's SQL here is held to Cloudflare's
// limits, which a local workerd alone is not.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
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

describe("a group's row", () => {
	it("keeps a group as it was where an identify would pass 2 MB, and takes the next that fits", async () => {
		const stub = await group();
		expect(await identify(stub, { a: "x".repeat(1_200_000) })).toBe(true);
		// 2.1 MB together: within a local workerd's row, past Cloudflare's 2 MB.
		expect(await identify(stub, { b: "y".repeat(900_000) })).toBe(false);
		// Past any row: 3 MB, which the object itself would refuse.
		expect(await identify(stub, { c: "z".repeat(1_800_000) })).toBe(false);
		expect(Object.keys((await propertiesOf(stub)) ?? {})).toEqual(["a"]);
		expect(await versionOf(stub)).toBe(1);
		expect(await identify(stub, { d: "small" })).toBe(true);
		expect(Object.keys((await propertiesOf(stub)) ?? {})).toEqual(["a", "d"]);
		expect(await versionOf(stub)).toBe(2);
	});

	it("makes a group whose first properties cannot fit without them", async () => {
		const stub = await group();
		expect(await identify(stub, { a: "x".repeat(2_500_000) })).toBe(true);
		expect(await propertiesOf(stub)).toEqual({});
		expect(await versionOf(stub)).toBe(1);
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
