/**
 * A batch export's query as Basin SQL takes it, and run in DataFusion, its
 * engine, with the rows DuckDB answers. PostHog's own cases are
 * `batchexport.test.ts`'s.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { batchExportEvents } from "./batchexport.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import { arrivalOf, type FixtureEvent, writeFixture } from "./questions.fixture.ts";
import { unkept } from "./project.fixture.ts";

const at = (iso: string) => Date.parse(iso);
const START = at("2024-01-01T10:00:00Z");
const END = at("2024-01-01T11:00:00Z");

function event(
	id: string,
	name: string,
	timestamp: string,
	ingested: string,
	extra: Partial<FixtureEvent> = {},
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
		properties: {},
		person_properties: { email: "ada@example.com", plan: id === "e2" ? "pro" : "free" },
		...extra,
	};
}

/** Events in and out of the window, and properties whose text needs escaping. */
const EVENTS: FixtureEvent[] = [
	event("e1", "$pageview", "2024-01-01T10:10:00Z", "2024-01-01T10:10:01Z", {
		url: "https://a.example/x",
		session_id: "0190a0b0-0000-7000-8000-000000000001",
		properties: {
			$current_url: "https://a.example/x",
			$browser: "Firefox",
			plan: 3,
			nested: { a: [1, "two"] },
		},
		elements_chain: 'a:href="/x"nth-child="1"',
	}),
	event("e2", "signed_up", "2024-01-01T09:55:00Z", "2024-01-01T10:05:00Z", {
		properties: { quote: 'say "hi"\\ok', line: "one\ntwo", tab: "\t" },
		groups: { company: "c1" },
	}),
	event("e3", "$feature_flag_called", "2024-01-01T10:20:00Z", "2024-01-01T10:20:01Z", {
		properties: {
			$feature_flag: "beta",
			$lib: "posthog-js",
			$lib_version: "1.435.6",
			utm_source: "news",
		},
	}),
	// Arrived after the window, though dated in it.
	event("e4", "$pageview", "2024-01-01T10:59:00Z", "2024-01-01T11:00:01Z"),
	// Arrived in the window, dated eight days before it: past the lookback.
	event("e5", "$pageview", "2023-12-24T09:00:00Z", "2024-01-01T10:30:00Z"),
	// Dated six days before it: within.
	event("e6", "$pageview", "2023-12-26T10:00:00Z", "2024-01-01T10:40:00Z", {
		properties: { $os: "Mac OS X", $device_type: "Desktop", $host: "a.example", $pathname: "/x" },
	}),
];

/** The events as DataFusion takes them, as `writeFixture` writes them for DuckDB. */
function fusionTables(events: FixtureEvent[]): Record<string, FusionTable> {
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const from = (e: FixtureEvent, key: string) => {
		const value = e.properties[key];
		return value === undefined || value === null
			? null
			: typeof value === "string"
				? value
				: JSON.stringify(value);
	};
	const derived = {
		referrer: "$referrer",
		window_id: "$window_id",
		lib: "$lib",
		lib_version: "$lib_version",
		os: "$os",
		device_type: "$device_type",
		host: "$host",
		pathname: "$pathname",
		referring_domain: "$referring_domain",
		utm_source: "utm_source",
		utm_medium: "utm_medium",
		utm_campaign: "utm_campaign",
		utm_term: "utm_term",
		utm_content: "utm_content",
		country: "$geoip_country_code",
		region: "$geoip_subdivision_1_name",
		city: "$geoip_city_name",
	};
	return {
		events: projectTable({
			columns: {
				event_id: "string",
				event: "string",
				timestamp: "timestamp",
				ingested_at: "timestamp",
				__ingest_ts: "timestamp",
				person_key: "string",
				distinct_id: "string",
				person_id: "string",
				elements_chain: "string",
				session_id: "string",
				url: "string",
				browser: "string",
				decision_id: "string",
				...Object.fromEntries(Object.keys(derived).map((column) => [column, "string" as const])),
				properties: "string",
				person_properties: "string",
				groups: "string",
			},
			rows: events.map((e) => ({
				event_id: e.event_id,
				event: e.event,
				timestamp: iso(e.timestamp),
				ingested_at: iso(e.ingested_at ?? e.timestamp + 1000),
				__ingest_ts: iso(arrivalOf(e)),
				person_key: e.person_key,
				distinct_id: `d-${e.person_key}`,
				person_id: `p-${e.person_key}`,
				elements_chain: e.elements_chain ?? null,
				session_id: e.session_id,
				url: e.url ?? from(e, "$current_url"),
				browser: e.browser ?? from(e, "$browser"),
				decision_id: null,
				...Object.fromEntries(
					Object.entries(derived).map(([column, key]) => [column, from(e, key)]),
				),
				properties: JSON.stringify(e.properties),
				person_properties: JSON.stringify(e.person_properties),
				groups: JSON.stringify(e.groups ?? {}),
			})),
		}),
	};
}

/** What a run asks: the window, events chosen or not, filters, from the beginning of time. */
const SPECS: Array<[string, Parameters<typeof batchExportEvents>[0]]> = [
	["the window", { start: START, end: END }],
	["only $pageview", { start: START, end: END, include: ["$pageview"] }],
	["not $feature_flag_called", { start: START, end: END, exclude: ["$feature_flag_called"] }],
	[
		"a person property as the event saw it",
		{
			start: START,
			end: END,
			filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] } as never,
		},
	],
	[
		"an event property",
		{
			start: START,
			end: END,
			filters: { type: "event", key: "$browser", operator: "exact", value: ["Firefox"] } as never,
		},
	],
	["from the beginning of time", { start: null, end: END }],
];

describe("a batch export's query, as Basin SQL takes it", () => {
	for (const [name, spec] of SPECS) {
		it(name, () => {
			const plan = batchExportEvents(spec, { project: "test", dialect: "r2sql" });
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("a batch export's query, in both engines", () => {
	const dir = mkdtempSync(join(tmpdir(), "batchexport-dialect-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const engine = new DuckDbEngine({
		tables: writeFixture(
			{
				events: EVENTS,
				overrides: new Map(),
				overrideRows: [],
				persons: [],
				groups: [],
				heatmaps: [],
			},
			dir,
		),
	});
	const tables = fusionTables(EVENTS);
	// Each engine writes a timestamp its own way: compared as instants.
	const instants = (rows: Array<Record<string, unknown>>) =>
		comparable(
			rows.map((row) => ({
				...row,
				...Object.fromEntries(
					["timestamp", "_inserted_at", "created_at"].map((key) => {
						const text = String(row[key]).replace(" ", "T");
						return [
							key,
							new Date(/Z|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`).toISOString(),
						];
					}),
				),
			})),
		);

	for (const [name, spec] of SPECS) {
		it(name, async () => {
			const duck = instants(
				(
					await engine.run(
						batchExportEvents(spec, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" }),
					)
				).rows as Array<Record<string, unknown>>,
			);
			const fusion = instants(
				datafusionWith(
					batchExportEvents(spec, { project: "test", catalog: LOCAL_CATALOG, dialect: "r2sql" })
						.sql,
					tables,
				),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
