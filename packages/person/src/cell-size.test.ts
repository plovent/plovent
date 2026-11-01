// What a new person costs to keep, as a cell in a pool. On an object of its
// own, as every person was until pools, the ingest lab measured 40.5 KB and
// 9.8 rows written a person on Cloudflare (122 GB for ~3.0M persons), and
// this test, measuring the same way locally, 40,960 bytes and 12.0 rows: the
// local figure stands for Cloudflare's. Pooled, it measured 974 bytes and
// 7.0 rows.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { personIdFor } from "@plovent/ingest";
import type { PersonOps, PersonStep } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { CellStorage, PoolTables } from "./cell.ts";
import { PersonRecord } from "./core.ts";

const PROJECT = "sizes";

/** A browser's first event as posthog-js sends it: the person's initial properties, set once. */
function firstEvent(n: number): string {
	const ops: PersonOps = {
		set: {
			$browser: "Chrome",
			$browser_version: 141,
			$os: "Mac OS X",
			$os_version: "15.6.1",
			$device_type: "Desktop",
			$current_url: `https://example.com/pricing?ref=${n}`,
			$pathname: "/pricing",
		},
		set_once: {
			$initial_browser: "Chrome",
			$initial_os: "Mac OS X",
			$initial_device_type: "Desktop",
			$initial_current_url: `https://example.com/blog/launch?utm_source=news&n=${n}`,
			$initial_pathname: "/blog/launch",
			$initial_referrer: "https://news.ycombinator.com/",
			$initial_referring_domain: "news.ycombinator.com",
			$initial_utm_source: "news",
			$initial_geoip_country_code: "CA",
			$initial_geoip_city_name: "Toronto",
		},
		unset: [],
		denied: false,
		force: false,
	};
	const step: PersonStep = { timestamp: 1_793_000_000_000 + n, ops, merge: null };
	return JSON.stringify([step]);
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

/** A new person as a cell sees it: created, then delivered to both streams. */
function newPerson(record: PersonRecord, distinctId: string, n: number) {
	const created = record.ensure(PROJECT, distinctId, firstEvent(n), false, "[]");
	expect(created).toMatchObject({ kind: "person", created: true });
	const person = record.pendingPerson();
	if (person) record.personDelivered(person.version);
	const home = record.pendingHome();
	if (home) record.homeDelivered(home.version);
}

describe("what a new person costs to keep", () => {
	it("is about its rows, a fortieth of an object of its own", async () => {
		const POOLED = 10_000;
		const cells: Array<[string, string]> = [];
		for (let n = 0; n < POOLED; n++) {
			const distinctId = `pooled-${n}`;
			cells.push([distinctId, await personIdFor(PROJECT, distinctId)]);
		}
		const pool = await runInDurableObject(env.PERSON.getByName("pool-sizes"), (_object, state) => {
			const empty = state.storage.sql.databaseSize;
			const sql = counted(state.storage.sql);
			const tables = new PoolTables(sql.sql);
			for (const [n, [distinctId, cell]] of cells.entries()) {
				newPerson(
					new PersonRecord(cell, new CellStorage(sql.sql, cell, PROJECT, tables)),
					distinctId,
					n,
				);
			}
			return { rows: sql.rows(), bytes: state.storage.sql.databaseSize - empty };
		});

		const pooled = { bytes: pool.bytes / POOLED, rows: pool.rows / POOLED };
		console.log(
			`a new person: ${Math.round(pooled.bytes)} bytes, ${pooled.rows.toFixed(1)} rows written`,
		);
		expect(pooled.bytes).toBeLessThan(1_500);
		expect(pooled.rows).toBeLessThan(7.5);
	}, 120_000);
});
