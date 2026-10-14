/**
 * The revenue table's ledger, kept on a real Durable Object, against the
 * in-memory store `revenue.test.ts` drives the logic with: the same sequence
 * of writes, checks and a restart must leave both saying the same thing.
 */

import { env, runInDurableObject } from "cloudflare:test";
import { rowBytes, SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { ROLLUP_CURSOR_NAME, type RollupDO } from "../src/do.ts";
import { rollupCoverage } from "../src/reconcile.ts";
import { MemoryRevenueStore, type RevenueStore } from "../src/revenue.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-09-21T00:00:00.000Z");

let n = 0;
function object(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-revenue-${n++}`));
}

/** One sequence, and what each store answers along it. */
async function walk(store: RevenueStore) {
	const seen: unknown[] = [];
	seen.push(await store.revenueState(), await store.revenueCover());
	await store.recordRevenueWritten(
		{ from: T0, to: T0 + 6 * HOUR },
		T0,
		["purchase", "charge"],
		T0 + 7 * HOUR,
	);
	seen.push(
		await store.revenueDue(T0 + 7 * HOUR - 1, 10),
		await store.revenueDue(T0 + 7 * HOUR, 10),
	);
	await store.recordRevenueChecked([T0, T0 + HOUR, T0 + 2 * HOUR], [T0 + 3 * HOUR], T0 + 8 * HOUR);
	seen.push(await store.revenueCover(), await store.revenueDue(T0 + 9 * HOUR, 10));
	await store.recordRevenueChecked(
		[T0 + 3 * HOUR, T0 + 4 * HOUR, T0 + 5 * HOUR],
		[],
		T0 + 9 * HOUR,
	);
	seen.push(await store.revenueCover(), await store.revenueState());
	// Another name: from the first hour again, nothing written or checked.
	await store.resetRevenue(["purchase", "charge", "refund"], T0 + 10 * HOUR);
	seen.push(
		await store.revenueState(),
		await store.revenueCover(),
		await store.revenueDue(T0 + 11 * HOUR, 10),
	);
	return seen;
}

describe("RollupDO as the revenue table's ledger", () => {
	it("says what the in-memory store says, step by step", async () => {
		const expected = await walk(new MemoryRevenueStore());
		expect(await walk(object())).toEqual(expected);
		expect(expected[0]).toBeNull();
		expect(expected[1]).toMatchObject({ covered: false });
		expect(expected[2]).toEqual([]);
		expect(expected[3]).toEqual([0, 1, 2, 3, 4, 5].map((i) => T0 + i * HOUR));
		expect(expected[4]).toEqual({
			covered: false,
			up_to: T0 + 3 * HOUR,
			names: ["charge", "purchase"],
		});
		expect(expected[5]).toEqual([3, 4, 5].map((i) => T0 + i * HOUR));
		expect(expected[6]).toEqual({
			covered: false,
			up_to: T0 + 6 * HOUR,
			names: ["charge", "purchase"],
		});
		expect(expected[7]).toEqual({
			since: T0,
			written_to: T0 + 6 * HOUR,
			checked_at: T0 + 9 * HOUR,
			names: ["charge", "purchase"],
		});
		expect(expected[8]).toEqual({
			since: T0,
			written_to: T0,
			checked_at: T0 + 10 * HOUR,
			names: ["charge", "purchase", "refund"],
		});
		expect(expected[9]).toMatchObject({ covered: false });
		expect(expected[9]).not.toHaveProperty("up_to");
		expect(expected[10]).toEqual([]);
	});

	it("answers the query route's coverage for the revenue table, whatever the window", async () => {
		const stub = object();
		await stub.recordRevenueWritten(
			{ from: T0, to: T0 + 4 * HOUR },
			T0,
			["purchase"],
			T0 + 5 * HOUR,
		);
		await stub.recordRevenueChecked([T0, T0 + HOUR], [], T0 + 6 * HOUR);
		for (const window of [
			{ from: new Date(T0 - 30 * 24 * HOUR), to: new Date(T0) },
			{ from: new Date(T0 + HOUR), to: new Date(T0 + 40 * HOUR) },
		]) {
			expect(await rollupCoverage(stub)(window, "revenue")).toEqual({
				covered: false,
				up_to: T0 + 2 * HOUR,
				names: ["purchase"],
			});
		}
	});
});

describe("the ledger's revenue events' names", () => {
	/** Many projects' names, 50 of 400 characters each a project: more than one row holds as a list. */
	const names = (projects: number) =>
		Array.from(
			{ length: projects * 50 },
			(_, i) => `${String(i).padStart(5, "0")}${"n".repeat(395)}`,
		);

	it("keeps every project's, a row each, past what one row holds as a list", async () => {
		const many = names(104);
		expect(rowBytes(JSON.stringify(many))).toBeGreaterThan(SQL_LIMITS.rowBytes);
		const stub = object();
		await stub.recordRevenueWritten({ from: T0, to: T0 + HOUR }, T0, many, T0 + 2 * HOUR);
		expect((await stub.revenueState())?.names).toEqual(many);
		// A name more: the ledger starts again, for all of them; then one fewer.
		const more = [...many, "zz-refund"];
		await stub.resetRevenue(more, T0 + 3 * HOUR);
		expect(await stub.revenueState()).toMatchObject({ written_to: T0, names: more });
		await stub.recordRevenueWritten({ from: T0, to: T0 + HOUR }, T0, ["purchase"], T0 + 4 * HOUR);
		expect((await stub.revenueState())?.names).toEqual(["purchase"]);
	});

	it("moves names an older object kept as a list into rows of their own, intact", async () => {
		const stub = object();
		const kept = ["charge", "purchase", ...names(2)].sort();
		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(
				`CREATE TABLE revenue_state (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL,
				 written_to INTEGER NOT NULL, checked_at INTEGER NOT NULL, names TEXT NOT NULL)`,
			);
			state.storage.sql.exec(
				"INSERT INTO revenue_state (id, since, written_to, checked_at, names) VALUES (1, ?, ?, ?, ?)",
				T0,
				T0 + 6 * HOUR,
				T0 + 7 * HOUR,
				JSON.stringify(kept),
			);
		});
		expect(await stub.revenueState()).toEqual({
			since: T0,
			written_to: T0 + 6 * HOUR,
			checked_at: T0 + 7 * HOUR,
			names: kept,
		});
		await runInDurableObject(stub, (_object, state) => {
			expect(state.storage.sql.exec("SELECT names FROM revenue_state").toArray()).toEqual([
				{ names: "[]" },
			]);
		});
	});
});
