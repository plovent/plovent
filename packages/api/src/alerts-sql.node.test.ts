/**
 * SQL alerts checked against events (API.md §5.29), held to PostHog's tests
 * of them at `019dfc5109`, each named after PostHog's, a parameterized row
 * as it is named there:
 * - `products/alerts/backend/evaluation/test/test_hogql_extractor_clickhouse.py`,
 *   all 16: a saved window in place of `{filters}`, a capped result failing
 *   loud, and a detector's history paged by its `LIMIT`;
 * - `products/alerts/backend/tests/api/test_alert.py`'s SQL cases:
 *   `test_hogql_alert_survives_insight_update_and_is_listed_on_insight`,
 *   `test_alert_survives_switch_between_alertable_kinds` (trend to SQL, as
 *   written) and `test_simulate_short_sql_history_returns_validation_error`;
 * - `products/alerts/backend/evaluation/test/test_hogql_extractor.py`'s
 *   `test_evaluation_uses_saved_variable_values_not_session_overrides`.
 *
 * PostHog's insight is a `HogQLQuery` and its rows ClickHouse's; here it is a
 * saved `sql` question asked of DuckDB through the real parser, and a check
 * runs as the alert's Workflow runs it (`alerts.fixture.ts`): its rows read
 * as `/v0/sql` answers them, its own `LIMIT` probed one row more. Asserted as
 * PostHog asserts, but where plovent differs by design:
 * - `arrayJoin(range(n))` is n events valued 0 to n−1, read as
 *   `CAST(properties.n AS BIGINT)`; `{filters}` with a saved date range is a
 *   saved `window`, which an SQL insight reading `events` keeps here, so
 *   PostHog's "no saved filters" counts every event under a window that
 *   holds them all.
 * - PostHog calls its extractors directly; here a check records what they
 *   found: an `AlertExtractionError` disables the alert, its reason shown
 *   (`invalid_configuration`), and an `AlertDataUnavailableError` errs and
 *   leaves it enabled.
 * - PostHog's insight calculation answers `has_more: None` for a query with
 *   its own `LIMIT`; an SQL insight's answer here probes it, so `has_more`
 *   says whether rows were left out.
 * - An insight's read embeds no alerts here: `GET /v0/alerts?insight_id=`
 *   lists them.
 *
 * And plovent's own: an SQL insight saved (its variables' defaults, its
 * window) and answered, alone and on a dashboard; `sql:read` on every alert
 * route; what a check read and cost; the daily budget for alert checks;
 * the estimate a write answers; and any-row's breaching rows.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG, MIN_BILLED_BYTES, PRICE_PER_BYTE } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type AlertsProject,
	type AlertsProjectOptions,
	alertsProject,
	type Json,
} from "./alerts.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Sql = ReturnType<typeof nodeSql>;

const LOCAL = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** PostHog's frozen time in its `{filters}` test. */
const NOW = "2026-06-12T12:00:00Z";

/** `arrayJoin(range(n))`: n events valued 0 to n−1, the day before now. */
const valued = (n: number, day = "2026-06-11"): Made[] =>
	Array.from({ length: n }, (_, i) => ({
		person: `p${i}`,
		event: "row",
		at: `${day} 12:00:00`,
		properties: { n: i },
	}));

/** The value column, as `arrayJoin(range(n)) AS value` reads it. */
const VALUE = "CAST(properties.n AS BIGINT) AS value";

/** The tables' files as their manifests would say, for pricing: 2026's arrivals. */
const FILES = {
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: { min: Date.parse("2026-01-01T00:00:00Z"), max: Date.parse("2026-12-31T00:00:00Z") },
			columns: {
				event: 1_000_000,
				timestamp: 2_000_000,
				__ingest_ts: 1_000_000,
				project_id: 1_000_000,
				properties: 30_000_000,
			},
		},
	],
};

/**
 * A project at a frozen instant over these events, its SQL kept to read the
 * object's tables; its questions priced from `FILES` unless it says.
 */
function project(
	events: Made[],
	options: AlertsProjectOptions = {},
): { p: AlertsProject; sql: Sql } {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const sql = nodeSql();
	return {
		p: alertsProject(sql, {
			at: NOW,
			engine,
			build: LOCAL,
			tableFiles: async () => FILES,
			...options,
		}),
		sql,
	};
}

/** An SQL insight saved through the API: its window the last seven days unless given. */
async function sqlInsight(
	p: AlertsProject,
	query: string,
	more: Json = {},
): Promise<Json & { id: number; short_id: string }> {
	const made = await p.call("POST", "/v0/insights", {
		name: "sql insight",
		question: { kind: "sql", query, window: { from: "-7d" }, ...more },
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number; short_id: string };
}

const UPPER = (upper: number) => ({ configuration: { type: "absolute", bounds: { upper } } });

/** An SQL alert made through the API: its config's evaluation and column, its threshold's bounds. */
async function sqlAlert(p: AlertsProject, insight: Json, fields: Json = {}): Promise<Json> {
	const { config, ...rest } = fields;
	const made = await p.call("POST", "/v0/alerts", {
		name: "sql alert",
		insight: insight.id,
		condition: { type: "absolute_value" },
		config: { type: "HogQLAlertConfig", evaluation: "last_row", ...(config as Json | undefined) },
		threshold: UPPER(1_000_000),
		calculation_interval: "daily",
		...rest,
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body;
}

/** A check run now, as the Workflow runs it, and the alert and its newest check read back. */
async function checked(p: AlertsProject, id: unknown): Promise<{ alert: Json; check: Json }> {
	await p.check(String(id));
	const read = await p.call("GET", `/v0/alerts/${String(id)}`);
	expect(read.status, JSON.stringify(read.body)).toBe(200);
	const [check] = read.body.checks as Json[];
	if (!check) throw new Error("the alert has no check");
	return { alert: read.body, check };
}

/** The insight's answer, as `GET …/answer` gives it. */
async function answerOf(p: AlertsProject, id: unknown): Promise<Json> {
	const got = await p.call("GET", `/v0/insights/${String(id)}/answer`);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return (got.body as { answer: Json }).answer;
}

describe.skipIf(!hasDuckDb())("TestHogQLExtractorFiltersPlaceholder", () => {
	it("test_filters_placeholder_with_and_without_saved_filters", async () => {
		const events: Made[] = [
			...[0, 1, 2].map((i) => ({
				person: `recent_${i}`,
				event: "signup",
				at: "2026-06-11 12:00:00",
			})),
			...[0, 1].map((i) => ({ person: `old_${i}`, event: "signup", at: "2026-06-01 12:00:00" })),
		];
		const { p } = project(events);
		// A saved window: only the 3 events within it count.
		const recent = await sqlInsight(p, "SELECT count(*) AS n FROM events WHERE event = 'signup'");
		const first = await checked(p, (await sqlAlert(p, recent)).id);
		expect(first.check.error).toBeNull();
		expect(first.check.calculated_value).toBe(3);
		// A window over every event: all of them count.
		const all = await sqlInsight(p, "SELECT count(*) AS n FROM events WHERE event = 'signup'", {
			window: { from: "-30d" },
		});
		const second = await checked(p, (await sqlAlert(p, all)).id);
		expect(second.check.error).toBeNull();
		expect(second.check.calculated_value).toBe(5);
	});
});

describe.skipIf(!hasDuckDb())("TestHogQLThresholdTruncation", () => {
	it.each([
		["last_row", "", "newest rows are missing and the alert would check the wrong row"],
		["any_row", "", "a breach could go unnoticed"],
		["last_row", " LIMIT 100", "newest rows are missing"],
		["any_row", " LIMIT 3", "a breach could go unnoticed"],
	])(
		"test_a_capped_threshold_result_fails_loud: %s%s",
		async (evaluation, sqlLimit, expectedError) => {
			const { p } = project(valued(150));
			const insight = await sqlInsight(
				p,
				`SELECT ${VALUE} FROM events ORDER BY value ASC${sqlLimit}`,
			);
			const alert = await sqlAlert(p, insight, {
				name: "threshold truncation",
				config: { evaluation, column: "value" },
			});
			const { alert: after, check } = await checked(p, alert.id);
			// An `AlertExtractionError`: the alert is disabled, the reason shown.
			expect(check.state).toBe("Errored");
			expect(check.error).toMatchObject({ code: "invalid_configuration" });
			expect(String((check.error as Json).message)).toContain(expectedError);
			expect(after.enabled).toBe(false);
		},
	);
});

describe.skipIf(!hasDuckDb())("TestHogQLDetectorPagination", () => {
	it.each([
		// Last-row scores the newest row, so a cut tail is a configuration error, and the
		// detector needs its window and one more: the history and the point it scores.
		["last_row", 99, 30, null, null],
		["last_row", 169, 168, null, "newest rows are missing and the alert would check the wrong row"],
		["last_row", 169, 168, 100, "Raise the LIMIT to at least 169"],
		["last_row", 150, 30, 100, "newest rows are missing"],
		["last_row", 501, 168, 501, null],
		["last_row", 501, 168, 502, null],
		// First-row reads the head, which a cut tail never touches, but needs enough history.
		["first_row", 501, 30, null, null],
		["first_row", 501, 30, 100, null],
		["first_row", 501, 168, null, "row limit cut the result"],
		["first_row", 10, 168, 100, "Raise the LIMIT to at least 169"],
		// Any-row's rows are unrelated entities, not a time series: detectors refuse it.
		["any_row", 99, 30, null, "isn't supported for any-row"],
	] as const)(
		"test_detector_checks_paginated_history: %s %s rows window %s limit %s",
		async (evaluation, rowCount, window, explicitLimit, expectedError) => {
			const { p } = project(valued(rowCount));
			const direction = evaluation === "first_row" ? "DESC" : "ASC";
			const sqlLimit = explicitLimit === null ? "" : ` LIMIT ${explicitLimit}`;
			const insight = await sqlInsight(
				p,
				`SELECT ${VALUE} FROM events ORDER BY value ${direction}${sqlLimit}`,
			);
			// The insight's own answer: its LIMIT's rows, or 100; whether rows were left out, proven.
			const shown = explicitLimit ?? 100;
			const answer = (await answerOf(p, insight.id)).results as Json;
			expect((answer.rows as unknown[]).length).toBe(Math.min(rowCount, shown));
			expect(answer.has_more).toBe(rowCount > shown);
			const saved = (await p.call("GET", `/v0/insights/${insight.id}`)).body.question;

			const made = await p.call("POST", "/v0/alerts", {
				name: "detector pagination",
				insight: insight.id,
				condition: { type: "absolute_value" },
				config: { type: "HogQLAlertConfig", evaluation, column: "value" },
				threshold: { configuration: { type: "absolute" } },
				detector_config: { type: "mad", threshold: 0.95, window },
				calculation_interval: "daily",
			});
			if (evaluation === "any_row") {
				// Refused when it is made, as PostHog's config validation refuses it; the
				// extractor refuses it too, for one made otherwise.
				expect(made.status, JSON.stringify(made.body)).toBe(400);
				expect(String(made.body.detail)).toContain(expectedError);
				return;
			}
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			const { alert, check } = await checked(p, made.body.id);
			if (expectedError === null) {
				expect(check.error).toBeNull();
				// The newest point survives the window's cut.
				expect(check.calculated_value).toBe(rowCount - 1);
				expect(alert.enabled).toBe(true);
			} else {
				expect(check.state).toBe("Errored");
				expect(check.error).toMatchObject({ code: "invalid_configuration" });
				expect(String((check.error as Json).message)).toContain(expectedError);
				expect(alert.enabled).toBe(false);
			}
			// The check changed nothing it read: the answer and the saved question are as they were.
			const again = (await answerOf(p, insight.id)).results as Json;
			expect(again.rows).toEqual(answer.rows);
			expect((await p.call("GET", `/v0/insights/${insight.id}`)).body.question).toEqual(saved);
		},
	);
});

describe.skipIf(!hasDuckDb())("TestAlert (test_alert.py's SQL cases)", () => {
	it("test_hogql_alert_survives_insight_update_and_is_listed_on_insight", async () => {
		const { p } = project(valued(3));
		const insight = await sqlInsight(p, "SELECT count(*) AS n FROM events");
		const alert = await sqlAlert(p, insight, { threshold: UPPER(100), name: "sql alert" });
		// Listed beside its insight: an insight's read embeds no alerts here.
		const listed = await p.call("GET", `/v0/alerts?insight_id=${insight.id}`);
		expect((listed.body.alerts as Json[]).map((one) => one.id)).toEqual([alert.id]);
		// Changed while it stays SQL, the insight keeps its alert.
		const changed = await p.call("PATCH", `/v0/insights/${insight.id}`, {
			question: {
				kind: "sql",
				query: "SELECT count(*) + 1 AS n FROM events",
				window: { from: "-7d" },
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${String(alert.id)}`)).status).toBe(200);
		// Changed to a kind no alert can watch, it takes its alert with it.
		const unalertable = await p.call("PATCH", `/v0/insights/${insight.id}`, {
			question: { kind: "stickiness", series: [{ event: "$pageview" }] },
		});
		expect(unalertable.status, JSON.stringify(unalertable.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${String(alert.id)}`)).status).toBe(404);
	});

	it("test_alert_survives_switch_between_alertable_kinds", async () => {
		// A trend switched to SQL leaves the alert's config mismatched, but the alert stays: its
		// next check disables it, saying why.
		const { p } = project(valued(3));
		const trends = await p.call("POST", "/v0/insights", {
			question: { kind: "trend", series: [{ event: "$pageview" }], interval: "day" },
		});
		expect(trends.status, JSON.stringify(trends.body)).toBe(201);
		const alert = await p.call("POST", "/v0/alerts", {
			insight: trends.body.id,
			condition: { type: "absolute_value" },
			config: { type: "TrendsAlertConfig", series_index: 0 },
			threshold: UPPER(100),
			name: "trends alert",
		});
		expect(alert.status, JSON.stringify(alert.body)).toBe(201);
		const switched = await p.call("PATCH", `/v0/insights/${String(trends.body.id)}`, {
			question: { kind: "sql", query: "SELECT count(*) AS n FROM events", window: { from: "-7d" } },
		});
		expect(switched.status, JSON.stringify(switched.body)).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${String(alert.body.id)}`)).status).toBe(200);
		const { alert: after, check } = await checked(p, alert.body.id);
		expect(after.enabled).toBe(false);
		expect(check.state).toBe("Errored");
		// Its reason is kept, though not one the API shows its owner, as PostHog's `ValueError` is not.
		const kept = await p.library.alert(String(alert.body.id), { limit: 1, offset: 0 });
		expect(kept?.checks?.[0]?.error?.message).toBe(
			"Alert's insight query kind 'HogQLQuery' is not supported (only TrendsQuery)",
		);
	});

	it("test_simulate_short_sql_history_returns_validation_error", async () => {
		const { p, sql } = project([]);
		const insight = await sqlInsight(p, "SELECT 1 AS value", { window: undefined });
		const response = await p.call("POST", "/v0/alerts/simulate", {
			insight: insight.id,
			detector_config: { type: "zscore", threshold: 0.9, window: 30 },
			config: { type: "HogQLAlertConfig", evaluation: "last_row", column: "value" },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(String(response.body.detail)).toContain("needs at least");
		expect(sql.exec("SELECT count(*) AS n FROM alert_checks").toArray()[0]?.n).toBe(0);
	});
});

describe.skipIf(!hasDuckDb())("test_hogql_extractor.py", () => {
	it("test_evaluation_uses_saved_variable_values_not_session_overrides", async () => {
		// A check splices the variables' saved defaults: nothing a session sets reaches it.
		const events: Made[] = [
			...[0, 1].map((i) => ({ person: `s${i}`, event: "signed_up", at: "2026-06-11 12:00:00" })),
			...[0, 1, 2].map((i) => ({ person: `v${i}`, event: "$pageview", at: "2026-06-11 12:00:00" })),
		];
		const { p } = project(events);
		const insight = await sqlInsight(p, "SELECT count(*) AS n FROM events WHERE event = :name", {
			variables: { name: { type: "string", default: "signed_up" } },
		});
		const { check } = await checked(p, (await sqlAlert(p, insight)).id);
		expect(check.error).toBeNull();
		expect(check.calculated_value).toBe(2);
	});
});

describe.skipIf(!hasDuckDb())("an SQL insight (plovent's own)", () => {
	it("is saved with its version, each variable with its default, and a window where it reads events", async () => {
		const { p } = project(valued(3));
		const saved = await sqlInsight(p, "SELECT count(*) AS n FROM events WHERE event = :name", {
			variables: { name: { type: "string", default: "row" } },
		});
		expect(saved.question).toEqual({
			v: 1,
			kind: "sql",
			query: "SELECT count(*) AS n FROM events WHERE event = :name",
			window: { from: "-7d" },
			variables: { name: { type: "string", default: "row" } },
		});
		const noDefault = await p.call("POST", "/v0/insights", {
			question: {
				kind: "sql",
				query: "SELECT count(*) AS n FROM events WHERE event = :name",
				window: { from: "-7d" },
				variables: { name: { type: "string" } },
			},
		});
		expect(noDefault.status, JSON.stringify(noDefault.body)).toBe(400);
		expect(noDefault.body).toMatchObject({ attr: "question.variables.name.default" });
		const noWindow = await p.call("POST", "/v0/insights", {
			question: { kind: "sql", query: "SELECT count(*) AS n FROM events" },
		});
		expect(noWindow.status, JSON.stringify(noWindow.body)).toBe(400);
		expect(noWindow.body).toMatchObject({ code: "missing_field", attr: "question.window" });
		const listed = await p.call("GET", "/v0/insights?kind=sql");
		expect((listed.body.insights as Json[]).map((one) => one.id)).toEqual([saved.id]);
	});

	it("is answered as `/v0/sql` answers, whole: 100 rows unless its own LIMIT says", async () => {
		const { p } = project(valued(150));
		const unlimited = await answerOf(
			p,
			(await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`)).id,
		);
		expect(unlimited.kind).toBe("sql");
		const rows = (unlimited.results as Json).rows as unknown[][];
		expect(rows).toHaveLength(100);
		expect(rows[0]).toEqual([0]);
		expect((unlimited.results as Json).has_more).toBe(true);
		expect((unlimited.results as Json).columns).toEqual(["value"]);
		const limited = (
			await answerOf(
				p,
				(await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value LIMIT 25`)).id,
			)
		).results as Json;
		expect(limited.rows as unknown[]).toHaveLength(25);
		expect(limited.has_more).toBe(true);
		const all = (
			await answerOf(
				p,
				(await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value LIMIT 200`)).id,
			)
		).results as Json;
		expect(all.rows as unknown[]).toHaveLength(150);
		expect(all.has_more).toBe(false);
	});

	it("needs `sql:read` to be answered, as `/v0/sql` does", async () => {
		const { p } = project(valued(3));
		const insight = await sqlInsight(p, "SELECT count(*) AS n FROM events");
		const counts = await p.issue(["insight:read", "query:read"]);
		const refused = await p.call("GET", `/v0/insights/${insight.id}/answer`, undefined, counts);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(JSON.stringify(refused.body)).toContain("sql:read");
		const sqlToken = await p.issue(["insight:read", "sql:read"]);
		const answered = await p.call("GET", `/v0/insights/${insight.id}/answer`, undefined, sqlToken);
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		expect(((answered.body.answer as Json).results as Json).rows).toEqual([[3]]);
	});

	it("takes a dashboard's window in place of its own, and no other layer", async () => {
		const events: Made[] = [
			...[0, 1, 2].map((i) => ({ person: `r${i}`, event: "signup", at: "2026-06-11 12:00:00" })),
			...[0, 1].map((i) => ({ person: `o${i}`, event: "signup", at: "2026-06-01 12:00:00" })),
		];
		const { p } = project(events);
		const insight = await sqlInsight(p, "SELECT count(*) AS n FROM events");
		const dashboard = await p.call("POST", "/v0/dashboards", {
			name: "dashboard",
			filters: {
				window: { from: "2026-05-30" },
				filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
			},
		});
		expect(dashboard.status, JSON.stringify(dashboard.body)).toBe(201);
		const placed = await p.call(
			"POST",
			`/v0/dashboards/${String(dashboard.body.id)}/create_insight_tile`,
			{ insight: insight.id },
		);
		expect(placed.status, JSON.stringify(placed.body)).toBe(201);
		const answers = await p.call("GET", `/v0/dashboards/${String(dashboard.body.id)}/answers`);
		expect(answers.status, JSON.stringify(answers.body)).toBe(200);
		const [tile] = answers.body.tiles as Json[];
		if (!tile) throw new Error("the dashboard has no tile");
		expect((tile.question as Json).window).toEqual({ from: "2026-05-30" });
		expect((tile.question as Json).filters).toBeUndefined();
		expect(((tile.answer as Json).results as Json).rows).toEqual([[5]]);
		// Alone, its own window.
		expect(((await answerOf(p, insight.id)).results as Json).rows).toEqual([[3]]);
	});
});

describe.skipIf(!hasDuckDb())("an SQL alert's routes need `sql:read` (plovent's own)", () => {
	it("is made, read, listed, changed, deleted, tested and simulated only with `sql:read`", async () => {
		const { p } = project(valued(40));
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		const body = {
			name: "sql alert",
			insight: insight.id,
			condition: { type: "absolute_value" },
			config: { type: "HogQLAlertConfig", evaluation: "last_row" },
			threshold: UPPER(100),
		};
		const writer = await p.issue(["alert:write", "query:read", "insight:read"]);
		const made = await p.call("POST", "/v0/alerts", body, writer);
		expect(made.status, JSON.stringify(made.body)).toBe(403);
		expect(JSON.stringify(made.body)).toContain("sql:read");
		const alert = await sqlAlert(p, insight, { threshold: UPPER(100) });
		const id = String(alert.id);
		const reader = await p.issue(["alert:read", "query:read", "insight:read"]);
		const listed = await p.call("GET", "/v0/alerts", undefined, reader);
		expect(listed.body.alerts).toEqual([]);
		expect((await p.call("GET", `/v0/alerts/${id}`, undefined, reader)).status).toBe(404);
		expect((await p.call("PATCH", `/v0/alerts/${id}`, { name: "renamed" }, writer)).status).toBe(
			403,
		);
		expect((await p.call("DELETE", `/v0/alerts/${id}`, undefined, writer)).status).toBe(404);
		expect((await p.call("POST", `/v0/alerts/${id}/test-delivery`, undefined, writer)).status).toBe(
			404,
		);
		const simulated = await p.call(
			"POST",
			"/v0/alerts/simulate",
			{ insight: insight.id, detector_config: { type: "threshold", upper_bound: 10 } },
			reader,
		);
		expect(simulated.status, JSON.stringify(simulated.body)).toBe(403);
		const sqlReader = await p.issue(["alert:read", "sql:read"]);
		const seen = await p.call("GET", "/v0/alerts", undefined, sqlReader);
		expect((seen.body.alerts as Json[]).map((one) => one.id)).toEqual([alert.id]);
		expect((await p.call("GET", `/v0/alerts/${id}`, undefined, sqlReader)).status).toBe(200);
	});
});

describe.skipIf(!hasDuckDb())("what an SQL alert's checks read (plovent's own)", () => {
	it("records each check's bytes and its bill, and adds them to the day's reads", async () => {
		const { p, sql } = project(valued(3));
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		const alert = await sqlAlert(p, insight);
		const { check } = await checked(p, alert.id);
		expect(check.error).toBeNull();
		const bytes = check.scanned_bytes as number;
		expect(bytes).toBeGreaterThan(0);
		expect(check.cost_usd).toBeCloseTo(Math.max(bytes, MIN_BILLED_BYTES) * PRICE_PER_BYTE, 12);
		const day = Math.floor(Date.parse(NOW) / 86_400_000) * 86_400_000;
		expect(sql.exec("SELECT bytes FROM alert_reads WHERE day = ?", day).toArray()[0]?.bytes).toBe(
			bytes,
		);
		// A second check, the day's reads with it.
		p.later(60_000);
		await checked(p, alert.id);
		expect(sql.exec("SELECT bytes FROM alert_reads WHERE day = ?", day).toArray()[0]?.bytes).toBe(
			2 * bytes,
		);
	});

	it("records nothing read where it asked nothing: a threshold without bounds, refused before it asks", async () => {
		const { p, sql } = project(valued(3));
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		const alert = await sqlAlert(p, insight);
		// Its bounds taken off in its table, as PostHog's ORM writes one no serializer checked.
		const row = sql
			.exec<{ threshold: string }>("SELECT threshold FROM alerts WHERE id = ?", String(alert.id))
			.toArray()[0] as { threshold: string };
		sql.exec(
			"UPDATE alerts SET threshold = ? WHERE id = ?",
			JSON.stringify({ ...JSON.parse(row.threshold), configuration: { type: "absolute" } }),
			String(alert.id),
		);
		const { alert: after, check } = await checked(p, alert.id);
		expect(after.enabled).toBe(false);
		expect(check.calculated_value).toBeNull();
		expect(check.scanned_bytes).toBeNull();
		expect(check.cost_usd).toBeNull();
	});

	it("holds every check to ALERTS_DAILY_BYTES: one over what is left errs, enabled, due again", async () => {
		// The object reads the day's budget on its own clock, so this project is on today's.
		const now = Date.now();
		const today = new Date(now).toISOString().slice(0, 10);
		const priced = project(valued(3, today));
		priced.p.travel(new Date(now).toISOString());
		const insight = await sqlInsight(priced.p, `SELECT ${VALUE} FROM events ORDER BY value`, {
			window: { from: "-1d" },
		});
		const first = await checked(priced.p, (await sqlAlert(priced.p, insight)).id);
		const bytes = first.check.scanned_bytes as number;
		expect(bytes).toBeGreaterThan(0);
		// A deployment whose day holds one check and a half of these.
		const { engine, done } = madeEngine(valued(3, today));
		cleanups.push(done);
		const sql = nodeSql();
		const p = alertsProject(sql, {
			at: new Date(now).toISOString(),
			engine,
			build: LOCAL,
			tableFiles: async () => FILES,
			objectEnv: { ALERTS_DAILY_BYTES: Math.floor(1.5 * bytes) },
		});
		const second = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`, {
			window: { from: "-1d" },
		});
		const alert = await sqlAlert(p, second);
		const fits = await checked(p, alert.id);
		expect(fits.check.error).toBeNull();
		expect(fits.check.scanned_bytes).toBe(bytes);
		p.later(60_000);
		// Errs at once: a refusal another try would not change is not tried again.
		expect(await p.check(String(alert.id))).toEqual(["prepare", "evaluate", "record", "notify"]);
		const read = await p.call("GET", `/v0/alerts/${String(alert.id)}`);
		const over = { alert: read.body, check: (read.body.checks as Json[])[0] as Json };
		expect(over.check.state).toBe("Errored");
		expect(over.check.scanned_bytes).toBeNull();
		expect(over.alert.enabled).toBe(true);
		// Its reason is plovent's own, so the owner is shown it, as PostHog shows its own reasons.
		expect(over.check.error).toEqual({
			code: "daily_budget",
			message: `Over the daily budget: the project's alert checks have read about ${bytes} bytes today, and this one would read about ${bytes} more: ALERTS_DAILY_BYTES is ${Math.floor(1.5 * bytes)}`,
		});
	});
});

describe.skipIf(!hasDuckDb())("an SQL alert's write is priced (plovent's own)", () => {
	it("answers the estimate of one check, and a day of them at its cadence", async () => {
		const { p } = project(valued(3));
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		const alert = await sqlAlert(p, insight);
		const estimate = alert.estimate as Json;
		expect(estimate.bytes).toBeGreaterThan(0);
		expect(estimate.checks_per_day).toBe(1);
		expect(estimate.cost_usd_per_day).toBeCloseTo(estimate.cost_usd as number, 12);
		const hourly = await p.call("PATCH", `/v0/alerts/${String(alert.id)}`, {
			calculation_interval: "hourly",
		});
		expect(hourly.status, JSON.stringify(hourly.body)).toBe(200);
		expect((hourly.body.estimate as Json).checks_per_day).toBe(24);
		expect((hourly.body.estimate as Json).cost_usd_per_day).toBeCloseTo(
			24 * (estimate.cost_usd as number),
			12,
		);
		// A read has no estimate: only a write does.
		expect((await p.call("GET", `/v0/alerts/${String(alert.id)}`)).body.estimate).toBeUndefined();
	});

	it("refuses one whose check would read past what one question may, before it is kept", async () => {
		const { p } = project(valued(3), { env: { QUERY_MAX_BYTES: "1000" } });
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		const made = await p.call("POST", "/v0/alerts", {
			name: "sql alert",
			insight: insight.id,
			condition: { type: "absolute_value" },
			config: { type: "HogQLAlertConfig", evaluation: "last_row" },
			threshold: UPPER(100),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(422);
		expect(made.body).toMatchObject({ code: "over_budget" });
		expect((await p.call("GET", "/v0/alerts")).body.alerts).toEqual([]);
	});

	it("answers no estimate where the deployment cannot price a question", async () => {
		const { p } = project(valued(3), { tableFiles: undefined });
		const insight = await sqlInsight(p, `SELECT ${VALUE} FROM events ORDER BY value`);
		expect((await sqlAlert(p, insight)).estimate).toBeNull();
	});
});

describe.skipIf(!hasDuckDb())("any-row SQL alerts (plovent's own)", () => {
	it("fires on every breaching row, keeping them on the check", async () => {
		const rates: Array<[string, number]> = [
			["BR", 0.5],
			["DE", 0.4],
			["FR", 0.3],
			["US", 0.1],
		];
		const events: Made[] = rates.map(([country, rate]) => ({
			person: country,
			event: "rate",
			at: "2026-06-11 12:00:00",
			properties: { country, rate },
		}));
		const { p } = project(events, {
			targets: () => [{ id: "d1", name: "Webhook", destination_type: "webhook" }],
		});
		const insight = await sqlInsight(
			p,
			"SELECT properties.country AS country, CAST(properties.rate AS DOUBLE) AS error_rate FROM events ORDER BY country",
		);
		const alert = await sqlAlert(p, insight, {
			config: { evaluation: "any_row" },
			threshold: UPPER(0.25),
		});
		const { alert: after, check } = await checked(p, alert.id);
		expect(after.state).toBe("Firing");
		expect(check.calculated_value).toBe(0.5);
		expect(check.triggered_metadata).toEqual({
			breaching_rows: [
				{ label: "BR", value: 0.5 },
				{ label: "DE", value: 0.4 },
				{ label: "FR", value: 0.3 },
			],
			breaching_row_count: 3,
		});
		const firing = p.emitted.find((sent) => sent.event === "$insight_alert_firing");
		expect(firing?.properties.breaches).toBe(
			[
				"The SQL insight value (BR) (0.5) is more than upper threshold (0.25)",
				"The SQL insight value (DE) (0.4) is more than upper threshold (0.25)",
				"The SQL insight value (FR) (0.3) is more than upper threshold (0.25)",
			].join("\n"),
		);
	});
});
