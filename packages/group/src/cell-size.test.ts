// What a new group costs to keep, as a cell in a pool, measured as
// packages/person measures a person: identified once, then delivered. On an
// object of its own, as every group was until pools, the same company kept
// 8,192 bytes and wrote 4.0 rows, measured the same way; pooled, it measured
// 265 bytes and 3.0 rows, and a group alone in its pool 12,288 bytes, the
// pool's own pages.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CellStorage, PoolTables } from "./cell.ts";
import { GroupRecord } from "./core.ts";
import { groupIdFor } from "./pool.ts";

const PROJECT = "sizes";
const NOW = 1_793_000_000_000;

/** A company as a B2B app names it: `posthog.group("company", id, {...})`. */
function groupSet(n: number): string {
	return JSON.stringify({
		name: `Company ${n}`,
		plan: n % 3 === 0 ? "enterprise" : "pro",
		seats: 10 + (n % 90),
		industry: "Software",
		date_joined: "2026-03-14T09:26:53.000Z",
		domain: `company-${n}.example.com`,
	});
}

/** Counts the rows each statement writes, indexes included, as Cloudflare bills them. */
function counted(sql: SqlStorage): { sql: SqlStorage; rows: () => number } {
	const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
	const proxy = new Proxy(sql, {
		get(target, key) {
			if (key === "exec")
				return (query: string, ...bindings: unknown[]) => {
					const cursor = target.exec(query, ...bindings);
					cursors.push(cursor);
					return cursor;
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return {
		sql: proxy,
		rows: () =>
			cursors.reduce((sum, cursor) => {
				// A write's cursor counts once it has run to its end.
				for (const _ of cursor);
				return sum + cursor.rowsWritten;
			}, 0),
	};
}

/** A new group as a cell sees it: identified, then delivered to the `groups` stream. */
function newGroup(record: GroupRecord, n: number) {
	const result = record.identify(PROJECT, "company", `company-${n}`, groupSet(n), NOW + n);
	expect(result).toEqual({ changed: true, version: 1 });
	const pending = record.pending();
	if (pending) record.delivered(pending.version);
}

describe("what a new group costs to keep", () => {
	it("is about its row", async () => {
		const POOLED = 10_000;
		const cells: string[] = [];
		for (let n = 0; n < POOLED; n++) cells.push(await groupIdFor("company", `company-${n}`));
		const pool = await runInDurableObject(env.GROUP.getByName("pool-sizes"), (_object, state) => {
			const empty = state.storage.sql.databaseSize;
			const sql = counted(state.storage.sql);
			const tables = new PoolTables(sql.sql);
			for (const [n, cell] of cells.entries()) {
				newGroup(new GroupRecord(new CellStorage(sql.sql, cell, PROJECT, tables)), n);
			}
			return { rows: sql.rows(), bytes: state.storage.sql.databaseSize - empty };
		});

		const pooled = { bytes: pool.bytes / POOLED, rows: pool.rows / POOLED };
		console.log(
			`a new group: ${Math.round(pooled.bytes)} bytes, ${pooled.rows.toFixed(1)} rows written`,
		);
		expect(pooled.bytes).toBeLessThan(500);
		expect(pooled.rows).toBeLessThan(4.5);
	}, 120_000);

	it("is a pool's own pages for a group alone in it, a page more than an object of its own", async () => {
		const cell = await groupIdFor("company", "alone");
		const alone = await runInDurableObject(env.GROUP.getByName("pool-alone"), (_object, state) => {
			const sql = counted(state.storage.sql);
			const tables = new PoolTables(sql.sql);
			newGroup(new GroupRecord(new CellStorage(sql.sql, cell, PROJECT, tables)), 0);
			// The whole database, its first page included, as an object of its own was measured.
			return { rows: sql.rows(), bytes: state.storage.sql.databaseSize };
		});
		console.log(`a group alone: ${alone.bytes} bytes, ${alone.rows} rows written`);
		expect(alone.bytes).toBe(12_288);
	});
});
