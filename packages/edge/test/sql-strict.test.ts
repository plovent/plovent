/**
 * The objects ingest writes to here — people and groups — run their SQL held
 * to Cloudflare's documented limits (`SQL_LIMITS_STRICT`, set in this
 * project's config), which a local workerd alone does not keep: it calls a
 * function with 127 arguments and binds 2,200,000 bytes, where Cloudflare
 * refuses past 32 and 2,000,000.
 */

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { groupNameFor } from "@plovent/group";
import { personIdFor } from "@plovent/ingest";
import { poolName } from "@plovent/person";
import { describe, expect, it } from "vitest";

const call = (n: number) =>
	`SELECT json_array(${Array.from({ length: n }, (_, i) => i).join(", ")}) AS a`;

/** As a local workerd runs a statement, and as the object does. */
function heldBoth(workerd: SqlStorage, held: SqlStorage) {
	expect(workerd.exec(call(33)).toArray()).toHaveLength(1);
	expect(workerd.exec("SELECT length(?) AS n", "x".repeat(2_000_001)).toArray()).toEqual([
		{ n: 2_000_001 },
	]);
	expect(held.exec(call(32)).toArray()).toHaveLength(1);
	expect(() => held.exec(call(33))).toThrow(
		"too many arguments on function json_array at offset 7: SQLITE_ERROR",
	);
	expect(() => held.exec("SELECT length(?) AS n", "x".repeat(2_000_001))).toThrow(
		"string or blob too big: SQLITE_TOOBIG",
	);
}

describe("the suite's SQL", () => {
	it("is held to Cloudflare's limits in each object, where a local workerd is not", async () => {
		expect(env.SQL_LIMITS_STRICT).toBe("true");
		const person = env.PERSON.getByName(
			poolName("proj_strict", await personIdFor("proj_strict", "visitor")),
		);
		await runInDurableObject(person, (object, state) =>
			heldBoth(state.storage.sql, (object as unknown as { sql: SqlStorage }).sql),
		);
		const group = env.GROUP.getByName(groupNameFor("proj_strict", "company", "acme"));
		await runInDurableObject(group, (object, state) =>
			heldBoth(
				state.storage.sql,
				(object as unknown as { record: { storage: { sql: SqlStorage } } }).record.storage.sql,
			),
		);
	});
});
