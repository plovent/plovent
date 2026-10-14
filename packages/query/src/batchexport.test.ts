/**
 * A batch export's events, through DuckDB: the events that arrived in the
 * run's window, as PostHog's export query chooses them (`products/
 * batch_exports/backend/tests/temporal/test_batch_exports.py` at `6e7cc9f`:
 * `test_iter_records_can_exclude_events`, `…_can_include_events`, and
 * `…_ignores_timestamp_predicates`' default half), with PostHog's columns.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { batchExportEvents } from "./batchexport.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import { type FixtureEvent, writeFixture } from "./questions.fixture.ts";

const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const at = (iso: string) => Date.parse(iso);
const START = at("2024-01-01T10:00:00Z");
const END = at("2024-01-01T11:00:00Z");

function event(
	id: string,
	name: string,
	timestamp: string,
	ingested: string,
	properties: Record<string, unknown> = {},
): FixtureEvent {
	return {
		event_id: id,
		event: name,
		timestamp: at(timestamp),
		ingested_at: at(ingested),
		person_key: "p1",
		session_id: null,
		url: null,
		browser: null,
		properties,
		person_properties: { email: "ada@example.com", plan: id === "e2" ? "pro" : "free" },
	};
}

describe.skipIf(!hasDuckDb())("a batch export's events", () => {
	let dir = "";
	let engine: DuckDbEngine;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "batchexport-"));
		const events = [
			event("e1", "$pageview", "2024-01-01T10:10:00Z", "2024-01-01T10:10:01Z", {
				$current_url: "https://a.example/x",
			}),
			event("e2", "signed_up", "2024-01-01T09:55:00Z", "2024-01-01T10:05:00Z"),
			event("e3", "$feature_flag_called", "2024-01-01T10:20:00Z", "2024-01-01T10:20:01Z"),
			// Arrived after the window, though dated in it.
			event("e4", "$pageview", "2024-01-01T10:59:00Z", "2024-01-01T11:00:01Z"),
			// Arrived in the window, dated eight days before it: past the lookback.
			event("e5", "$pageview", "2023-12-24T09:00:00Z", "2024-01-01T10:30:00Z"),
			// Dated six days before it: within.
			event("e6", "$pageview", "2023-12-26T10:00:00Z", "2024-01-01T10:40:00Z"),
		];
		engine = new DuckDbEngine({
			tables: writeFixture(
				{ events, overrides: new Map(), overrideRows: [], persons: [], groups: [], heatmaps: [] },
				dir,
			),
		});
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const ids = async (spec: Parameters<typeof batchExportEvents>[0]) =>
		(await engine.run(batchExportEvents(spec, local))).rows
			.map((row) => (row as { uuid: string }).uuid)
			.sort();

	it("chooses by arrival, within PostHog's lookback", async () => {
		expect(await ids({ start: START, end: END })).toEqual(["e1", "e2", "e3", "e6"]);
	});

	it("answers PostHog's S3 columns, properties as the SDK sent them", async () => {
		const rows = (
			await engine.run(batchExportEvents({ start: START, end: END, include: ["$pageview"] }, local))
		).rows as Record<string, unknown>[];
		const row = rows.find((one) => one.uuid === "e1") as Record<string, unknown>;
		expect(Object.keys(row)).toEqual([
			"uuid",
			"timestamp",
			"_inserted_at",
			"created_at",
			"event",
			"properties",
			"distinct_id",
			"person_properties",
			"elements_chain",
			"person_id",
		]);
		expect(JSON.parse(row.properties as string)).toMatchObject({
			$current_url: "https://a.example/x",
		});
		expect(JSON.parse(row.person_properties as string)).toEqual({
			email: "ada@example.com",
			plan: "free",
		});
	});

	it("test_iter_records_can_include_events and _exclude_events", async () => {
		expect(await ids({ start: START, end: END, include: ["signed_up"] })).toEqual(["e2"]);
		expect(await ids({ start: START, end: END, exclude: ["$feature_flag_called"] })).toEqual([
			"e1",
			"e2",
			"e6",
		]);
	});

	it("filters by a person property as the event saw it", async () => {
		const spec = {
			start: START,
			end: END,
			filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] } as never,
		};
		expect(await ids(spec)).toEqual(["e2"]);
	});

	it("from the beginning of time, everything that arrived before the end", async () => {
		expect(await ids({ start: null, end: END })).toEqual(["e1", "e2", "e3", "e5", "e6"]);
	});
});
