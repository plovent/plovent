/**
 * Web analytics' frustration metrics, PostHog's "Frustrating pages": the
 * `FrustrationMetrics` breakdown of `WebStatsTableQuery`
 * (`stats_table_strategies.py` at `6e7cc9f`), asked as `web_stats` with
 * `breakdown: "frustration_metrics"`. PostHog asserts no value of its live
 * query, its one value test being skipped
 * (`test_web_stats_frustration_lazy_precompute.py`): the fixture is its, and
 * each answer is derived from its source, as are the cases after it.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

async function ask(
	events: Made[],
	question: Json,
	settings?: Json,
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	const now = Date.parse("2024-01-15T12:00:00Z");
	if (settings) await flags.changeProjectSettings(settings, now);
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({ kind: "web_stats", breakdown: "frustration_metrics", ...question }),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => now,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

interface Row {
	breakdown_value: string;
	rage_clicks: [number, number | null];
	dead_clicks: [number, number | null];
	errors: [number, number | null];
	fill_fraction: number | null;
}

async function pages(events: Made[], question: Json = {}, settings?: Json) {
	const answer = await ask(events, question, settings);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as { rows: Row[]; has_more: boolean };
}

const at = (
	person: string,
	session: string | null,
	event: string,
	time: string,
	pathname?: string,
): Made => ({
	person,
	event,
	at: time,
	session,
	properties: pathname === undefined ? {} : { $pathname: pathname, $host: "example.com" },
});

const JANUARY = { window: { from: "2024-01-01", to: "2024-01-07" } };

describe.skipIf(!hasDuckDb())(
	"the frustration metrics, as PostHog's web analytics counts them",
	() => {
		const s1 = sessionId(1, "2024-01-02");
		const s2 = sessionId(2, "2024-01-03");
		// PostHog's lazy precompute test's fixture.
		const BUGGY = [
			at("p1", s1, "$pageview", "2024-01-02T10:00:00Z", "/buggy"),
			at("p1", s1, "$rageclick", "2024-01-02T10:00:05Z", "/buggy"),
			at("p1", s1, "$exception", "2024-01-02T10:00:08Z", "/buggy"),
			at("p2", s2, "$pageview", "2024-01-03T11:00:00Z", "/ok"),
		];

		it("counts each page's rage clicks, dead clicks and errors, and no page without one: _setup_frustration_events", async () => {
			expect(await pages(BUGGY, JANUARY)).toEqual({
				rows: [
					{
						breakdown_value: "/buggy",
						rage_clicks: [1, null],
						dead_clicks: [0, null],
						errors: [1, null],
						fill_fraction: null,
					},
				],
				has_more: false,
			});
		});

		it("counts by event time without a comparison, a session's or not", async () => {
			const got = await pages(
				[
					at("p1", null, "$dead_click", "2024-01-03T10:00:00Z", "/a"),
					at("p1", s1, "$dead_click", "2024-01-03T10:00:00Z", "/a"),
				],
				JANUARY,
			);
			expect(got.rows.map((row) => [row.breakdown_value, row.dead_clicks])).toEqual([
				["/a", [2, null]],
			]);
		});

		it("counts in the period a session began in, with one: a session begun the day before counts before", async () => {
			const before = sessionId(9, "2024-01-07");
			const events = [
				at("p1", before, "$pageview", "2024-01-07T23:59:00Z", "/a"),
				at("p1", before, "$rageclick", "2024-01-08T00:01:00Z", "/a"),
				// In no session: in neither period.
				at("p2", null, "$rageclick", "2024-01-08T09:00:00Z", "/a"),
			];
			const got = await pages(events, {
				window: { from: "2024-01-08", to: "2024-01-14" },
				compare: true,
			});
			expect(got.rows.map((row) => [row.breakdown_value, row.rage_clicks])).toEqual([
				["/a", [0, 1]],
			]);
		});

		it("leaves out an event without a page", async () => {
			const got = await pages([at("p1", s1, "$exception", "2024-01-02T10:00:00Z")], JANUARY);
			expect(got.rows).toEqual([]);
		});

		it("cleans pages by the project's filters, where asked", async () => {
			const events = [
				at("p1", s1, "$rageclick", "2024-01-02T10:00:00Z", "/user/1"),
				at("p2", s2, "$rageclick", "2024-01-03T10:00:00Z", "/user/2"),
			];
			const settings = { path_cleaning_filters: [{ regex: "\\/user\\/\\d+", alias: "/user/:id" }] };
			const got = await pages(events, { ...JANUARY, do_path_cleaning: true }, settings);
			expect(got.rows.map((row) => [row.breakdown_value, row.rage_clicks])).toEqual([
				["/user/:id", [2, null]],
			]);
		});

		describe("ordered as PostHog's: errors, then rage clicks, then dead clicks", () => {
			const events = [
				at("p1", s1, "$rageclick", "2024-01-02T10:00:00Z", "/rage"),
				at("p1", s1, "$rageclick", "2024-01-02T10:00:01Z", "/rage"),
				at("p1", s1, "$exception", "2024-01-02T10:00:02Z", "/error"),
				at("p1", s1, "$dead_click", "2024-01-02T10:00:03Z", "/dead"),
				at("p1", s1, "$dead_click", "2024-01-02T10:00:04Z", "/dead"),
				at("p1", s1, "$dead_click", "2024-01-02T10:00:05Z", "/dead"),
			];
			const order = async (question: Json) =>
				(await pages(events, { ...JANUARY, ...question })).rows.map((row) => row.breakdown_value);

			it("by default", async () => {
				expect(await order({})).toEqual(["/error", "/rage", "/dead"]);
			});

			it("by the one asked first, as PostHog's precomputed table orders them", async () => {
				expect(await order({ order_by: { field: "dead_clicks" } })).toEqual([
					"/dead",
					"/error",
					"/rage",
				]);
			});

			it("a page at a time", async () => {
				const got = await pages(events, { ...JANUARY, limit: 1 });
				expect(got.rows.map((row) => row.breakdown_value)).toEqual(["/error"]);
				expect(got.has_more).toBe(true);
			});
		});

		it("leaves out the test accounts' events, where asked", async () => {
			const events = [
				{
					...at("p1", s1, "$rageclick", "2024-01-02T10:00:00Z", "/a"),
					person_properties: { email: "a@posthog.com" },
				},
				at("p2", s2, "$rageclick", "2024-01-03T10:00:00Z", "/a"),
			];
			const settings = {
				test_account_filters: [
					{ type: "person", key: "email", operator: "not_icontains", value: "@posthog.com" },
				],
			};
			const got = await pages(events, { ...JANUARY, filter_test_accounts: true }, settings);
			expect(got.rows.map((row) => row.rage_clicks)).toEqual([[1, null]]);
		});

		it("refuses what is not its, as PostHog ignores it", async () => {
			for (const [question, attr] of [
				[{ include_bounce_rate: true }, "include_bounce_rate"],
				[{ include_host: true }, "include_host"],
				[{ conversion_goal: { event: "signed_up" } }, "conversion_goal"],
				[{ order_by: { field: "visitors" } }, "order_by.field"],
			] as const) {
				const refused = await ask(BUGGY, { ...JANUARY, ...question });
				expect(refused.status, JSON.stringify(question)).toBe(400);
				expect(refused.body).toMatchObject({ attr });
			}
			const elsewhere = await ask(BUGGY, {
				...JANUARY,
				breakdown: "page",
				order_by: { field: "errors" },
			});
			expect(elsewhere.body).toMatchObject({ attr: "order_by.field" });
		});
	},
);
