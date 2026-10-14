/**
 * Endpoints in the library object, over `node:sqlite` (API.md §5.36): what
 * the API's tests (`packages/api/src/endpoints.node.test.ts`, PostHog's
 * ported) do not reach — a live name unique in the database too, what a
 * run leaves and how long it is kept, and PostHog's duration buckets.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	bucketOf,
	canonicalJson,
	DURATION_BUCKETS_MS,
	FAILURES_KEPT,
	type RunRecord,
} from "./endpoints.ts";
import { MIGRATIONS } from "./migrations.ts";
import { Library } from "./object.ts";

const NOW = Date.parse("2026-10-03T12:00:00Z");
const DAY = 24 * 3_600_000;
const QUERY = { kind: "sql", query: "SELECT 1 AS v FROM events LIMIT 1", window: { from: "-7d" } };

function setup() {
	const sql = nodeSql();
	const library = new Library(sql);
	const made = library.endpoints.create({
		name: "e",
		query: QUERY,
		description: "",
		is_active: true,
		data_freshness_seconds: 86400,
		max_bytes: null,
		derived_from_insight: null,
		tags: [],
		by: "tok_1",
		now: NOW,
	});
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	return { sql, library, endpoint: made.endpoint };
}

const ran = (endpoint: string, fields: Partial<RunRecord> = {}): RunRecord => ({
	endpoint,
	version: 1,
	token: "tok_1",
	at: NOW,
	outcome: "answered",
	ms: 12,
	scanned_bytes: 100,
	billed_bytes: 10_000_000,
	cost_usd: 0.000025,
	...fields,
});

describe("endpoints in the library object", () => {
	it("are the seventh migration", () => {
		expect(MIGRATIONS[6]).toMatchObject({ version: 7, name: "endpoints" });
	});

	it("keep a live name unique in the database, not only in the check before it", () => {
		const { sql, endpoint } = setup();
		const twin = () =>
			sql.db
				.prepare(
					`INSERT INTO endpoints (id, name, created_at, created_by, updated_at) VALUES ('x', 'e', 0, 'tok_1', 0)`,
				)
				.run();
		expect(twin).toThrow(/UNIQUE/);
		// A deleted one's name is free.
		sql.db.prepare("UPDATE endpoints SET deleted = 1 WHERE id = ?").run(endpoint.id);
		expect(twin).not.toThrow();
	});

	it("compare queries as JSON with their keys sorted, at any depth", () => {
		expect(canonicalJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: 3 } })).toBe(
			canonicalJson({ a: { c: 3, d: [{ x: 2, y: 1 }] }, b: 1 }),
		);
		expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
	});

	it("count a run in its hour, and its duration in PostHog's bucket", () => {
		const { sql, library, endpoint } = setup();
		library.endpoints.record(ran(endpoint.id, { ms: 12 }));
		library.endpoints.record(ran(endpoint.id, { ms: 12, outcome: "cached", scanned_bytes: 0 }));
		library.endpoints.record(ran(endpoint.id, { ms: 4000, outcome: "failed", at: NOW + 60_000 }));
		const row = sql.db
			.prepare("SELECT calls, cached, errors, scanned_bytes, ms, b1, b8 FROM endpoint_usage")
			.get();
		expect(row).toEqual({
			calls: 3,
			cached: 1,
			errors: 1,
			scanned_bytes: 200,
			ms: 4024,
			b1: 2,
			b8: 1,
		});
		expect(library.endpoints.read("e")?.endpoint.last_executed_at).toBe(NOW + 60_000);
		// A refused run is no call: logged, and its version's last run not moved.
		library.endpoints.record(
			ran(endpoint.id, {
				outcome: "refused",
				at: NOW + 120_000,
				failure: { execution_id: "x", status: 400, code: "invalid_value", message: "no" },
			}),
		);
		expect(sql.db.prepare("SELECT calls FROM endpoint_usage").get()).toEqual({ calls: 3 });
		expect(library.endpoints.read("e")?.endpoint.last_executed_at).toBe(NOW + 60_000);
	});

	it("keep counts 90 days, failures 7 days and 1,000 an endpoint", () => {
		const { sql, library, endpoint } = setup();
		const failure = (i: number) => ({
			execution_id: `run-${i}`,
			status: 502,
			code: "engine_failed",
			message: "Endpoint execution failed · path=inline version=1 error=engine_failed",
		});
		library.endpoints.record(ran(endpoint.id, { at: NOW - 91 * DAY }));
		library.endpoints.record(
			ran(endpoint.id, { at: NOW - 8 * DAY, outcome: "failed", failure: failure(0) }),
		);
		library.endpoints.record(ran(endpoint.id, { at: NOW }));
		expect(sql.db.prepare("SELECT count(*) AS n FROM endpoint_usage").get()).toEqual({ n: 2 });
		expect(sql.db.prepare("SELECT count(*) AS n FROM endpoint_failures").get()).toEqual({ n: 0 });
		for (let i = 1; i <= FAILURES_KEPT + 5; i++)
			library.endpoints.record(
				ran(endpoint.id, { at: NOW + i, outcome: "failed", failure: failure(i) }),
			);
		const kept = library.endpoints.failures("e", { limit: 2000, after: 0 }) ?? [];
		expect(kept).toHaveLength(FAILURES_KEPT);
		expect(kept[0]?.execution_id).toBe(`run-${FAILURES_KEPT + 5}`);
		expect(kept.at(-1)?.execution_id).toBe("run-6");
	});

	it("bucket a duration as PostHog's histogram does, the last bucket unbounded", () => {
		expect(bucketOf(0)).toBe(0);
		expect(bucketOf(10)).toBe(0);
		expect(bucketOf(11)).toBe(1);
		expect(bucketOf(300_000)).toBe(14);
		expect(bucketOf(300_001)).toBe(DURATION_BUCKETS_MS.length - 1);
	});
});
