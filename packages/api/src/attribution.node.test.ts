/**
 * The `attribution` question (API.md §5.70), asked through the API over
 * DuckDB: what a question that says nothing reads, the project's lookback and
 * model (§5.16), the project's own channel types and test account filters on
 * both sides, what is refused, and that an insight can hold one. The rules
 * themselves are held by `@plovent/query`'s `attribution.test.ts`.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { libraryProject } from "./library.fixture.ts";
import { AttributionAnswer, Question } from "./schema.ts";
import { attributionSettingsOf, readsSettings } from "./settings.ts";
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
const NOW = Date.parse("2026-03-01T00:00:00Z");
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

let sessions = 0;
const visit = (
	person: string,
	at: string,
	properties: Json = {},
	more: Partial<Made> = {},
): Made => ({
	person,
	event: "$pageview",
	at,
	session: sessionId(++sessions, at.slice(0, 10)),
	properties: {
		$current_url: "https://shop.example.com/",
		$pathname: "/",
		$host: "shop.example.com",
		$referring_domain: "$direct",
		...properties,
	},
	...more,
});
const bought = (person: string, at: string, revenue: number, more: Partial<Made> = {}): Made => ({
	person,
	event: "purchase",
	at,
	properties: { revenue, currency: "USD" },
	...more,
});

const PAID = { utm_source: "google", utm_medium: "cpc", utm_campaign: "spring" };
const MAIL = { utm_source: "newsletter", utm_medium: "email", utm_campaign: "launch" };

const EVENTS: Made[] = [
	// 80 days before, by an ad; a week before, by the newsletter; then bought.
	visit("p1", "2025-12-01 10:00:00", PAID),
	visit("p1", "2026-02-12 10:00:00", MAIL),
	bought("p1", "2026-02-19 10:00:00", 100),
	// The day before, directly.
	visit("p2", "2026-02-19 09:00:00"),
	bought("p2", "2026-02-20 09:00:00", 50),
	// Never bought.
	visit("p3", "2026-02-20 12:00:00", PAID),
	// The team's own.
	visit("staff", "2026-02-18 12:00:00", MAIL, {
		person_properties: { email: "qa@shop.example.com" },
	}),
	bought("staff", "2026-02-19 12:00:00", 999, {
		person_properties: { email: "qa@shop.example.com" },
	}),
];

/** The events table's files, as pricing reads their manifests: one file over the lookback and the window. */
const FILES = {
	snapshot_id: "1",
	files: [
		{
			content: 0 as const,
			file_size: 50_000_000,
			record_count: 1_000_000,
			ingest: {
				min: Date.parse("2025-11-01T00:00:00Z"),
				max: Date.parse("2026-03-01T00:00:00Z"),
			},
			columns: {
				event: 1_000_000,
				timestamp: 2_000_000,
				__ingest_ts: 1_000_000,
				properties: 30_000_000,
				event_id: 4_000_000,
				person_key: 4_000_000,
				session_id: 4_000_000,
			},
		},
	],
};

async function project(settings?: Json, events: Made[] = EVENTS) {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => NOW,
				engine,
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				...(path.endsWith("?priced") ? { tableFiles: async () => FILES } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	if (settings) {
		const set = await call("PATCH", "/v0/project/settings", settings);
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	}
	const ask = async (question: Json = {}) => {
		const answer = await call("POST", "/v0/query", {
			kind: "attribution",
			conversion_goal: { event: "purchase" },
			...question,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = v.parse(AttributionAnswer, answer.body).results;
		if (!results) throw new Error("a dry run");
		return results;
	};
	return { call, ask };
}

const TEAM = {
	test_account_filters: [
		{ type: "person", key: "email", operator: "not_icontains", value: "@shop.example.com" },
	],
};

describe.skipIf(!hasDuckDb())("attribution, asked through the API", () => {
	it("reads the last 30 days' conversions against 90 days of sessions, by channel type, unless said", async () => {
		const { ask } = await project();
		const got = await ask();
		expect(got).toMatchObject({
			breakdown: "channel_type",
			lookback_days: 90,
			conversions: "all",
			value_property: "revenue",
			models: ["first_touch", "last_touch", "linear", "time_decay", "position_based"],
			order_by: { model: "last_touch", field: "conversions" },
			has_more: false,
		});
		expect(got.totals).toEqual({
			conversions: 3,
			attributed: 3,
			unattributed: 0,
			unlinked: 0,
			value: 1149,
			attributed_value: 1149,
			currencies: 1,
		});
		const rows = Object.fromEntries(got.rows.map((row) => [row.breakdown_value, row]));
		// The ad, 80 days before, was first; the newsletter last.
		expect(rows["Paid Search"]?.first_touch).toMatchObject({ conversions: 1, value: 100 });
		expect(rows["Paid Search"]?.last_touch.conversions).toBe(0);
		expect(rows.Email?.last_touch).toMatchObject({ conversions: 2, value: 1099 });
		expect(rows.Direct?.last_touch).toMatchObject({ conversions: 1, value: 50 });
		// Two came by an ad; one of them bought.
		expect(rows["Paid Search"]?.visitors).toBe(2);
	});

	it("takes the question's own lookback, breakdown, model and value, and pages", async () => {
		const { ask } = await project();
		const short = await ask({ lookback_days: 30, breakdown: "utm_campaign" });
		expect(short.lookback_days).toBe(30);
		// The ad is out of reach: the newsletter is the first touch too.
		const launch = short.rows.find((row) => row.breakdown_value === "launch");
		expect(launch?.first_touch.conversions).toBe(2);
		expect(
			short.rows.find((row) => row.breakdown_value === "spring")?.first_touch.conversions,
		).toBe(0);
		const none = await ask({ value_property: null });
		expect(none.totals.value).toBeNull();
		expect(none.rows[0]?.last_touch.value).toBeNull();
		const first = await ask({ order_by: { model: "first_touch" }, limit: 1 });
		expect(first.order_by).toEqual({ model: "first_touch", field: "conversions" });
		expect(first.rows).toHaveLength(1);
		expect(first.has_more).toBe(true);
		const next = await ask({ order_by: { model: "first_touch" }, limit: 1, offset: 1 });
		expect(next.rows[0]?.breakdown_value).not.toBe(first.rows[0]?.breakdown_value);
		expect(next.totals).toEqual(first.totals);
	});

	it("credits a campaign link by the key a landing address names (§5.71)", async () => {
		const { ask } = await project(undefined, [
			...EVENTS,
			visit("p4", "2026-02-18 10:00:00", {
				$current_url: "https://shop.example.com/pricing?utm_source=newsletter&plv_l=spring",
			}),
			bought("p4", "2026-02-19 10:00:00", 30),
		]);
		const got = await ask({ breakdown: "link" });
		expect(got.breakdown).toBe("link");
		const spring = got.rows.find((row) => row.breakdown_value === "spring");
		expect(spring).toMatchObject({ visitors: 1, influenced_conversions: 1 });
		expect(spring?.last_touch).toMatchObject({ conversions: 1, value: 30 });
		// Every other visit followed no link: the ad's, the newsletter's, the direct one and the team's.
		expect(got.rows.find((row) => row.breakdown_value === null)?.last_touch.conversions).toBe(3);
	});

	it("selects link rows after sharing credit and keeps totals even without a match", async () => {
		const { ask, call } = await project(undefined, [
			visit("p4", "2026-02-16 10:00:00", { $current_url: "https://shop.example.com/?plv_l=alpha" }),
			visit("p4", "2026-02-18 10:00:00", { $current_url: "https://shop.example.com/?plv_l=beta" }),
			bought("p4", "2026-02-19 10:00:00", 30),
		]);
		const question = { breakdown: "link", exclude_unattributed: true };
		const all = await ask(question);
		expect(all.rows[0]?.breakdown_value).toBe("beta");
		const only = await ask({ ...question, link_keys: ["alpha"], limit: 1 });
		expect(only.rows).toEqual([all.rows[1]]);
		expect(only.rows[0]?.linear.conversions).toBe(0.5);
		expect(only.has_more).toBe(false);
		for (const missing of [{ link_keys: ["none"] }, { link_keys: ["alpha"], offset: 1 }]) {
			const empty = await ask({ ...question, ...missing });
			expect(empty.rows).toEqual([]);
			expect(empty.totals).toEqual(all.totals);
		}
		expect(
			(
				await call("POST", "/v0/query", {
					kind: "attribution",
					conversion_goal: { event: "purchase" },
					link_keys: ["alpha"],
				})
			).status,
		).toBe(400);
	});
	it("reads the project's lookback and model where the question says nothing", async () => {
		const { ask, call } = await project({ attribution: { window_days: 30 } });
		expect((await call("GET", "/v0/project/settings")).body.attribution).toEqual({
			window_days: 30,
			model: "last_touch",
		});
		expect((await ask()).lookback_days).toBe(30);
		// One of the two at a time: the other is kept.
		const set = await call("PATCH", "/v0/project/settings", { attribution: { model: "linear" } });
		expect(set.body.attribution).toEqual({ window_days: 30, model: "linear" });
		const got = await ask();
		expect(got.order_by.model).toBe("linear");
		expect(got.lookback_days).toBe(30);
		// The question's own still wins.
		expect((await ask({ lookback_days: 90 })).lookback_days).toBe(90);
	});

	it("leaves the project's test accounts out of both sides", async () => {
		const { ask } = await project(TEAM);
		const got = await ask();
		expect(got.totals).toMatchObject({ conversions: 2, value: 150 });
		const email = got.rows.find((row) => row.breakdown_value === "Email");
		// The team's own visit is no visitor, and their purchase no conversion.
		expect(email).toMatchObject({ visitors: 1 });
		expect(email?.last_touch.conversions).toBe(1);
		const all = await ask({ filter_test_accounts: false });
		expect(all.totals.conversions).toBe(3);
	});

	it("names channels by the project's own rules", async () => {
		const { ask } = await project({
			custom_channel_type_rules: [
				{
					channel_type: "Launch",
					combiner: "AND",
					items: [{ key: "utm_campaign", op: "exact", value: "launch" }],
				},
			],
		});
		const got = await ask();
		expect(got.rows.map((row) => row.breakdown_value)).toContain("Launch");
		expect(got.rows.map((row) => row.breakdown_value)).not.toContain("Email");
	});

	it("prices a dry run and runs nothing, and holds to a budget", async () => {
		const { call } = await project();
		const question = { kind: "attribution", conversion_goal: { event: "purchase" } };
		const dry = await call("POST", "/v0/query?priced", { ...question, dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body).toMatchObject({ kind: "attribution", results: null });
		expect(v.is(AttributionAnswer, dry.body)).toBe(true);
		const meta = dry.body.meta as { estimate: { bytes: number }; sql: string };
		expect(meta.sql).toContain("purchase");
		// The window's conversions twice and the lookback's views once: more than the file's value column alone.
		expect(meta.estimate.bytes).toBeGreaterThan(30_000_000);
		const over = await call("POST", "/v0/query?priced", { ...question, max_bytes: 1_000_000 });
		expect(over.status).toBe(422);
		expect(over.body).toMatchObject({ code: "over_budget", attr: "max_bytes" });
	});

	it("refuses what it cannot answer", async () => {
		const { call } = await project();
		const refused = async (question: Json) => {
			const answer = await call("POST", "/v0/query", { kind: "attribution", ...question });
			expect(answer.status, JSON.stringify(answer.body)).toBe(400);
			return answer.body;
		};
		const goal = { conversion_goal: { event: "purchase" } };
		expect(await refused({})).toMatchObject({ attr: "conversion_goal" });
		expect(await refused({ ...goal, lookback_days: 0 })).toMatchObject({ attr: "lookback_days" });
		expect(await refused({ ...goal, lookback_days: 91 })).toMatchObject({ attr: "lookback_days" });
		expect(await refused({ ...goal, lookback_days: 1.5 })).toMatchObject({
			attr: "lookback_days",
		});
		expect(await refused({ ...goal, breakdown: "browser" })).toMatchObject({ attr: "breakdown" });
		expect(await refused({ ...goal, order_by: { model: "u_shaped" } })).toMatchObject({
			attr: "order_by.model",
		});
		// A filter holds on a conversion as on a view, and a conversion may have no session.
		expect(
			await refused({
				...goal,
				filters: [{ type: "session", key: "$channel_type", operator: "exact", value: ["Direct"] }],
			}),
		).toMatchObject({ type: "validation_error" });
		const settings = await call("PATCH", "/v0/project/settings", {
			attribution: { window_days: 120 },
		});
		expect(settings.status).toBe(400);
		expect(settings.body).toMatchObject({ attr: "attribution.window_days" });
	});

	it("is asked, not saved: an insight holds PostHog's insight kinds", async () => {
		const p = libraryProject(nodeSql(), { at: "2026-03-01T00:00:00Z" });
		const made = await p.call("POST", "/v0/insights", {
			name: "Credit by channel",
			question: { kind: "attribution", conversion_goal: { event: "purchase" } },
		});
		expect(made.status).toBe(400);
		expect(made.body).toMatchObject({ attr: "question.kind" });
		expect(String(made.body.detail)).toContain(
			"`attribution` is asked at `POST /v0/query`, not saved",
		);
	});
});

describe("attribution's settings", () => {
	it("are 90 days and last touch until set, whatever is kept", () => {
		expect(attributionSettingsOf(undefined)).toEqual({ window_days: 90, model: "last_touch" });
		expect(attributionSettingsOf({ window_days: 0, model: "nope" })).toEqual({
			window_days: 90,
			model: "last_touch",
		});
		expect(attributionSettingsOf({ window_days: 7, model: "time_decay" })).toEqual({
			window_days: 7,
			model: "time_decay",
		});
	});

	it("are read by every attribution question, saved or asked", () => {
		const question = { kind: "attribution", conversion_goal: { event: "purchase" } };
		expect(v.is(Question, question)).toBe(true);
		expect(readsSettings(question)).toBe(true);
		expect(readsSettings({ question })).toBe(true);
	});
});
