/**
 * The project's settings (API.md §5.16), set through the API and read by the
 * questions that ask for them, as PostHog's tests read its team's at
 * `6e7cc9f`: `test_account_filters` by `filterTestAccounts` in trends,
 * funnels, retention, stickiness, lifecycle, paths, the box plot and
 * calendar heatmap, the web overview and stats table and the persons list;
 * `path_cleaning_filters` by paths' `pathReplacements`, web stats'
 * `doPathCleaning`, `is_cleaned_path_exact` and trends'
 * `breakdown_path_cleaning`; and `customChannelTypeRules` wherever a
 * session's channel type is read. Answers come from DuckDB.
 */

import { execFileSync } from "node:child_process";
import { AGENT_CALLS_DEFAULTS, GUARDRAIL_DEFAULTS, MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadePerson, madeEngine, sessionId } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_WRITES_DEFAULTS } from "./agentpolicy.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { DEFAULT_TEST_ACCOUNT_FILTERS, TEST_FILTERED_KINDS } from "./settings.ts";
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

interface Answer {
	status: number;
	body: Json;
}

interface Options {
	persons?: MadePerson[];
	/** The project's settings, set through the API before the question. */
	settings?: Json;
	setup?: (flags: MemoryFlagStore) => Promise<unknown>;
	now?: string;
}

/** A project of these events, asked through the API: settings set first, then each call. */
async function project(events: Made[], options: Options = {}) {
	const { engine, done } = madeEngine(events, [], options.persons ?? []);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	await options.setup?.(flags);
	const tokens = new MemoryTokenStore();
	const now = Date.parse(options.now ?? "2026-01-01T00:00:00Z");
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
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
				now: () => now,
				engine,
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	if (options.settings) {
		const set = await call("PATCH", "/v0/project/settings", options.settings);
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	}
	return { call, flags };
}

/** A question's results, asked of a project of these events. */
async function ask(events: Made[], question: Json, options: Options = {}): Promise<Json> {
	const { call } = await project(events, options);
	const answer = await call("POST", "/v0/query", question);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.results as Json;
}

/** PostHog's tests' team: anyone with a `@posthog.com` email is a test account. */
const POSTHOG_TEST_FILTERS = [
	{ type: "person", key: "email", value: "@posthog.com", operator: "not_icontains" },
];
const TESTS = { test_account_filters: POSTHOG_TEST_FILTERS };

/** Session replay's settings, none set (`replay-settings.node.test.ts`). */
/** Cookieless mode's, consent's and the privacy notice's, until set (API.md §5.46): stateful, the default countries, unknown asked, no one named. */
const CONSENT_DEFAULTS = {
	cookieless_server_hash_mode: 2,
	consent_required: null,
	consent_required_unknown_country: true,
	consent_strict_countries: null,
	consent_strict_counting: "pages",
	consent_privacy_signal: "count",
	consent_before_answer: "hash",
	consent_visit_countries: null,
	consent_hash_countries: null,
	consent_cookie_countries: null,
	privacy_controller: null,
	privacy_contact: null,
};

const REPLAY_UNSET = {
	session_recording_sample_rate: null,
	monthly_budget: null,
	session_recording_minimum_duration_milliseconds: null,
	session_recording_linked_flag: null,
	session_recording_network_payload_capture_config: null,
	session_recording_masking_config: null,
	session_recording_url_trigger_config: [],
	session_recording_url_blocklist_config: [],
	session_recording_event_trigger_config: [],
	session_recording_trigger_match_type_config: null,
	session_recording_trigger_groups: null,
	session_replay_config: null,
	capture_performance_opt_in: false,
};

describe("the project's settings", () => {
	it("are none until set, but for the local development hosts' events, as test traffic", async () => {
		const { call } = await project([]);
		const got = await call("GET", "/v0/project/settings");
		expect(got).toEqual({
			status: 200,
			body: {
				test_account_filters: [...DEFAULT_TEST_ACCOUNT_FILTERS],
				// On until set false: Plovent's default, where PostHog's is off (§5.16).
				test_account_filters_default_checked: true,
				path_cleaning_filters: [],
				custom_channel_type_rules: [],
				surveys_opt_in: false,
				// On until set false: Plovent's default, where PostHog's is off (§5.16).
				autocapture_exceptions_opt_in: true,
				source_map_hosts: [],
				site_hosts: [],
				audit_pages_per_day: 200,
				inspect_per_day: 100,
				indexnow: false,
				indexnow_key: null,
				ai_visibility_prompts: 25,
				ai_visibility_daily_usd: 1,
				ai_visibility_brand: null,
				ai_visibility_country: "US",
				ai_visibility_language: "en",
				// What its site's own server vouched for, and what the deployment acts on: none yet.
				site_hosts_learned: [],
				site_hosts_trusted: { source: null, hosts: [] },
				autocapture_opt_out: false,
				base_currency: "USD",
				revenue_analytics: { filter_test_accounts: false, events: [] },
				...REPLAY_UNSET,
				...CONSENT_DEFAULTS,
				agent_writes: AGENT_WRITES_DEFAULTS,
				guardrails: GUARDRAIL_DEFAULTS,
				agent_calls: AGENT_CALLS_DEFAULTS,
				slot_checks: { render: true, renders_per_day: 50, vision: false },
				attribution: { window_days: 90, model: "last_touch" },
				links: { site_path: null, former_site_paths: [], agent_hosts: [] },
			},
		});
	});

	it("change a setting at a time, keeping the rest", async () => {
		const { call } = await project([]);
		const rules = [
			{
				channel_type: "Newsletter",
				combiner: "OR",
				items: [
					{ key: "utm_source", op: "exact", value: ["substack", "buttondown"] },
					{ key: "referring_domain", op: "icontains", value: "mail" },
				],
			},
		];
		expect((await call("PATCH", "/v0/project/settings", TESTS)).body).toEqual({
			...TESTS,
			test_account_filters_default_checked: true,
			path_cleaning_filters: [],
			custom_channel_type_rules: [],
			surveys_opt_in: false,
			autocapture_exceptions_opt_in: true,
			source_map_hosts: [],
			site_hosts: [],
			audit_pages_per_day: 200,
			inspect_per_day: 100,
			indexnow: false,
			indexnow_key: null,
			ai_visibility_prompts: 25,
			ai_visibility_daily_usd: 1,
			ai_visibility_brand: null,
			ai_visibility_country: "US",
			ai_visibility_language: "en",
			site_hosts_learned: [],
			site_hosts_trusted: { source: null, hosts: [] },
			autocapture_opt_out: false,
			base_currency: "USD",
			revenue_analytics: { filter_test_accounts: false, events: [] },
			...REPLAY_UNSET,
			...CONSENT_DEFAULTS,
			agent_writes: AGENT_WRITES_DEFAULTS,
			guardrails: GUARDRAIL_DEFAULTS,
			agent_calls: AGENT_CALLS_DEFAULTS,
			slot_checks: { render: true, renders_per_day: 50, vision: false },
			attribution: { window_days: 90, model: "last_touch" },
			links: { site_path: null, former_site_paths: [], agent_hosts: [] },
		});
		const cleaning = [{ regex: "\\/user\\/\\d+", alias: "/user/:id" }];
		await call("PATCH", "/v0/project/settings", { path_cleaning_filters: cleaning });
		await call("PATCH", "/v0/project/settings", { custom_channel_type_rules: rules });
		await call("PATCH", "/v0/project/settings", { surveys_opt_in: true });
		await call("PATCH", "/v0/project/settings", { autocapture_exceptions_opt_in: false });
		// Hosts as listed, in lower case, each once (§5.22).
		await call("PATCH", "/v0/project/settings", {
			source_map_hosts: ["CDN.example.com", " *.assets.example.org ", "cdn.example.com"],
		});
		await call("PATCH", "/v0/project/settings", {
			site_hosts: ["WWW.example.com", "shop.example.com", "www.example.com"],
		});
		await call("PATCH", "/v0/project/settings", { autocapture_opt_out: true });
		// The daily site audit's pages a day (§5.72): 1 to 1,000.
		expect(
			(await call("PATCH", "/v0/project/settings", { audit_pages_per_day: 1001 })).status,
		).toBe(400);
		await call("PATCH", "/v0/project/settings", { audit_pages_per_day: 500 });
		// URL Inspection's URLs a day (§5.72): 0 for none, at most Google's 2,000 a day.
		expect((await call("PATCH", "/v0/project/settings", { inspect_per_day: 2001 })).status).toBe(
			400,
		);
		expect((await call("PATCH", "/v0/project/settings", { inspect_per_day: -1 })).status).toBe(400);
		await call("PATCH", "/v0/project/settings", { inspect_per_day: 0 });
		await call("PATCH", "/v0/project/settings", { test_account_filters_default_checked: false });
		expect((await call("GET", "/v0/project/settings")).body).toEqual({
			...TESTS,
			test_account_filters_default_checked: false,
			path_cleaning_filters: cleaning,
			custom_channel_type_rules: rules,
			surveys_opt_in: true,
			autocapture_exceptions_opt_in: false,
			source_map_hosts: ["cdn.example.com", "*.assets.example.org"],
			// The site's own hosts, the main one first, each once (`seocheck.ts`' `ownHosts`).
			site_hosts: ["www.example.com", "shop.example.com"],
			audit_pages_per_day: 500,
			inspect_per_day: 0,
			indexnow: false,
			indexnow_key: null,
			ai_visibility_prompts: 25,
			ai_visibility_daily_usd: 1,
			ai_visibility_brand: null,
			ai_visibility_country: "US",
			ai_visibility_language: "en",
			// Read only beside it: nothing its site's server vouched for, and the setting's own acted on.
			site_hosts_learned: [],
			site_hosts_trusted: {
				source: "site_hosts",
				hosts: ["www.example.com", "shop.example.com"],
			},
			autocapture_opt_out: true,
			base_currency: "USD",
			revenue_analytics: { filter_test_accounts: false, events: [] },
			...REPLAY_UNSET,
			...CONSENT_DEFAULTS,
			agent_writes: AGENT_WRITES_DEFAULTS,
			guardrails: GUARDRAIL_DEFAULTS,
			agent_calls: AGENT_CALLS_DEFAULTS,
			slot_checks: { render: true, renders_per_day: 50, vision: false },
			attribution: { window_days: 90, model: "last_touch" },
			links: { site_path: null, former_site_paths: [], agent_hosts: [] },
		});
		await call("PATCH", "/v0/project/settings", { test_account_filters: [] });
		expect((await call("GET", "/v0/project/settings")).body).toMatchObject({
			test_account_filters: [],
			path_cleaning_filters: cleaning,
		});
	});

	it("say what a browser's privacy signal means where consent is asked: counted, unless the project takes it as a no", async () => {
		const { call } = await project([]);
		expect((await call("GET", "/v0/project/settings")).body).toMatchObject({
			consent_privacy_signal: "count",
		});
		const set = await call("PATCH", "/v0/project/settings", { consent_privacy_signal: "refuse" });
		expect(set.body).toMatchObject({ consent_privacy_signal: "refuse" });
		// Another setting's change keeps it.
		const kept = await call("PATCH", "/v0/project/settings", { consent_strict_counting: "none" });
		expect(kept.body).toMatchObject({ consent_privacy_signal: "refuse" });
	});

	it("say how a visitor not yet asked is counted: as PostHog's cookieless mode counts everyone, unless the project counts by country", async () => {
		const { call } = await project([]);
		expect((await call("GET", "/v0/project/settings")).body).toMatchObject({
			consent_before_answer: "hash",
		});
		const set = await call("PATCH", "/v0/project/settings", {
			consent_before_answer: "by_country",
		});
		expect(set.status).toBe(200);
		expect(set.body).toMatchObject({ consent_before_answer: "by_country" });
		// Another setting's change keeps it, and the lists it reads are kept whichever it says.
		const kept = await call("PATCH", "/v0/project/settings", { consent_strict_countries: ["AT"] });
		expect(kept.body).toMatchObject({
			consent_before_answer: "by_country",
			consent_strict_countries: ["AT"],
		});
		const back = await call("PATCH", "/v0/project/settings", { consent_before_answer: "hash" });
		expect(back.body).toMatchObject({
			consent_before_answer: "hash",
			consent_strict_countries: ["AT"],
		});
	});

	it("say where a cookieless visit's experiment variants are kept for it", async () => {
		const { call } = await project([]);
		const set = await call("PATCH", "/v0/project/settings", {
			consent_visit_countries: ["GB", "IE", "GB"],
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toMatchObject({ consent_visit_countries: ["GB", "IE"] });
		const none = await call("PATCH", "/v0/project/settings", { consent_visit_countries: [] });
		expect(none.body).toMatchObject({ consent_visit_countries: [] });
		const reset = await call("PATCH", "/v0/project/settings", { consent_visit_countries: null });
		expect(reset.body).toMatchObject({ consent_visit_countries: null });
		const refused = await call("PATCH", "/v0/project/settings", {
			consent_visit_countries: ["gb"],
		});
		expect(refused.status).toBe(400);
	});

	it("say where a visitor not yet asked is counted by the daily hash and where by the count cookie", async () => {
		const { call } = await project([]);
		const set = await call("PATCH", "/v0/project/settings", {
			consent_hash_countries: ["FR", "FR"],
			consent_cookie_countries: ["GB", "PL"],
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toMatchObject({
			consent_hash_countries: ["FR"],
			consent_cookie_countries: ["GB", "PL"],
		});
		const none = await call("PATCH", "/v0/project/settings", { consent_cookie_countries: [] });
		expect(none.body).toMatchObject({
			consent_hash_countries: ["FR"],
			consent_cookie_countries: [],
		});
		const reset = await call("PATCH", "/v0/project/settings", {
			consent_hash_countries: null,
			consent_cookie_countries: null,
		});
		expect(reset.body).toMatchObject({
			consent_hash_countries: null,
			consent_cookie_countries: null,
		});
		const refused = await call("PATCH", "/v0/project/settings", { consent_hash_countries: ["fr"] });
		expect(refused.status).toBe(400);
	});

	it("say where counting without cookies before a yes is contested, and how it is counted there", async () => {
		const { call } = await project([]);
		const set = await call("PATCH", "/v0/project/settings", {
			consent_strict_countries: ["AT", "DE", "AT"],
			consent_strict_counting: "none",
		});
		expect(set.body).toMatchObject({
			consent_strict_countries: ["AT", "DE"],
			consent_strict_counting: "none",
		});
		const reset = await call("PATCH", "/v0/project/settings", { consent_strict_countries: null });
		expect(reset.body).toMatchObject({
			consent_strict_countries: null,
			consent_strict_counting: "none",
		});
		for (const [body, attr] of [
			[{ consent_strict_countries: ["de"] }, "consent_strict_countries[0]"],
			[{ consent_strict_counting: "visitors" }, "consent_strict_counting"],
			[{ consent_privacy_signal: "ignore" }, "consent_privacy_signal"],
			[{ consent_before_answer: "strict" }, "consent_before_answer"],
		] as const) {
			const got = await call("PATCH", "/v0/project/settings", body);
			expect(got.status, JSON.stringify(got.body)).toBe(400);
			expect(got.body.attr).toBe(attr);
		}
	});

	it("refuse what a question could not read", async () => {
		const { call } = await project([]);
		const refused = async (body: Json, attr: string) => {
			const got = await call("PATCH", "/v0/project/settings", body);
			expect(got.status, JSON.stringify(got.body)).toBe(400);
			expect(got.body.attr).toBe(attr);
		};
		await refused(
			{ path_cleaning_filters: [{ regex: "(?<=a)b", alias: "x" }] },
			"path_cleaning_filters[0].regex",
		);
		// A host, not a URL, a path or a pattern of another shape.
		for (const host of ["https://cdn.example.com", "cdn.example.com/x", "a*.example.com", ""]) {
			await refused({ source_map_hosts: [host] }, "source_map_hosts[0]");
		}
		const rule = (item: Json) => ({
			custom_channel_type_rules: [{ channel_type: "Mine", combiner: "AND", items: [item] }],
		});
		await refused(
			rule({ key: "utm_source", op: "exact" }),
			"custom_channel_type_rules[0].items[0].value",
		);
		await refused(
			rule({ key: "utm_source", op: "icontains", value: [] }),
			"custom_channel_type_rules[0].items[0].value",
		);
		await refused(
			rule({ key: "url", op: "regex", value: ["ok", "(?!no)"] }),
			"custom_channel_type_rules[0].items[0].value[1]",
		);
		await refused(
			rule({ key: "utm_term", op: "exact", value: "a" }),
			"custom_channel_type_rules[0].items[0].key",
		);
		await refused(
			{ custom_channel_type_rules: [{ channel_type: "", combiner: "AND", items: [] }] },
			"custom_channel_type_rules[0].channel_type",
		);
		await refused(
			{
				test_account_filters: [
					{
						type: "behavioral",
						key: "signed up",
						value: "performed_event",
						time_value: 7,
						time_interval: "day",
					},
				],
			},
			"test_account_filters[0].type",
		);
		await refused(
			{ test_account_filters: [{ type: "person", key: "email", operator: "regex", value: "(" }] },
			"test_account_filters[0].value",
		);
		await refused({ week_start: "monday" }, "week_start");
		// A condition that compares nothing takes no value.
		const set = await call(
			"PATCH",
			"/v0/project/settings",
			rule({ key: "url", op: "is_set", value: [] }),
		);
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	});

	it("are read with `project:read`, and changed with `project:write`", async () => {
		const { call } = await project([]);
		const issue = async (scopes: string[]) =>
			(await call("POST", "/v0/tokens", { label: "t", scopes })).body.token as string;
		const reader = await issue(["project:read"]);
		const writer = await issue(["project:write"]);
		expect((await call("GET", "/v0/project/settings", undefined, reader)).status).toBe(200);
		const denied = await call("PATCH", "/v0/project/settings", TESTS, reader);
		expect(denied.body).toMatchObject({ code: "missing_scope", extra: { scope: "project:write" } });
		expect((await call("PATCH", "/v0/project/settings", TESTS, writer)).status).toBe(200);
		expect((await call("GET", "/v0/project/settings", undefined, writer)).body).toMatchObject(
			TESTS,
		);
	});
});

// ---------------------------------------------------------------------------
// `filter_test_accounts`, kind by kind.

/** A person's events, their properties as of each, PostHog's `test` person's email among them. */
const by = (person: string, at: string, more: Partial<Made> = {}): Made => ({
	person,
	event: "$pageview",
	at,
	...(person === "test" || person === "person1" || person === "p1-test"
		? { person_properties: { email: "test@posthog.com" } }
		: {}),
	...more,
});

describe.skipIf(!hasDuckDb())(
	"leaving out test accounts, as PostHog's `filterTestAccounts`",
	() => {
		it("in trends, by a cohort: test_filter_test_accounts_cohorts", async () => {
			const events = [
				by("person_1", "2026-01-01T10:00:00Z", { event: "event_name" }),
				by("person_2", "2026-01-01T10:00:00Z", { event: "event_name" }),
				by("person_2", "2026-01-01T10:00:01Z", { event: "event_name" }),
			];
			let cohort = 0;
			const options: Options = {
				now: "2026-01-01T12:00:00Z",
				persons: [
					{ key: "person_1", properties: { name: "John" } },
					{ key: "person_2", properties: { name: "Jane" } },
				],
				setup: async (flags) => {
					const made = await flags.createCohort(
						{
							name: "cohort1",
							filters: {
								properties: {
									type: "AND",
									values: [{ type: "person", key: "name", value: "Jane" }],
								},
							},
						},
						"admin",
						Date.parse("2026-01-01T00:00:00Z"),
					);
					cohort = (made as { cohort: { id: number } }).cohort.id;
				},
			};
			const { call } = await project(events, options);
			await call("PATCH", "/v0/project/settings", {
				test_account_filters: [{ type: "cohort", key: "id", value: cohort }],
			});
			const asked = await call("POST", "/v0/query", {
				kind: "trend",
				filter_test_accounts: true,
				series: [{ event: "event_name" }],
			});
			expect(asked.status, JSON.stringify(asked.body)).toBe(200);
			const series = (asked.body.results as { series: Array<{ values: number[] }> }).series;
			expect(series[0]?.values.reduce((a, b) => a + b, 0)).toBe(2);
			expect(series[0]?.values.at(-1)).toBe(2);
		});

		it("until a project sets its own, by the local development hosts' events (Plovent's own)", async () => {
			const at = (host: string | null, minute: number) =>
				by(
					`p${minute}`,
					`2026-01-01T10:0${minute}:00Z`,
					host === null ? {} : { properties: { $host: host } },
				);
			const events = [
				at("localhost:5173", 1),
				at("127.0.0.1:4174", 2),
				at("site.localhost", 3),
				at("[::1]:8787", 4),
				at("shop.test:3000", 5),
				at("::1", 6),
				at("example.com", 7),
				// A server's event, with no host: kept, as PostHog keeps a missing value.
				at(null, 8),
				// Hosts that only look local: kept.
				at("test.example.com", 9),
				at("localhost.example.com", 9),
			];
			const { call } = await project(events, { now: "2026-01-01T12:00:00Z" });
			const total = async (filter_test_accounts?: boolean) => {
				const asked = await call("POST", "/v0/query", {
					kind: "trend",
					interval: "total",
					...(filter_test_accounts === undefined ? {} : { filter_test_accounts }),
					series: [{ event: "$pageview" }],
				});
				expect(asked.status, JSON.stringify(asked.body)).toBe(200);
				return (asked.body.results as { series: Array<{ total: number }> }).series[0]?.total;
			};
			expect(await total(false)).toBe(10);
			expect(await total(true)).toBe(4);
			// Said nothing of it: left out too, `test_account_filters_default_checked` on until set.
			expect(await total()).toBe(4);
			await call("PATCH", "/v0/project/settings", { test_account_filters_default_checked: false });
			expect(await total()).toBe(10);
			expect(await total(true)).toBe(4);
			// Set to none, nothing is left out.
			await call("PATCH", "/v0/project/settings", { test_account_filters: [] });
			expect(await total(true)).toBe(10);
		});

		it("leave test accounts out of every question taking them that says nothing, as the project's default says", async () => {
			const events = [
				by("dev", "2026-01-01T10:00:00Z", { properties: { $host: "localhost:5173" } }),
				by("visitor", "2026-01-01T10:01:00Z", { properties: { $host: "example.com" } }),
			];
			const { call } = await project(events, { now: "2026-01-01T12:00:00Z" });
			const asked = async (question: Json) => {
				const got = await call("POST", "/v0/query", question);
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				return got.body;
			};
			// A funnel and an events list: each leaves the developer's preview out.
			const funnel = await asked({
				kind: "funnel",
				steps: [{ event: "$pageview" }, { event: "signup" }],
			});
			expect((funnel.results as { steps: Array<{ persons: number }> }).steps[0]?.persons).toBe(1);
			const window = { from: "2026-01-01T00:00:00Z" };
			const rows = (body: Json) => (body.results as { rows: unknown[] }).rows;
			expect(rows(await asked({ kind: "events", window }))).toHaveLength(1);
			// Asked to keep them, kept.
			expect(
				rows(await asked({ kind: "events", window, filter_test_accounts: false })),
			).toHaveLength(2);
			// The kinds that take the field, read off their schemas; a log has no visitor's host.
			expect(TEST_FILTERED_KINDS.has("events")).toBe(true);
			expect(TEST_FILTERED_KINDS.has("experiment")).toBe(true);
			expect(TEST_FILTERED_KINDS.has("logs")).toBe(false);
		});

		it("in funnels: test_funnel_filter_test_accounts", async () => {
			const events = [
				by("person1", "2026-01-01T10:00:00Z", { event: "event1" }),
				by("person2", "2026-01-01T10:00:00Z", { event: "event1" }),
			];
			const question = {
				kind: "funnel",
				filter_test_accounts: true,
				steps: [{ event: "event1" }, { event: "event1" }],
			};
			const got = await ask(events, question, { settings: TESTS, now: "2026-01-01T12:00:00Z" });
			expect((got.steps as Array<{ persons: number }>)[0]?.persons).toBe(1);
		});

		it("in retention: test_filter_test_accounts", async () => {
			const d = (n: number, hour = 5) => new Date(Date.UTC(2020, 5, 10 + n, hour)).toISOString();
			const events = [
				...[d(0), d(1), d(2), d(5), d(5, 9), d(6)].map((at) => by("person1", at)),
				...[d(1), d(2), d(3), d(6)].map((at) => by("person2", at)),
			];
			const got = await ask(
				events,
				{
					kind: "retention",
					target: { event: "$pageview" },
					returning: { event: "$pageview" },
					window: { to: d(10, 6) },
					total_intervals: 11,
					filter_test_accounts: true,
				},
				{ settings: TESTS },
			);
			const rows = (got.cohorts as Array<{ retained: number[] }>).map((cohort) =>
				[...cohort.retained, ...Array(11).fill(0)].slice(
					0,
					11 - (got.cohorts as unknown[]).indexOf(cohort),
				),
			);
			expect(rows).toEqual([
				[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
				[1, 1, 1, 0, 0, 1, 0, 0, 0, 0],
				[1, 1, 0, 0, 1, 0, 0, 0, 0],
				[1, 0, 0, 1, 0, 0, 0, 0],
				[0, 0, 0, 0, 0, 0, 0],
				[0, 0, 0, 0, 0, 0],
				[1, 0, 0, 0, 0],
				[0, 0, 0, 0],
				[0, 0, 0],
				[0, 0],
				[0],
			]);
		});

		it("in stickiness, by an event's property: test_filter_test_accounts", async () => {
			const sticky = (person: string, days: number[], browser: string): Made[] =>
				days.map((day) => ({
					person,
					event: "$pageview",
					at: `2020-01-${String(day).padStart(2, "0")}T12:00:00Z`,
					properties: { $browser: browser },
				}));
			const events = [
				...sticky("p1", [11, 12, 13, 14, 15, 16, 17, 18, 19], "Chrome"),
				...sticky("p2", [11, 13, 15, 17, 19], "Firefox"),
			];
			const got = await ask(
				events,
				{
					kind: "stickiness",
					window: { from: "2020-01-11", to: "2020-01-20" },
					series: [{ event: "$pageview" }],
					filter_test_accounts: true,
				},
				{
					now: "2020-01-21T12:00:00Z",
					settings: {
						test_account_filters: [
							{ type: "event", key: "$browser", value: "Chrome", operator: "exact" },
						],
					},
				},
			);
			expect((got.series as Array<{ values: number[] }>)[0]?.values).toEqual([
				0, 0, 0, 0, 0, 0, 0, 0, 1, 0,
			]);
		});

		it("in lifecycle: test_filter_test_accounts", async () => {
			const at = (person: string, times: string[]) => times.map((time) => by(person, time));
			const events = [
				...at("p1-test", [
					"2020-01-11T12:00:00Z",
					"2020-01-12T12:00:00Z",
					"2020-01-13T12:00:00Z",
					"2020-01-15T12:00:00Z",
					"2020-01-17T12:00:00Z",
					"2020-01-19T12:00:00Z",
				]),
				...at("p2", ["2020-01-09T12:00:00Z", "2020-01-12T12:00:00Z"]),
				...at("p3", ["2020-01-12T12:00:00Z"]),
				...at("p4", ["2020-01-15T12:00:00Z"]),
			];
			const created = (key: string, at: string): MadePerson => ({ key, at, properties: {} });
			const got = await ask(
				events,
				{
					kind: "lifecycle",
					window: { from: "2020-01-12", to: "2020-01-19" },
					interval: "day",
					series: [{ event: "$pageview" }],
					filter_test_accounts: true,
				},
				{
					now: "2020-01-25T00:00:00Z",
					settings: TESTS,
					persons: [
						created("p1-test", "2020-01-11T12:00:00Z"),
						created("p2", "2020-01-09T12:00:00Z"),
						created("p3", "2020-01-12T12:00:00Z"),
						created("p4", "2020-01-15T12:00:00Z"),
					],
				},
			);
			const of = (status: string) =>
				(got.series as Array<{ status: string; values: number[] }>).find((s) => s.status === status)
					?.values;
			expect(of("dormant")).toEqual([0, -2, 0, 0, -1, 0, 0, 0]);
			expect(of("new")).toEqual([1, 0, 0, 1, 0, 0, 0, 0]);
			expect(of("resurrecting")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
			expect(of("returning")).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		});

		it("in paths: test_current_url_paths_and_logic", async () => {
			const view = (person: string, at: string, url: string) =>
				by(person, at, { properties: { $current_url: url } });
			const events = [
				view("fake", "2012-01-01T03:21:34Z", "/"),
				view("fake", "2012-01-01T03:21:34Z", "/about"),
				view("person1", "2012-01-14T03:21:34Z", "/"),
				view("person1", "2012-01-14T03:28:34Z", "/about"),
				view("person_2", "2012-01-14T03:21:34Z", "/"),
				view("person_2", "2012-01-14T03:28:34Z", "/pricing"),
				view("person_2", "2012-01-14T03:29:34Z", "/about"),
				view("person_3", "2012-01-14T03:21:34Z", "/pricing"),
				view("person_3", "2012-01-14T03:28:34Z", "/"),
				view("person_4", "2012-01-14T03:21:34Z", "/"),
				view("person_4", "2012-01-14T03:28:34Z", "/pricing"),
			];
			const paths = async (filter_test_accounts: boolean) =>
				(
					(
						await ask(
							events,
							{
								kind: "paths_v1",
								window: { from: "2012-01-08", to: "2012-01-22" },
								filter_test_accounts,
							},
							{ now: "2012-01-15T03:21:34Z", settings: TESTS },
						)
					).edges as unknown[]
				).length;
			expect(await paths(false)).toBe(4);
			expect(await paths(true)).toBe(3);
		});

		it("in a box plot: test_filter_test_accounts", async () => {
			const events = [
				by("test", "2023-12-02T10:00:00Z", { properties: { revenue: "9999" } }),
				by("regular_user", "2023-12-02T10:00:00Z", { properties: { revenue: "100" } }),
			];
			const max = async (filter_test_accounts: boolean) => {
				const got = await ask(
					events,
					{
						kind: "trend",
						window: { from: "2023-12-02", to: "2023-12-02" },
						interval: "day",
						series: [{ event: null, math: "sum", math_property: "revenue" }],
						display: "box_plot",
						filter_test_accounts,
					},
					{ now: "2024-01-01T00:00:00Z", settings: TESTS },
				);
				return (got.series as Array<{ boxes: Array<{ max: number }> }>)[0]?.boxes[0]?.max;
			};
			expect(await max(false)).toBe(9999);
			expect(await max(true)).toBe(100);
		});

		it("in a calendar heatmap, of events and of people: test_filter_test_accounts_both_templates", async () => {
			let n = 0;
			const at = (person: string, time: string) =>
				by(person, time, { session: sessionId(++n, "2023-12-02") });
			const events = [
				at("test", "2023-12-02T10:00:00Z"),
				at("test", "2023-12-02T10:30:00Z"),
				at("test", "2023-12-02T11:00:00Z"),
				at("regular_user", "2023-12-02T10:00:00Z"),
				at("regular_user", "2023-12-02T12:00:00Z"),
				at("another_regular_user", "2023-12-02T10:00:00Z"),
			];
			const heatmap = async (math: string, filter_test_accounts: boolean) => {
				const got = await ask(
					events,
					{
						kind: "trend",
						window: { from: "2023-12-01", to: "2023-12-03" },
						series: [{ event: null, math }],
						display: "calendar_heatmap",
						filter_test_accounts,
					},
					{ now: "2024-01-01T00:00:00Z", settings: TESTS },
				);
				const cells = Object.fromEntries(
					(got.cells as Array<{ day: number; hour: number; value: number }>).map((c) => [
						`${c.day},${c.hour}`,
						c.value,
					]),
				);
				return { cells, total: got.total };
			};
			expect(await heatmap("total", false)).toEqual({
				cells: { "6,10": 4, "6,11": 1, "6,12": 1 },
				total: 6,
			});
			expect(await heatmap("total", true)).toEqual({ cells: { "6,10": 2, "6,12": 1 }, total: 3 });
			expect(await heatmap("dau", false)).toEqual({
				cells: { "6,10": 3, "6,11": 1, "6,12": 1 },
				total: 3,
			});
			expect(await heatmap("dau", true)).toEqual({ cells: { "6,10": 2, "6,12": 1 }, total: 2 });
		});

		describe("in web analytics", () => {
			const s1 = sessionId(1, "2023-12-02");
			const testVisits = [
				by("test", "2023-12-02T00:00:00Z", {
					session: s1,
					properties: { $current_url: "/", $pathname: "/" },
				}),
				by("test", "2023-12-03T00:00:00Z", {
					session: s1,
					properties: { $current_url: "/login", $pathname: "/login" },
				}),
			];
			const window = { from: "2023-12-01", to: "2023-12-03" };
			const overview = async (
				filter_test_accounts: boolean,
				options: Options = { settings: TESTS },
			) =>
				Object.fromEntries(
					(
						(await ask(
							testVisits,
							{ kind: "web_overview", window, filter_test_accounts },
							{ now: "2023-12-31T00:00:00Z", ...options },
						)) as unknown as Array<{ key: string; value: unknown }>
					).map((item) => [item.key, item.value]),
				);

			it("leaves the overview empty: test_filter_test_accounts, test_dont_filter_test_accounts", async () => {
				expect(await overview(true)).toEqual({
					visitors: 0,
					views: 0,
					sessions: 0,
					"session duration": null,
					"bounce rate": null,
				});
				expect((await overview(false)).visitors).toBe(1);
			});

			it("by an empty cohort: test_filter_cohort", async () => {
				let cohort = 0;
				const got = await overview(true, {
					setup: async (flags) => {
						const made = await flags.createCohort(
							{ name: "test", is_static: true },
							"admin",
							Date.parse("2023-12-01T00:00:00Z"),
						);
						cohort = (made as { cohort: { id: number } }).cohort.id;
						await flags.changeProjectSettings(
							{ test_account_filters: [{ type: "cohort", key: "id", value: cohort }] },
							Date.parse("2023-12-01T00:00:00Z"),
						);
					},
				});
				expect(got.visitors).toBe(0);
			});

			const stats = async (events: Made[], body: Json, options: Options) =>
				(
					(await ask(
						events,
						{ kind: "web_stats", breakdown: "page", ...body },
						{ now: "2024-12-31T00:00:00Z", ...options },
					)) as { rows: Array<{ breakdown_value: unknown; visitors: unknown[] }> }
				).rows.map((row) => [row.breakdown_value, row.visitors[0]]);

			it("leaves the stats table empty: test_filter_test_accounts, test_dont_filter_test_accounts", async () => {
				expect(
					await stats(testVisits, { window, filter_test_accounts: true }, { settings: TESTS }),
				).toEqual([]);
				expect(
					await stats(testVisits, { window, filter_test_accounts: false }, { settings: TESTS }),
				).toEqual([
					["/", 1],
					["/login", 1],
				]);
			});

			it("by who is in a cohort: test_cohort_test_filters", async () => {
				const events = [
					by("d1", "2024-07-30T00:00:00Z", {
						session: sessionId(1, "2024-07-30"),
						properties: { $pathname: "/path1" },
					}),
					by("d2", "2024-07-30T00:00:00Z", {
						session: sessionId(2, "2024-07-30"),
						properties: { $pathname: "/path2" },
					}),
				];
				const got = await stats(
					events,
					{ window: { from: "2024-07-01", to: "2024-08-01" }, filter_test_accounts: true },
					{
						persons: [
							{ key: "d1", properties: { name: "d1", email: "test@example.com" } },
							{ key: "d2", properties: { name: "d2", email: "d2@hedgebox.net" } },
						],
						setup: async (flags) => {
							const made = await flags.createCohort(
								{
									name: "Real persons",
									filters: {
										properties: {
											type: "AND",
											values: [
												{
													type: "person",
													key: "email",
													value: "@hedgebox.net$",
													operator: "not_regex",
												},
											],
										},
									},
								},
								"admin",
								Date.parse("2024-07-01T00:00:00Z"),
							);
							const id = (made as { cohort: { id: number } }).cohort.id;
							await flags.changeProjectSettings(
								{ test_account_filters: [{ type: "cohort", key: "id", value: id }] },
								Date.parse("2024-07-01T00:00:00Z"),
							);
						},
					},
				);
				expect(got).toEqual([["/path1", 1]]);
			});
		});

		it("in the persons list, by their person and cohort filters alone: test_filter_test_accounts_applies_only_person_scoped_filters", async () => {
			const persons: MadePerson[] = [
				...[0, 1, 2].map((i) => ({
					key: `internal-${i}`,
					properties: { email: `employee${i}@posthog.com` },
				})),
				...[0, 1].map((i) => ({
					key: `external-${i}`,
					properties: { email: `customer${i}@example.com` },
				})),
			];
			const count = async (filter_test_accounts: boolean, test_account_filters: Json[]) =>
				(
					(await ask(
						[],
						{ kind: "persons", filter_test_accounts },
						{ persons, settings: { test_account_filters } },
					)) as { persons?: unknown[] }
				).persons?.length;
			expect(await count(true, POSTHOG_TEST_FILTERS)).toBe(2);
			expect(await count(false, POSTHOG_TEST_FILTERS)).toBe(5);
			expect(
				await count(true, [
					{ type: "event", key: "$host", value: "localhost", operator: "is_not" },
				]),
			).toBe(5);
			expect(await count(true, [])).toBe(5);
		});

		it("says which filter of the project's it cannot read, for the question asking", async () => {
			const { call } = await project([], {
				settings: {
					test_account_filters: [{ type: "session", key: "$channel_type", value: "Direct" }],
				},
			});
			const asked = await call("POST", "/v0/query", {
				kind: "retention",
				target: { event: "$pageview" },
				returning: { event: "$pageview" },
				filter_test_accounts: true,
			});
			expect(asked.status).toBe(400);
			expect(asked.body).toMatchObject({ attr: "filter_test_accounts" });
			expect(String(asked.body.detail)).toMatch(/^the project's test account filters/);
		});
	},
);

// ---------------------------------------------------------------------------
// `path_cleaning_filters`, where a question asks.

/** Page views, `$pathname` and `$current_url` both the path, as PostHog's web tests make them. */
const pages = (data: Array<[string, Array<[string, string, string]>]>): Made[] =>
	data.flatMap(([person, views]) =>
		views.map(([at, session, path]) => ({
			person,
			event: "$pageview",
			at,
			session,
			properties: { $pathname: path, $current_url: path },
		})),
	);

describe.skipIf(!hasDuckDb())("cleaning paths by the project's filters", () => {
	describe("in paths, with `path_replacements`, as PostHog's `pathReplacements`", () => {
		const events = [
			by("person_1", "2012-01-14T03:21:34Z", {
				properties: { $current_url: "/merchant/123/dashboard" },
			}),
			by("person_1", "2012-01-14T03:22:34Z", {
				properties: { $current_url: "/merchant/456/dashboard" },
			}),
		];
		const steps = async (question: Json, cleaning: Json[]) =>
			(
				(
					await ask(
						events,
						{ kind: "paths_v1", window: { from: "2012-01-08" }, ...question },
						{ now: "2012-01-15T03:21:34Z", settings: { path_cleaning_filters: cleaning } },
					)
				).edges as Array<{ source: string; target: string }>
			).map((edge) => `${edge.source} ${edge.target}`);
		const MERCHANT = [{ alias: "/merchant/:id/dashboard", regex: "/merchant/\\d+/dashboard" }];

		it("cleans nothing unless asked: test_path_replacements_none_does_not_apply_team_cleaning, test_path_replacements_false_skips_team_cleaning", async () => {
			const raw = ["1_/merchant/123/dashboard 2_/merchant/456/dashboard"];
			expect(await steps({}, MERCHANT)).toEqual(raw);
			expect(await steps({ path_replacements: false }, MERCHANT)).toEqual(raw);
			expect(await steps({ path_replacements: true }, MERCHANT)).toEqual([]);
		});

		it("names a group in an alias: test_path_replacements_apply_capture_group_backreference_alias", async () => {
			const dashboard = [
				by("person_1", "2012-01-14T03:21:34Z", {
					properties: { $current_url: "/merchant/123/dashboard" },
				}),
				by("person_1", "2012-01-14T03:22:34Z", {
					properties: { $current_url: "/merchant/123/orders" },
				}),
			];
			const got = await ask(
				dashboard,
				{ kind: "paths_v1", window: { from: "2012-01-08" }, path_replacements: true },
				{
					now: "2012-01-15T03:21:34Z",
					settings: {
						path_cleaning_filters: [{ alias: "/m/\\1/\\2", regex: "/merchant/(\\d+)/(\\w+)" }],
					},
				},
			);
			expect(got.edges).toMatchObject([
				{ source: "1_/m/123/dashboard", target: "2_/m/123/orders" },
			]);
		});

		it("cleans with the project's first, then the question's own", async () => {
			expect(
				await steps(
					{
						path_replacements: true,
						path_cleaning_filters: [{ regex: "/merchant/:id", alias: "/m" }],
					},
					[{ alias: "/merchant/:id", regex: "/merchant/\\d+" }],
				),
			).toEqual([]);
		});

		it("keeps a `$` in an alias as it is, where Basin SQL's engine would read a group", async () => {
			const got = await steps({ path_replacements: true }, [
				{ alias: "/merchant/$id/dashboard", regex: "/merchant/(\\d+)/dashboard" },
			]);
			expect(got).toEqual([]);
			const one = await ask(
				events
					.slice(0, 1)
					.concat(by("person_1", "2012-01-14T03:23:34Z", { properties: { $current_url: "/x" } })),
				{ kind: "paths_v1", window: { from: "2012-01-08" }, path_replacements: true },
				{
					now: "2012-01-15T03:21:34Z",
					settings: {
						path_cleaning_filters: [{ alias: "/merchant/$id", regex: "/merchant/\\d+/dashboard" }],
					},
				},
			);
			expect(one.edges).toMatchObject([{ source: "1_/merchant/$id", target: "2_/x" }]);
		});
	});

	describe("in web stats, with `do_path_cleaning`, as PostHog's `doPathCleaning`", () => {
		const stats = async (events: Made[], cleaning: Json[], body: Json = {}) =>
			(
				(await ask(
					events,
					{
						kind: "web_stats",
						breakdown: "page",
						window: { from: "2023-11-01", to: "2023-12-15" },
						do_path_cleaning: true,
						...body,
					},
					{ now: "2024-01-01T00:00:00Z", settings: { path_cleaning_filters: cleaning } },
				)) as { rows: Array<Record<string, unknown>> }
			).rows.map((row): Json => ({
				...row,
				fill_fraction: Math.round((row.fill_fraction as number) * 1000) / 1000,
			}));
		const FIVE = pages([
			["p1", [["2023-12-02", sessionId(1, "2023-12-02"), "/cleaned/123/path/456"]]],
			["p2", [["2023-12-10", sessionId(2, "2023-12-10"), "/cleaned/123"]]],
			["p3", [["2023-12-10", sessionId(3, "2023-12-10"), "/cleaned/456"]]],
			["p4", [["2023-12-11", sessionId(4, "2023-12-11"), "/not-cleaned"]]],
			["p5", [["2023-12-11", sessionId(5, "2023-12-11"), "/thing_a"]]],
		]);
		const CHAIN = [
			{ regex: "\\/cleaned\\/\\d+", alias: "/cleaned/:id" },
			{ regex: "\\/path\\/\\d+", alias: "/path/:id" },
			{ regex: "thing_a", alias: "thing_b" },
			{ regex: "thing_b", alias: "thing_c" },
		];
		const row = (value: string, n: number, of: number) => ({
			breakdown_value: value,
			visitors: [n, null],
			views: [n, null],
			fill_fraction: Math.round((n / of) * 1000) / 1000,
		});

		it("cleans each page, rule by rule: test_path_cleaning_filters", async () => {
			expect(await stats(FIVE, CHAIN)).toEqual([
				row("/cleaned/:id", 2, 5),
				row("/cleaned/:id/path/:id", 1, 5),
				row("/not-cleaned", 1, 5),
				row("/thing_c", 1, 5),
			]);
			// Not asked, nothing is cleaned.
			expect((await stats(FIVE, CHAIN, { do_path_cleaning: false })).length).toBe(5);
		});

		it("filters by a cleaned path: test_path_cleaning_filters_with_cleaned_path_property, test_path_cleaning_filters_with_cleanable_path_property", async () => {
			const by = (value: string) => ({
				filters: [{ type: "event", key: "$pathname", operator: "is_cleaned_path_exact", value }],
			});
			expect(await stats(FIVE, CHAIN, by("/cleaned/:id"))).toEqual([row("/cleaned/:id", 2, 2)]);
			expect(await stats(FIVE, CHAIN, by("/cleaned/123456"))).toEqual([row("/cleaned/:id", 2, 2)]);
			expect(await stats(FIVE, CHAIN.slice(0, 1), by("/cleaned/123456"))).toEqual([
				row("/cleaned/:id", 2, 2),
			]);
		});

		it("with groups: test_path_cleaning_filters_with_multiple_capture_groups, test_path_cleaning_filters_with_capture_group_backreference", async () => {
			const items = (paths: string[]) =>
				pages(
					paths.map((path, i) => [
						`p${i + 1}`,
						[["2023-12-02", sessionId(i + 1, "2023-12-02"), path]],
					]),
				);
			expect(
				await stats(
					items([
						"/item/123/detail/456",
						"/item/789/detail/101",
						"/item/999/detail/777",
						"/other/123/path",
					]),
					[{ regex: "\\/item\\/(\\d+)\\/detail\\/(\\d+)", alias: "/item/<id>/detail/<detail_id>" }],
				),
			).toEqual([row("/item/<id>/detail/<detail_id>", 3, 4), row("/other/123/path", 1, 4)]);
			expect(
				await stats(
					items([
						"/item/123/detail/456",
						"/item/123/detail/789",
						"/item/999/detail/111",
						"/other/1/path",
					]),
					[{ regex: "\\/item\\/(\\d+)\\/detail\\/\\d+", alias: "/item/\\1" }],
				),
			).toEqual([row("/item/123", 2, 4), row("/item/999", 1, 4), row("/other/1/path", 1, 4)]);
		});

		it("each rule over the last's: test_path_cleaning_filters_applied_in_order, test_path_cleaning_with_order_field_and_baseline_urls", async () => {
			const items = (paths: string[]) =>
				pages(
					paths.map((path, i) => [
						`p${i + 1}`,
						[["2023-12-02", sessionId(i + 1, "2023-12-02"), path]],
					]),
				);
			expect(
				await stats(
					items([
						"/admin/settings/users",
						"/admin/dashboard",
						"/user/123/profile",
						"/user/456/settings",
						"/other/path",
					]),
					[
						{ regex: "\\/admin\\/settings\\/.*", alias: "/admin/settings/<page>" },
						{ regex: "\\/admin\\/.*", alias: "/admin/<section>" },
						{ regex: "\\/user\\/\\d+\\/.*", alias: "/user/<id>/<page>" },
					],
				),
			).toEqual([
				row("/admin/<section>", 2, 5),
				row("/user/<id>/<page>", 2, 5),
				row("/other/path", 1, 5),
			]);
			const baseline = await stats(
				items([
					"/item/2197346/detail1/11234",
					"/item/2206728/list/2668776/baseline",
					"/item/5555/list/6666/spp/insessionForm/7777",
					"/item/123",
				]),
				[
					{
						regex: "/item/(\\d+)/list/(\\d+)/spp/insessionForm/(\\d+)",
						alias: "/item/<id>/list/<list_id>/spp/insessionForm/<form>",
					},
					{ regex: "/item/(\\d+)/detail1/(\\d+)", alias: "/item/<id>/detail1/<consultation>" },
					{ regex: "/item/(\\d+)/list/(\\d+)", alias: "/item/<id>/list/<list_id>" },
					{ regex: "/item/(\\d+)", alias: "/item/<id>" },
				],
			);
			expect(baseline.map((one) => one.breakdown_value).sort()).toEqual(
				[
					"/item/<id>/detail1/<consultation>",
					"/item/<id>/list/<list_id>/spp/insessionForm/<form>",
					"/item/<id>/list/<list_id>/baseline",
					"/item/<id>",
				].sort(),
			);
		});

		const views = (paths: string[]): Made[] => {
			const session = sessionId(1, "2023-12-02");
			return paths.map((path, i) => ({
				person: "p1",
				event: "$pageview",
				at: `2023-12-02T12:00:0${i}Z`,
				session,
				properties: { $pathname: path, $current_url: `http://www.example.com${path}` },
			}));
		};
		const ABC = [
			{ regex: "\\/a\\/\\d+", alias: "/a/:id" },
			{ regex: "\\/b\\/\\d+", alias: "/b/:id" },
			{ regex: "\\/c\\/\\d+", alias: "/c/:id" },
		];

		it("and their bounce rates: test_bounce_rate_path_cleaning, test_entry_bounce_rate_path_cleaning", async () => {
			const three = views(["/a/123", "/b/123", "/c/123"]);
			const pageRows = await stats(three, ABC, { include_bounce_rate: true });
			expect(pageRows.map((one) => [one.breakdown_value, one.visitors, one.bounce_rate])).toEqual([
				["/a/:id", [1, 0], [0, null]],
				["/b/:id", [1, 0], [null, null]],
				["/c/:id", [1, 0], [null, null]],
			]);
			const entry = await stats(three, ABC, {
				breakdown: "initial_page",
				include_bounce_rate: true,
			});
			expect(
				entry.map((one) => [one.breakdown_value, one.visitors, one.views, one.bounce_rate]),
			).toEqual([["/a/:id", [1, null], [3, null], [0, null]]]);
		});
	});

	describe("in a breakdown, with `breakdown_path_cleaning`, as PostHog's", () => {
		const PRODUCT_USER = [
			{ regex: "\\/product\\/\\d+", alias: "/product/:id" },
			{ regex: "\\/user\\/\\d+", alias: "/user/:id" },
		];
		const visits = (rows: Array<[string, string, Json]>): Made[] =>
			rows.map(([person, day, properties]) => ({
				person,
				event: "$pageview",
				at: `2020-01-${day}T12:00:00Z`,
				properties,
			}));
		const FOUR = visits([
			["p1", "11", { $pathname: "/product/123" }],
			["p2", "12", { $pathname: "/product/456" }],
			["p3", "13", { $pathname: "/user/789" }],
			["p4", "14", { $pathname: "/user/999" }],
		]);
		const trend = async (events: Made[], body: Json, cleaning: Json[]) =>
			(
				(
					await ask(
						events,
						{
							kind: "trend",
							window: { from: "2020-01-09", to: "2020-01-20" },
							interval: "day",
							series: [{ event: "$pageview" }],
							...body,
						},
						{ now: "2020-01-21T00:00:00Z", settings: { path_cleaning_filters: cleaning } },
					)
				).series as Array<{ breakdown: Array<string | null> }>
			).map((line) => line.breakdown);
		const labels = (lines: Array<Array<string | null>>) => lines.map((line) => line[0]).sort();
		const PATHNAME = { breakdowns: [{ type: "event", property: "$pathname" }] };

		it("cleans when asked: test_trends_breakdown_with_path_cleaning_enabled, test_trends_breakdown_with_path_cleaning_disabled", async () => {
			expect(
				labels(await trend(FOUR, { ...PATHNAME, breakdown_path_cleaning: true }, PRODUCT_USER)),
			).toEqual(["/product/:id", "/user/:id"]);
			expect(
				labels(await trend(FOUR, { ...PATHNAME, breakdown_path_cleaning: false }, PRODUCT_USER)),
			).toEqual(["/product/123", "/product/456", "/user/789", "/user/999"]);
		});

		it("rule by rule, and not at all without rules: test_trends_breakdown_path_cleaning_with_chained_filters, test_trends_breakdown_path_cleaning_with_no_filters_configured", async () => {
			const two = visits([
				["p1", "11", { $pathname: "/thing_a" }],
				["p2", "12", { $pathname: "/other" }],
			]);
			const chained = [
				{ regex: "thing_a", alias: "thing_b" },
				{ regex: "thing_b", alias: "thing_c" },
			];
			expect(
				labels(await trend(two, { ...PATHNAME, breakdown_path_cleaning: true }, chained)),
			).toEqual(["/other", "/thing_c"]);
			expect(
				labels(await trend(FOUR.slice(0, 2), { ...PATHNAME, breakdown_path_cleaning: true }, [])),
			).toEqual(["/product/123", "/product/456"]);
		});

		it("before a URL is normalized: test_trends_breakdown_path_cleaning_combined_with_url_normalization", async () => {
			const urls = visits([
				["p1", "11", { $current_url: "https://example.com/product/123?utm_source=test" }],
				["p2", "12", { $current_url: "https://example.com/product/456?utm_campaign=test#anchor" }],
				["p3", "13", { $current_url: "https://example.com/other?foo=bar" }],
			]);
			const got = labels(
				await trend(
					urls,
					{
						breakdowns: [{ type: "event", property: "$current_url", normalize_url: true }],
						breakdown_path_cleaning: true,
					},
					PRODUCT_USER.slice(0, 1),
				),
			);
			expect(got).toHaveLength(3);
			expect(got.filter((url) => url?.includes("/product/:id"))).toHaveLength(2);
			expect(got.filter((url) => url?.includes("/other"))).toHaveLength(1);
		});

		it("leaves no value none: test_trends_breakdown_path_cleaning_with_null_and_empty_values", async () => {
			const got = labels(
				await trend(
					visits([
						["p1", "11", { $pathname: "/product/123" }],
						["p2", "12", { $pathname: "" }],
						["p3", "13", {}],
					]),
					{ ...PATHNAME, breakdown_path_cleaning: true },
					PRODUCT_USER.slice(0, 1),
				),
			);
			expect(got).toEqual(["/product/:id", null]);
		});

		it("in every part of several: test_trends_breakdown_path_cleaning_with_multiple_breakdowns, test_trends_breakdown_path_cleaning_on_multiple_breakdowns_with_flag_enabled", async () => {
			const three = visits([
				["p1", "11", { $pathname: "/product/123", $browser: "Chrome" }],
				["p2", "12", { $pathname: "/product/456", $browser: "Firefox" }],
				["p3", "13", { $pathname: "/other", $browser: "Chrome" }],
			]);
			const both = {
				breakdowns: [
					{ type: "event", property: "$pathname" },
					{ type: "event", property: "$browser" },
				],
			};
			const raw = await trend(three, both, PRODUCT_USER.slice(0, 1));
			expect(raw).toHaveLength(3);
			expect(raw.map(([path]) => path).sort()).toEqual(["/other", "/product/123", "/product/456"]);
			const cleaned = await trend(
				three.slice(0, 2),
				{ ...both, breakdown_path_cleaning: true },
				PRODUCT_USER.slice(0, 1),
			);
			expect(cleaned.map((line) => line.join(" ")).sort()).toEqual([
				"/product/:id Chrome",
				"/product/:id Firefox",
			]);
		});

		it("in a funnel's: test_breakdown_by_pathname, test_breakdown_by_pathname_with_path_cleaning, test_breakdown_by_pathname_with_path_cleaning_without_normalization", async () => {
			const at = (person: string, minute: number, event: string, properties: Json = {}): Made => ({
				person,
				event,
				at: `2020-01-02T12:0${minute}:00Z`,
				properties,
			});
			const page = (url: string, path: string) => ({ $current_url: url, $pathname: path });
			const events = [
				at("person1", 1, "watched movie", page("https://example.com", "")),
				at("person1", 2, "watched movie", page("https://example.com?", "?")),
				at("person1", 3, "terminate funnel"),
				at("person2", 1, "watched movie", page("https://example.com/", "/")),
				at("person2", 2, "watched movie", page("https://example.com#", "#")),
				at("person2", 3, "terminate funnel"),
				at("person3", 1, "watched movie", page("https://example.com/home", "/home")),
				at("person3", 2, "terminate funnel"),
				at("person4", 1, "watched movie", page("https://example.com/home/", "/home/")),
				at("person4", 2, "watched movie", page("https://example.com/home#", "/home#")),
				at("person4", 3, "watched movie", page("https://example.com/home/?#", "/home/?#")),
				at("person4", 4, "terminate funnel"),
			];
			const funnel = async (normalize_url: boolean, breakdown_path_cleaning?: boolean) => {
				const got = await ask(
					events,
					{
						kind: "funnel",
						window: { from: "2020-01-02", to: "2020-01-12" },
						steps: [{ event: "watched movie" }, { event: "terminate funnel" }],
						breakdowns: [{ type: "event", property: "$pathname", normalize_url }],
						breakdown_limit: 100,
						...(breakdown_path_cleaning === undefined ? {} : { breakdown_path_cleaning }),
					},
					{
						now: "2020-01-13T00:00:00Z",
						settings: { path_cleaning_filters: [{ alias: "/cleaned-home", regex: "/home.*" }] },
					},
				);
				const lines = new Map<string, number[]>();
				for (const step of got.steps as Array<{
					breakdown: Array<string | null>;
					persons: number;
				}>) {
					const name = String(step.breakdown[0]);
					lines.set(name, [...(lines.get(name) ?? []), step.persons]);
				}
				return Object.fromEntries(lines);
			};
			expect(await funnel(true)).toEqual({ "/": [2, 2], "/home": [2, 2] });
			expect(await funnel(true, true)).toEqual({ "/": [2, 2], "/cleaned-home": [2, 2] });
			expect(await funnel(false, true)).toEqual({
				"/cleaned-home": [2, 2],
				"?": [1, 1],
				"/": [1, 1],
			});
		});
	});
});

// ---------------------------------------------------------------------------
// `custom_channel_type_rules`, wherever a session's channel type is read.

describe.skipIf(!hasDuckDb())("the project's own channel types", () => {
	const session = (person: string, n: number, properties: Json): Made => ({
		person,
		event: "$pageview",
		at: "2024-03-02T12:00:00Z",
		session: sessionId(n, "2024-03-02"),
		properties,
	});
	const events = [
		session("p1", 1, { utm_source: "substack", $current_url: "https://ex.com/a" }),
		session("p2", 2, { utm_source: "google", gad_source: "1", $current_url: "https://ex.com/b" }),
		session("p3", 3, { $referring_domain: "$direct", $current_url: "https://ex.com/login" }),
	];
	const RULES = {
		custom_channel_type_rules: [
			{
				channel_type: "Newsletter",
				combiner: "AND",
				items: [{ key: "utm_source", op: "exact", value: ["substack", "buttondown"] }],
			},
			{
				channel_type: "Login",
				combiner: "AND",
				items: [{ key: "pathname", op: "exact", value: "/login" }],
			},
		],
	};
	const window = { from: "2024-03-01", to: "2024-03-03" };

	it("name the web stats table's channels, the default rules the rest", async () => {
		const got = (await ask(
			events,
			{ kind: "web_stats", breakdown: "initial_channel_type", window },
			{ now: "2024-03-10T00:00:00Z", settings: RULES },
		)) as { rows: Array<{ breakdown_value: string }> };
		expect(got.rows.map((row) => row.breakdown_value).sort()).toEqual([
			"Login",
			"Newsletter",
			"Paid Search",
		]);
	});

	it("filter by them, and break a trend down by them", async () => {
		const overview = (await ask(
			events,
			{
				kind: "web_overview",
				window,
				filters: [{ type: "session", key: "$channel_type", value: "Newsletter" }],
			},
			{ now: "2024-03-10T00:00:00Z", settings: RULES },
		)) as unknown as Array<{ key: string; value: number }>;
		expect(overview.find((item) => item.key === "visitors")?.value).toBe(1);
		const trend = (await ask(
			events,
			{
				kind: "trend",
				window,
				interval: "total",
				series: [{ event: "$pageview" }],
				breakdowns: [{ type: "session", property: "$channel_type" }],
			},
			{ now: "2024-03-10T00:00:00Z", settings: RULES },
		)) as { series: Array<{ breakdown: string[] }> };
		expect(trend.series.map((line) => line.breakdown[0]).sort()).toEqual([
			"Login",
			"Newsletter",
			"Paid Search",
		]);
	});

	it("leave PostHog's alone without rules", async () => {
		const got = (await ask(
			events,
			{ kind: "web_stats", breakdown: "initial_channel_type", window },
			{ now: "2024-03-10T00:00:00Z" },
		)) as { rows: Array<{ breakdown_value: string }> };
		expect(got.rows.map((row) => row.breakdown_value).sort()).toEqual([
			"Direct",
			"Paid Search",
			"Unknown",
		]);
	});
});
