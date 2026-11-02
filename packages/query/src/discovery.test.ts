/**
 * Discovery's queries: what they read, that R2 SQL's grammar allows them, and
 * — through DuckDB, over a handful of events made here — what they answer.
 * Each also ran against R2 SQL on the test deployment on 2026-09-25; see the
 * module's header for the timings.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect, R2SQL } from "./dialect.ts";
import {
	eventNames,
	eventProperties,
	eventPropertyValues,
	groupProperties,
	groupPropertyValues,
	personProperties,
	personPropertyValues,
	promotedColumn,
	promotedProperties,
} from "./discovery.ts";
import { DuckDbEngine } from "./duckdb.ts";

const WINDOW = { from: new Date("2026-09-21T00:00:00Z"), to: new Date("2026-09-22T00:00:00Z") };

describe("discovery's SQL", () => {
	it("reads a property from a column only when ingest promoted it, whatever it is named", () => {
		expect(promotedColumn("$current_url")).toBe("url");
		for (const key of ["toString", "constructor", "__proto__", "$groups", "$elements_chain"]) {
			expect(promotedColumn(key), key).toBeNull();
		}
	});

	const plans = () => [
		eventNames({ window: WINDOW }, { project: "test" }),
		eventProperties({ window: WINDOW, events: ["$pageview"] }, { project: "test" }),
		promotedProperties({ window: WINDOW }, { project: "test" }),
		personProperties({ project: "test" }),
		eventPropertyValues(
			{ window: WINDOW, key: "$browser", search: "chr", limit: 10 },
			{ project: "test" },
		),
		personPropertyValues({ key: "plan", search: "pro", limit: 10 }, { project: "test" }),
		groupProperties("company", { project: "test" }),
		groupPropertyValues(
			"company",
			{ key: "industry", search: "fin", limit: 10 },
			{ project: "test" },
		),
	];

	it("is all R2 SQL allows, and prunes on arrival wherever it reads events", () => {
		for (const plan of plans()) {
			expect(checkDialect(plan.sql), plan.sql).toEqual([]);
			if (plan.tables.length === 0) expect(plan.sql).toContain("__ingest_ts >=");
		}
	});

	it("reads a window's late arrivals too, where the late index found them", () => {
		const late = () => [
			{ from: new Date("2026-09-25T06:00:00Z"), to: new Date("2026-09-25T07:00:00Z") },
		];
		for (const plan of [
			eventNames({ window: WINDOW }, { project: "test", late }),
			eventProperties({ window: WINDOW, events: ["$pageview"] }, { project: "test", late }),
			promotedProperties({ window: WINDOW }, { project: "test", late }),
			eventPropertyValues(
				{ window: WINDOW, key: "$browser", limit: 10 },
				{ project: "test", late },
			),
		]) {
			expect(checkDialect(plan.sql), plan.sql).toEqual([]);
			expect(plan.sql).toContain(
				"OR (__ingest_ts >= TIMESTAMP '2026-09-25 05:55:00.000' AND __ingest_ts < TIMESTAMP '2026-09-25 07:05:00.000')",
			);
		}
	});

	it("lists a JSON column's keys from a select list, the one place R2 SQL runs unnest", () => {
		const { sql } = eventProperties({ window: WINDOW }, { project: "test" });
		// A document at a time, each within Basin SQL's cap on JSON (`json.ts`).
		expect(sql).toContain(`unnest(${R2SQL.jsonPartKeys("part")}) AS k`);
		expect(sql).toContain(`unnest(coalesce(${R2SQL.jsonParts("properties")}, `);
		// Each event as many as it stands for (`weight`).
		expect(sql).toContain(
			`sum(CASE WHEN (${R2SQL.jsonNumber("part", "k")}) IS NOT NULL THEN w ELSE 0 END)`,
		);
		expect(sql).not.toContain("UNION");
	});

	it("reads a promoted property from its column, where the JSON has nothing for it", () => {
		const url = eventPropertyValues(
			{ window: WINDOW, key: "$current_url", limit: 5 },
			{ project: "test" },
		);
		expect(url.sql).toContain("SELECT url AS value");
		expect(url.reads).toContain("url");
		expect(url.reads).not.toContain("properties");
		expect(promotedProperties({ window: WINDOW }, { project: "test" }).sql).toContain(
			"sum(CASE WHEN (url) IS NOT NULL THEN coalesce(sample_interval, 1) ELSE 0 END)",
		);
	});

	it("searches literally: nothing in the text is a wildcard", () => {
		const { sql } = eventPropertyValues(
			{ window: WINDOW, key: "k", search: "50%_off", limit: 5 },
			{ project: "test" },
		);
		expect(sql).toContain(
			`strpos(lower(${R2SQL.jsonText("properties", "'k'")}), lower('50%_off')) > 0`,
		);
	});
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe.skipIf(!hasDuckDb())("discovery's answers, through DuckDB", () => {
	let dir = "";
	let engine: DuckDbEngine;
	const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
	const rows = async (plan: Parameters<DuckDbEngine["run"]>[0]) => (await engine.run(plan)).rows;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "discovery-"));
		const events = join(dir, "events.parquet");
		const persons = join(dir, "persons.parquet");
		const groups = join(dir, "groups.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * FROM (VALUES
				('$pageview', TIMESTAMP '2026-09-21 10:00:00', '{"price":12.5,"paid":true,"signup_at":"2026-09-01T10:00:00Z"}', 'https://ex.com/pricing', 'web', 'Chrome'),
				('$pageview', TIMESTAMP '2026-09-21 11:00:00', '{"price":3}', 'https://ex.com/', 'web', 'Safari'),
				('signup', TIMESTAMP '2026-09-21 12:00:00', '{"paid":false}', NULL, 'web', 'Chrome'),
				('$pageview', TIMESTAMP '2026-09-25 12:00:00', '{}', 'https://ex.com/late', 'web', 'Edge')
			) AS t(event, timestamp, properties, url, lib, browser)
			CROSS JOIN (SELECT NULL::VARCHAR AS referrer, NULL::VARCHAR AS session_id, NULL::VARCHAR AS window_id,
			                   NULL::VARCHAR AS lib_version, NULL::VARCHAR AS decision_id, NULL::VARCHAR AS os,
			                   NULL::VARCHAR AS country, NULL::VARCHAR AS region, NULL::VARCHAR AS city,
			                   NULL::VARCHAR AS device_type, NULL::VARCHAR AS host, NULL::VARCHAR AS pathname,
			                   NULL::VARCHAR AS referring_domain, NULL::VARCHAR AS utm_source, NULL::VARCHAR AS utm_medium, NULL::VARCHAR AS utm_campaign, NULL::VARCHAR AS utm_term, NULL::VARCHAR AS utm_content,
			                   NULL::INTEGER AS sample_interval) n)
			 TO '${events}' (FORMAT PARQUET);
			 -- The project's, and another's sharing the table: the same events, other values.
			 COPY (SELECT timestamp AS __ingest_ts, 'test' AS project_id, * FROM read_parquet('${events}')
			       UNION ALL
			       SELECT timestamp AS __ingest_ts, 'other' AS project_id,
			              * REPLACE ('{"leaked":1}' AS properties, 'https://other.example/' AS url, 'Leaked' AS browser)
			       FROM read_parquet('${events}'))
			 TO '${events}.tmp' (FORMAT PARQUET);`,
		]);
		execFileSync("mv", [`${events}.tmp`, events]);
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT 'test' AS project_id, * FROM (VALUES
				('a', 1, '{"plan":"free","email":"a@ex.com"}', false),
				('a', 2, '{"plan":"pro","email":"a@ex.com","seats":3}', false),
				('b', 1, '{"plan":"pro"}', false),
				('c', 1, '{"plan":"gone"}', true)
			) AS t(id, version, properties, is_deleted)
			UNION ALL
			-- Another project's people, the same ids among them, and newer.
			SELECT 'other' AS project_id, * FROM (VALUES
				('a', 9, '{"plan":"leaked","leaked":1}', false),
				('c', 9, '{"plan":"leaked"}', false),
				('d', 1, '{"plan":"leaked"}', false)
			) AS t(id, version, properties, is_deleted)) TO '${persons}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, * FROM (VALUES
				('company', 'c1', 1, '{"industry":"tech","seats":5}'),
				('company', 'c1', 2, '{"industry":"finance","seats":7}'),
				('company', 'c2', 1, '{"industry":"finance"}'),
				('team', 't1', 1, '{"size":"small","industry":"none"}')
			) AS t(group_type, group_key, version, properties)
			UNION ALL
			-- Another project's groups, the same keys among them, and newer.
			SELECT 'other' AS project_id, * FROM (VALUES
				('company', 'c1', 9, '{"industry":"leaked","leaked":1}'),
				('company', 'c9', 1, '{"industry":"leaked"}')
			) AS t(group_type, group_key, version, properties)) TO '${groups}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({ tables: { events, persons, groups } });
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("names each event in the window, with how many and the latest", async () => {
		expect(await rows(eventNames({ window: WINDOW }, local))).toEqual([
			{ event: "$pageview", events: 2, last_seen: "2026-09-21 11:00:00" },
			{ event: "signup", events: 1, last_seen: "2026-09-21 12:00:00" },
		]);
	});

	it("lists property keys with what their values were", async () => {
		const found = await rows(eventProperties({ window: WINDOW }, local));
		const byKey = Object.fromEntries(found.map((row) => [row.key, row]));
		// `$browser` is in a column of its own, counted with the others below.
		expect(byKey.$browser).toBeUndefined();
		expect(byKey.price).toMatchObject({ present: 2, nonnull: 2, numbers: 2 });
		expect(byKey.paid).toMatchObject({ present: 2, booleans: 2 });
		expect(byKey.signup_at).toMatchObject({ present: 1, sample: "2026-09-01T10:00:00Z" });
		const pageviews = await rows(eventProperties({ window: WINDOW, events: ["signup"] }, local));
		expect(pageviews.map((row) => row.key).sort()).toEqual(["paid"]);
	});

	it("says which promoted columns had values", async () => {
		const [row] = await rows(promotedProperties({ window: WINDOW }, local));
		expect(row).toMatchObject({
			url_present: 2,
			lib_present: 3,
			referrer_present: 0,
			browser_present: 3,
			os_present: 0,
		});
	});

	it("counts a property's values, commonest first, and searches them", async () => {
		expect(
			await rows(eventPropertyValues({ window: WINDOW, key: "$browser", limit: 10 }, local)),
		).toEqual([
			{ value: "Chrome", n: 2 },
			{ value: "Safari", n: 1 },
		]);
		expect(
			await rows(
				eventPropertyValues({ window: WINDOW, key: "$browser", search: "SAF", limit: 10 }, local),
			),
		).toEqual([{ value: "Safari", n: 1 }]);
		expect(
			await rows(eventPropertyValues({ window: WINDOW, key: "$current_url", limit: 1 }, local)),
		).toHaveLength(1);
	});

	it("reads people as they are now: each one's latest version, merged-away ones left out", async () => {
		const keys = await rows(personProperties(local));
		expect(Object.fromEntries(keys.map((row) => [row.key, row.present]))).toEqual({
			plan: 2,
			email: 1,
			seats: 1,
		});
		expect(await rows(personPropertyValues({ key: "plan", limit: 10 }, local))).toEqual([
			{ value: "pro", n: 2 },
		]);
	});

	it("reads groups of one type as they are now: each one's latest version", async () => {
		const keys = await rows(groupProperties("company", local));
		expect(Object.fromEntries(keys.map((row) => [row.key, row.present]))).toEqual({
			industry: 2,
			seats: 1,
		});
		expect(keys.find((row) => row.key === "seats")).toMatchObject({ numbers: 1 });
		expect(
			await rows(groupPropertyValues("company", { key: "industry", limit: 10 }, local)),
		).toEqual([{ value: "finance", n: 2 }]);
		expect(
			await rows(groupPropertyValues("team", { key: "industry", search: "NO", limit: 10 }, local)),
		).toEqual([{ value: "none", n: 1 }]);
	});

	it("lists only the project's own: another sharing the tables sees only its own", async () => {
		// The answers above are the project `test`'s alone; these, the other's.
		const other = { ...local, project: "other" };
		expect(await rows(eventNames({ window: WINDOW }, other))).toEqual([
			{ event: "$pageview", events: 2, last_seen: "2026-09-21 11:00:00" },
			{ event: "signup", events: 1, last_seen: "2026-09-21 12:00:00" },
		]);
		const keys = await rows(eventProperties({ window: WINDOW }, other));
		expect(keys.map((row) => row.key)).toEqual(["leaked"]);
		expect(
			await rows(eventPropertyValues({ window: WINDOW, key: "$browser", limit: 10 }, other)),
		).toEqual([{ value: "Leaked", n: 3 }]);
		expect(await rows(personPropertyValues({ key: "plan", limit: 10 }, other))).toEqual([
			{ value: "leaked", n: 3 },
		]);
		expect(
			await rows(groupPropertyValues("company", { key: "industry", limit: 10 }, other)),
		).toEqual([{ value: "leaked", n: 2 }]);
		// A project with nothing in the tables lists nothing.
		expect(await rows(eventNames({ window: WINDOW }, { ...local, project: "none" }))).toEqual([]);
	});
});
