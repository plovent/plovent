/**
 * The imports and models objects' lists within a Durable Object's SQL
 * limits, over the stand-in that holds `node:sqlite` to them: a filter of
 * any length bound as one JSON array, so a page is still one query, and a
 * log search past SQLite's 50-byte LIKE pattern found as written rather than
 * refused. And a source whose row would pass what one row holds, told
 * before it is written (`sourceTooLarge`), to the byte.
 */

import { tier, tierKey } from "@plovent/modeling";
import { rowBytes, SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { WarehouseJob, WarehouseSource } from "./records.ts";
import { sourceTooLarge, WarehouseState } from "./store.ts";
import { TiersState } from "./tiers.ts";
import { ViewsState } from "./views.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");

/** 150 levels, the first one written: past the 100 values a statement binds. */
const LEVELS = ["error", ...Array.from({ length: 149 }, (_, i) => `level${i}`)];

/** A message whose search, with its `%`s, is past SQLite's 50-byte LIKE pattern. */
const LONG = `Stripe answered 429 for charges ${"0123456789".repeat(5)} after 3 tries`;

const job = (schemaId: string, at: number): WarehouseJob => ({
	id: `job-${schemaId}`,
	source_id: "src-1",
	schema_id: schemaId,
	status: "Completed",
	rows_synced: 0,
	latest_error: null,
	workflow_id: null,
	billable: true,
	created_by: null,
	created_at: at,
	finished_at: at,
});

describe("the imports object, past a statement's 100 values", () => {
	it("lists a source's jobs for 150 schemas, newest first", () => {
		const state = new WarehouseState(nodeSql());
		const schemas = Array.from({ length: 150 }, (_, i) => `sch-${i}`);
		for (const [i, id] of schemas.entries()) state.createJob(job(id, NOW + i));
		state.createJob({ ...job("sch-other", NOW + 500), id: "job-other" });
		const jobs = state.jobs("src-1", { schemas, limit: 1000 });
		expect(jobs).toHaveLength(150);
		expect(jobs[0]?.schema_id).toBe("sch-149");
		expect(jobs.some((one) => one.id === "job-other")).toBe(false);
	});

	it("filters a schema's logs by 150 levels, and searches past a LIKE pattern", () => {
		const state = new WarehouseState(nodeSql());
		state.log("sch-1", "run-1", "error", `Sync failed: ${LONG}`, NOW);
		state.log("sch-1", "run-1", "info", "Sync started", NOW + 1);
		state.log("sch-1", "run-1", "warn", LONG.toUpperCase(), NOW + 2);
		const query = { limit: 100, after: NOW - 1 };
		expect(state.logs("sch-1", { ...query, levels: LEVELS }).map((line) => line.level)).toEqual([
			"ERROR",
		]);
		expect(state.logs("sch-1", { ...query, search: LONG }).map((line) => line.level)).toEqual([
			"WARN",
			"ERROR",
		]);
	});
});

describe("the models object, past a statement's 100 values", () => {
	it("filters a view's logs by 150 levels, and searches past a LIKE pattern", () => {
		const state = new ViewsState(nodeSql());
		state.log("view-1", "run-1", "error", `Run failed: ${LONG}`, NOW);
		state.log("view-1", "run-1", "info", "Run started", NOW + 1);
		const query = { limit: 100, after: NOW - 1 };
		expect(state.logs("view-1", { ...query, levels: LEVELS }).map((line) => line.level)).toEqual([
			"ERROR",
		]);
		expect(state.logs("view-1", { ...query, search: LONG }).map((line) => line.message)).toEqual([
			`Run failed: ${LONG}`,
		]);
	});
});

describe("a source's row", () => {
	const source = (inputs: string): WarehouseSource => ({
		id: "01900000-0000-7000-8000-000000000001",
		source_type: "Stripe",
		job_inputs: { stripe_account_id: inputs },
		sealed: null,
		api_version: null,
		prefix: null,
		description: null,
		created_via: null,
		created_by: null,
		created_at: NOW,
		updated_at: NOW,
		deleted: false,
		deleted_at: null,
	});

	it("is told to the byte where it would pass what one row holds, with room for what changes after", () => {
		const past = sourceTooLarge(source("x".repeat(2_000_000)));
		expect(past).toMatchObject({ field: "job_inputs" });
		const edge = 2_000_000 - ((past?.bytes ?? 0) - 2_000_000);
		expect(sourceTooLarge(source("x".repeat(edge)))).toBeNull();
		expect(sourceTooLarge(source("x".repeat(edge + 1)))).toEqual({
			bytes: 2_000_001,
			field: "job_inputs",
			fieldBytes: edge + 1 + '{"stripe_account_id":""}'.length,
		});
		// The row at the edge keeps 16,000 bytes of room, for a status or a flag changed after.
		const atEdge = source("x".repeat(edge));
		expect(rowBytes(atEdge.id, 0, JSON.stringify(atEdge))).toBe(2_000_000 - 16_000);
		const state = new WarehouseState(nodeSql());
		expect(() => state.putSource(atEdge)).not.toThrow();
		expect(state.source(atEdge.id)?.job_inputs.stripe_account_id).toHaveLength(edge);
	});
});

describe("a tier's views", () => {
	/** View ids as the object makes them, sorted as a tier keeps them. */
	const views = (n: number) =>
		Array.from({ length: n }, (_, i) => `01900000-0000-7000-8000-${String(i).padStart(12, "0")}`);
	const HOURLY = tierKey(3600);

	it("are kept whole past what one row holds, a row each, written in parts", () => {
		const ids = views(60_000);
		// As one list in the tier's row, they would pass what one row holds.
		expect(rowBytes(JSON.stringify(ids))).toBeGreaterThan(SQL_LIMITS.rowBytes);
		const tiers = new TiersState(nodeSql());
		const create = { op: "create" as const, key: HOURLY, tier: tier(3600), nodeIds: ids };
		tiers.apply({ steps: [create] }, () => NOW + 3_600_000, "UTC", NOW);
		expect(tiers.tier(HOURLY)?.node_ids).toEqual(ids);
		expect(tiers.due(NOW + 3_600_000).map((one) => one.node_ids.length)).toEqual([60_000]);
		// Changed to fewer, then gone: nothing of the old list left behind.
		const update = { ...create, op: "update" as const, nodeIds: ids.slice(0, 99) };
		tiers.apply({ steps: [update] }, () => NOW, "UTC", NOW);
		expect(tiers.tiers()).toMatchObject([{ key: HOURLY, node_ids: ids.slice(0, 99) }]);
		tiers.apply({ steps: [{ op: "delete", key: HOURLY }] }, () => NOW, "UTC", NOW);
		expect(tiers.sql.exec<{ n: number }>("SELECT count(*) AS n FROM tier_nodes").toArray()).toEqual(
			[{ n: 0 }],
		);
	});

	it("kept as a list in the tier's row before, are moved to rows of their own when the object starts", () => {
		const sql = nodeSql();
		// An object as it was: its tier's views kept as a list in the tier's row.
		const before = new TiersState(sql);
		const ids = views(250);
		before.sql.exec(
			`INSERT INTO tiers (key, interval_seconds, anchor_minutes, node_ids, zone, next_fire, last_fire, last_run, created_at, updated_at)
			 VALUES (?, 3600, NULL, ?, 'UTC', ?, NULL, NULL, ?, ?)`,
			HOURLY,
			JSON.stringify(ids),
			NOW,
			NOW,
			NOW,
		);
		const started = new TiersState(sql);
		expect(started.tier(HOURLY)?.node_ids).toEqual(ids);
		expect(sql.exec<{ node_ids: string }>("SELECT node_ids FROM tiers").toArray()).toEqual([
			{ node_ids: "[]" },
		]);
		// And again, harmlessly.
		expect(new TiersState(sql).tier(HOURLY)?.node_ids).toEqual(ids);
	});
});
