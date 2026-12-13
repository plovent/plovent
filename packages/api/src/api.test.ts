import { EVENTS_COLUMNS } from "@plovent/sql";
import {
	DIALECTS,
	MemoryQueryCache,
	type QueryEngine,
	QueryError,
	type QueryPlan,
} from "@plovent/query";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { type Operation, OPERATIONS } from "./operations.ts";
import { type Grant, SCOPES } from "./scopes.ts";
import type { People, PersonView } from "./people.ts";
import type { Health } from "./health.ts";
import { iso } from "./time.ts";
import {
	Action,
	Bots,
	Cohort,
	FunnelAnswer,
	HealthAnswer,
	RetentionAnswer,
	Root,
	TokenList,
	TrendAnswer,
	WebOverviewAnswer,
	WebStatsAnswer,
} from "./schema.ts";
import { hashOf, MemoryTokenStore } from "./tokens.ts";
import { verifyProxySecret } from "./auth.ts";
import { MemoryFlagStore } from "@plovent/flags";
import {
	carryKeyFor,
	decodeCarryKey,
	MemoryCookielessStore,
	openCarry,
	projectSaltFor,
	readEdgeCookieless,
	sealCarry,
} from "@plovent/cookieless/portable";

const decodeBase64url = (text: string): Uint8Array =>
	Uint8Array.from(atob(text.replace(/-/gu, "+").replace(/_/gu, "/")), (char) => char.charCodeAt(0));

const ADMIN = "admin-secret-for-tests";

/** A value inside a JSON answer, by a path like `results.series.0.values`. */
function at(value: unknown, path: string): unknown {
	let here = value;
	for (const key of path.split(".")) {
		if (here === null || typeof here !== "object") return undefined;
		here = (here as Record<string, unknown>)[key];
	}
	return here;
}
/** A location's cache, as far as tokens use it: kept by URL, ignoring how long. */
function memoryCache(): Cache {
	const kept = new Map<string, { body: string; headers: Headers }>();
	const key = (request: RequestInfo | URL) =>
		request instanceof Request ? request.url : String(request);
	return {
		match: async (request: RequestInfo | URL) => {
			const hit = kept.get(key(request));
			return hit ? new Response(hit.body, { headers: hit.headers }) : undefined;
		},
		put: async (request: RequestInfo | URL, response: Response) => {
			kept.set(key(request), { body: await response.text(), headers: response.headers });
		},
		delete: async (request: RequestInfo | URL) => kept.delete(key(request)),
	} as unknown as Cache;
}

const NOW = Date.parse("2026-09-24T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const PERSON: PersonView = {
	id: "",
	distinct_ids: [],
	properties: {},
	created_at: NOW,
	is_identified: true,
	last_seen_at: null,
};

function engine(rows: Array<Record<string, unknown>> = []) {
	const plans: QueryPlan[] = [];
	const run: QueryEngine = {
		run: async (plan) => {
			plans.push(plan);
			return { rows, scanned_bytes: 1234, files_scanned: 3 };
		},
	};
	return { plans, run };
}

function setup(overrides: { env?: ApiEnv; options?: ApiOptions } = {}) {
	const tokens = new MemoryTokenStore();
	const options: ApiOptions = {
		tokens,
		now: () => NOW,
		engine: engine().run,
		...overrides.options,
	};
	const env = overrides.env ?? ENV;
	const call = async (
		method: string,
		path: string,
		init: { token?: string; body?: unknown } = {},
	) => {
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;
		const request = new Request(`https://example.com${path}`, {
			method,
			headers,
			...(init.body === undefined
				? {}
				: { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
		});
		const response = await handleApi(request, env, options);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return {
			status: response.status,
			headers: response.headers,
			body: text ? (JSON.parse(text) as unknown) : null,
		};
	};
	const issue = async (scopes: string[], token = ADMIN) => {
		const { status, body } = await call("POST", "/v0/tokens", {
			token,
			body: { label: "test", scopes },
		});
		expect(status).toBe(201);
		return at(body, "token") as string;
	};
	return { call, issue, tokens, options };
}

describe("the API's paths", () => {
	it("leaves every other path to the rest of the Worker", async () => {
		expect(await handleApi(new Request("https://example.com/e/"), ENV)).toBeNull();
		expect(await handleApi(new Request("https://example.com/v01"), ENV)).toBeNull();
	});

	it("answers a path whose escape decodes to nothing as no path of its own, not as a failure", async () => {
		const { call } = setup();
		for (const path of ["/v0/flags/%E0%A4%A", "/v0/properties/person/%"]) {
			const unknown = await call("GET", path, { token: ADMIN });
			expect([path, unknown.status]).toEqual([path, 404]);
			expect(unknown.body).toMatchObject({ code: "not_found" });
			expect((await call("GET", path)).status).toBe(401);
		}
		// One that decodes is found as before.
		expect((await call("GET", "/v0/tokens/tok%5Fnone", { token: ADMIN })).status).toBe(405);
	});

	it("is off, and says how to switch it on, without ADMIN_TOKEN", async () => {
		const { call } = setup({ env: { PROJECT_ID: "test" } });
		const { status, body } = await call("GET", "/v0", { token: ADMIN });
		expect(status).toBe(404);
		expect(body).toMatchObject({ type: "invalid_request", code: "not_configured" });
		expect(at(body, "detail")).toContain("ADMIN_TOKEN");
	});

	it("names what there is not, and which methods there are", async () => {
		const { call } = setup();
		expect((await call("GET", "/v0/nothing", { token: ADMIN })).body).toMatchObject({
			code: "not_found",
		});
		const wrong = await call("POST", "/v0", { token: ADMIN });
		expect(wrong.status).toBe(405);
		expect(wrong.headers.get("allow")).toBe("GET");
	});
});

describe("a NUL in what a request sends (§3.6)", () => {
	// U+0000 in a name or a value would go on into the SQL a question becomes. It is
	// refused where the request is read, whichever field holds it, and nothing is asked.
	const NUL = "\u0000";
	const asking = () => {
		const { plans, run } = engine();
		const api = setup({ options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run } });
		return { plans, ...api };
	};

	it("is refused in a question's body, with the field it was in, and Basin SQL is asked nothing", async () => {
		const { plans, call } = asking();
		const trend = { kind: "trend", series: [{ event: "$pageview" }] };
		const cases: Array<[Record<string, unknown>, string]> = [
			// An event's name, a filter's value and its key, one value of several, a breakdown's property.
			[{ kind: "trend", series: [{ event: `sign${NUL}up` }] }, "series[0].event"],
			[
				{ ...trend, filters: [{ type: "event", key: "$browser", value: `Chro${NUL}me` }] },
				"filters[0].value",
			],
			[
				{ ...trend, filters: [{ type: "person", key: `pl${NUL}an`, value: "pro" }] },
				"filters[0].key",
			],
			[
				{ ...trend, filters: [{ type: "event", key: "plan", value: ["free", `pr${NUL}o`] }] },
				"filters[0].value[1]",
			],
			[{ ...trend, breakdowns: [{ type: "event", property: NUL }] }, "breakdowns[0].property"],
			[
				{ ...trend, series: [{ event: "a", filters: [{ type: "event", key: "k", value: NUL }] }] },
				"series[0].filters[0].value",
			],
			// Every kind of question is read by the same reader.
			[{ kind: "funnel", steps: [{ event: "a" }, { event: `b${NUL}` }] }, "steps[1].event"],
			[{ kind: "events", event: `a${NUL}` }, "event"],
			[{ kind: "persons", search: NUL }, "search"],
			// A field the contract does not name is refused for its NUL first.
			[{ ...trend, comment: NUL }, "comment"],
		];
		for (const [body, attr] of cases) {
			const refused = await call("POST", "/v0/query", { token: ADMIN, body });
			expect([attr, refused.status]).toEqual([attr, 400]);
			expect(refused.body).toEqual({
				type: "validation_error",
				code: "invalid_value",
				detail: `\`${attr}\` holds a NUL character (U+0000), which nothing sent here may hold`,
				attr,
			});
		}
		expect(plans).toEqual([]);
		// The same question without one is answered.
		expect((await call("POST", "/v0/query", { token: ADMIN, body: trend })).status).toBe(200);
		expect(plans.length).toBeGreaterThan(0);
	});

	it("is refused in SQL's body as in any other: its query and its variables' values", async () => {
		const { plans, call } = asking();
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ query: `SELECT '${NUL}'` }, "query"],
			[{ query: "SELECT :name", variables: { name: `a${NUL}b` } }, "variables.name"],
			[
				{ query: "SELECT 1 WHERE 'a' IN (:names)", variables: { names: ["a", NUL] } },
				"variables.names[1]",
			],
		];
		for (const [body, attr] of cases) {
			const refused = await call("POST", "/v0/sql", { token: ADMIN, body });
			expect([attr, refused.status]).toEqual([attr, 400]);
			expect(refused.body).toMatchObject({ type: "validation_error", code: "invalid_value", attr });
		}
		expect(plans).toEqual([]);
	});

	it("is refused in a field's name, said by what holds the field, and never said back", async () => {
		const { call } = asking();
		const refused = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "trend", series: [{ event: "a", [`ev${NUL}ent`]: "b" }] },
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toEqual({
			type: "validation_error",
			code: "invalid_value",
			detail:
				"a field's name in `series[0]` holds a NUL character (U+0000), which nothing sent here may hold",
			attr: "series[0]",
		});
	});

	it("is refused where Basin SQL would be asked, for what no body's check reads: a GET's parameters", async () => {
		const { plans, call } = asking();
		// Each becomes SQL, a literal's character; none of it leaves for the engine.
		for (const path of [
			"/v0/properties/values?key=%00",
			"/v0/properties/values?key=%24browser&search=Chro%00me",
			"/v0/properties/values?key=%24browser&event=sign%00up",
			"/v0/properties?event=sign%00up",
		]) {
			const refused = await call("GET", path, { token: ADMIN });
			expect([path, refused.status]).toEqual([path, 400]);
			expect(refused.body).toEqual({
				type: "validation_error",
				code: "invalid_value",
				detail:
					"a name or a value this question reads by holds a NUL character (U+0000), in the request's URL or in what it names: Basin SQL is asked nothing that holds one",
			});
		}
		expect(plans).toEqual([]);
		// `%2500` is the text `%00`, a name like any other, and is asked.
		expect((await call("GET", "/v0/properties/values?key=%2500", { token: ADMIN })).status).toBe(
			200,
		);
		expect(plans.length).toBeGreaterThan(0);
	});

	it("is refused in a list's cursor, whose last row's values the next page's SQL holds", async () => {
		const { plans, call } = asking();
		const body = { kind: "events", limit: 1 };
		// The question's fingerprint, as a cursor carries it: read from one the API made.
		const { run } = engine([
			{ c0: "u1", __ts: "2026-09-24 11:00:00", __id: "e1", __at: "2026-09-24 11:00:01" },
			{ c0: "u2", __ts: "2026-09-24 10:00:00", __id: "e2", __at: "2026-09-24 10:00:01" },
		]);
		const made = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const first = await made.call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, columns: ["uuid"] },
		});
		const cursor = at(first.body, "results.next_cursor") as string;
		expect(cursor).toEqual(expect.any(String));
		const decoded = JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/"))) as {
			a: unknown[];
		};
		const forged = btoa(JSON.stringify({ ...decoded, a: [decoded.a[0], `e${NUL}`, decoded.a[2]] }))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");
		const refused = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, columns: ["uuid"], cursor: forged },
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ code: "invalid_value", attr: "cursor" });
		expect(String(at(refused.body, "detail"))).toContain("NUL");
		expect(plans).toEqual([]);
	});

	it("is refused for a call made in-process too, as the MCP server makes a tool's", async () => {
		const { plans, run } = engine();
		const tokens = new MemoryTokenStore();
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ kind: "trend", series: [{ event: `a${NUL}` }] }),
			}),
			ENV,
			{ tokens, now: () => NOW, engine: run, via: { via: "mcp", tool: "query", client: "test" } },
		);
		expect(response?.status).toBe(400);
		expect(await response?.json()).toMatchObject({
			code: "invalid_value",
			attr: "series[0].event",
		});
		expect(plans).toEqual([]);
	});
});

describe("the table the API routes by", () => {
	const path = (operation: Operation) => operation.path.replace("{id}", "some-id");

	it("routes every operation in it to a handler", async () => {
		const { call } = setup();
		for (const operation of OPERATIONS) {
			const { status, body } = await call(operation.method, path(operation), { token: ADMIN });
			const name = `${operation.method} ${operation.path}`;
			// The router's own refusals: nothing at the path, or not a method it takes.
			expect(status, name).not.toBe(405);
			expect(String(at(body, "detail") ?? ""), name).not.toMatch(/^there is nothing at/);
		}
	});

	it("checks the scope each operation declares, before its handler reads anything", async () => {
		const { call, issue } = setup();
		for (const operation of OPERATIONS) {
			// A scope, then one its handler names: the first is checked before anything.
			const needs =
				typeof operation.needs === "object" && "scope" in operation.needs
					? operation.needs.scope
					: operation.needs;
			if (typeof needs !== "string" || needs === "nothing" || needs === "a token") continue;
			// Every scope but the one it needs, and the write that would hold it.
			const held = SCOPES.filter((s) => s !== needs && s !== needs.replace(/:read$/, ":write"));
			const token = await issue([...held]);
			// A body that is not even JSON: the scope is refused before it is read.
			const { status, body } = await call(operation.method, path(operation), {
				token,
				...(operation.method === "POST" ? { body: "not json" } : {}),
			});
			const name = `${operation.method} ${operation.path}`;
			expect(status, name).toBe(403);
			expect(body, name).toMatchObject({ code: "missing_scope", extra: { scope: needs } });
		}
	});

	it("checks the scope an operation picks from what is asked, among those it lists", async () => {
		const { call, issue } = setup();
		const counts = await issue(["query:read"]);
		const picked = async (method: string, where: string, body?: unknown) =>
			(await call(method, where, { token: counts, ...(body ? { body } : {}) })).body;
		expect(
			await picked("POST", "/v0/query", { kind: "events", window: { from: "-1h" } }),
		).toMatchObject({ code: "missing_scope", extra: { scope: "event:read" } });
		expect(await picked("POST", "/v0/query", { kind: "persons" })).toMatchObject({
			code: "missing_scope",
			extra: { scope: "person:read" },
		});
		expect(await picked("GET", "/v0/properties/values?key=email&type=person")).toMatchObject({
			code: "missing_scope",
			extra: { scope: "person:read" },
		});
		expect(await picked("GET", "/v0/properties/values?key=$browser")).toMatchObject({
			code: "missing_scope",
			extra: { scope: "event:read" },
		});
		// A heatmap's points name sessions and distinct ids: rows, as an events list's are.
		const heatmaps = await issue(["heatmap:read"]);
		expect(
			(
				await call("POST", "/v0/query", {
					token: heatmaps,
					body: { kind: "heatmap_events", points: [{ x: 0, y: 0 }] },
				})
			).body,
		).toMatchObject({ code: "missing_scope", extra: { scope: "event:read" } });
		// Any token will do for the deployment itself.
		expect((await call("GET", "/v0", { token: counts })).status).toBe(200);
		for (const operation of OPERATIONS) {
			const { needs } = operation;
			if (typeof needs === "string") continue;
			// Any token, then a scope (§5.44): only the scope is one of the table's.
			const listed =
				"scope" in needs
					? [needs.scope, ...needs.and].filter((scope) => scope !== "a token")
					: needs;
			for (const scope of listed) expect(SCOPES).toContain(scope);
		}
	});
});

describe("the OpenAPI document", () => {
	it("is public, and every reference in it resolves", async () => {
		const { call } = setup({ env: { PROJECT_ID: "test" } });
		const { status, body } = await call("GET", "/v0/openapi.json");
		expect(status).toBe(200);
		expect(at(body, "openapi")).toBe("3.1.0");
		expect(Object.keys((at(body, "paths") as object | undefined) ?? {})).toEqual(
			expect.arrayContaining([
				"/v0",
				"/v0/query",
				"/v0/sql",
				"/v0/exports",
				"/v0/exports/{id}",
				"/v0/persons",
				"/v0/persons/{id}",
				"/v0/persons/{id}/events",
				"/v0/persons/erase",
				"/v0/erasures",
				"/v0/erasures/run",
				"/v0/tokens",
				"/v0/tokens/{id}",
			]),
		);
		const text = JSON.stringify(body);
		const schemas = at(body, "components.schemas");
		for (const [, name] of text.matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
			expect(schemas, `$ref to ${name}`).toHaveProperty(name as string);
		}
		// Strict requests: the document says so too.
		expect(at(schemas, "Trend.additionalProperties")).toBe(false);
		expect(at(schemas, "Events.additionalProperties")).toBe(false);
		expect(at(schemas, "Question.discriminator.mapping.persons")).toBe(
			"#/components/schemas/Persons",
		);
		// Every question and answer of the union, by its kind.
		const kinds = (union: string) =>
			Object.keys(
				(at(schemas, `${union}.discriminator.mapping`) as object | undefined) ?? {},
			).sort();
		const QUESTION_KINDS = [
			"actors",
			"ai_evaluation_runs",
			"ai_evaluation_summary",
			"ai_sessions",
			"ai_trace",
			"ai_traces",
			"ai_users",
			"ai_visibility",
			"attribution",
			"bing_performance",
			"crawls",
			"error_issue_breakdowns",
			"error_issue_correlation",
			"error_issue_releases",
			"error_issues",
			"events",
			"experiment",
			"experiment_exposures",
			"experiment_heatmap",
			"experiment_replays",
			"funnel",
			"funnel_correlation",
			"heatmap",
			"heatmap_events",
			"lifecycle",
			"paths",
			"paths_v1",
			"persons",
			"recordings",
			"retention",
			"scroll_depth",
			"search_opportunities",
			"search_performance",
			"site_audit",
			"site_audit_page",
			"stickiness",
			"trend",
			"web_ai_bots",
			"web_overview",
			"web_served",
			"web_stats",
			"web_vitals",
		];
		expect(kinds("Question")).toEqual(QUESTION_KINDS);
		expect(kinds("Answer")).toEqual(QUESTION_KINDS);
	});
});

describe("tokens", () => {
	it("refuses a request without one, or with one this deployment did not issue", async () => {
		const { call } = setup();
		const none = await call("GET", "/v0");
		expect(none.status).toBe(401);
		expect(none.body).toMatchObject({ type: "authentication_error", code: "unauthorized" });
		expect(none.headers.get("www-authenticate")).toContain("Bearer");
		expect((await call("GET", "/v0", { token: "prc_nope" })).status).toBe(401);
		expect((await call("GET", "/v0", { token: "not-even-close" })).status).toBe(401);
	});

	it("says what the deployment has, and what the token may do", async () => {
		const { call } = setup();
		const { status, body } = await call("GET", "/v0", { token: ADMIN });
		expect(status).toBe(200);
		expect(v.is(Root, body)).toBe(true);
		expect(body).toMatchObject({
			project: { id: "test", timezone: "UTC", week_start: "sunday" },
			features: { query: true, tokens: true, sql: false },
			token: { id: "admin", scopes: ["*"] },
		});
	});

	it("says the project's public ingest's limits, and its day so far, where they are held", async () => {
		const { call } = setup({
			options: {
				ingest: async () => ({
					daily_event_quota: 1_000,
					events_today: 1_000,
					monthly_budget: 50,
					sample: 1,
					month: {
						month: "2026-11",
						events: 30_000,
						spent: 0.06,
						costs: { events: 0.06, recordings: 0, evaluations: 0 },
						projected: 0.9,
					},
					rate_limit: 12_000,
					client_rate_limit: null,
					max_batch_events: 1_000,
				}),
			},
		});
		const { body } = await call("GET", "/v0", { token: ADMIN });
		expect(v.is(Root, body)).toBe(true);
		expect(at(body, "ingest")).toEqual({
			daily_event_quota: 1_000,
			events_today: 1_000,
			monthly_budget: 50,
			sample: 1,
			month: {
				month: "2026-11",
				events: 30_000,
				spent: 0.06,
				costs: { events: 0.06, recordings: 0, evaluations: 0 },
				projected: 0.9,
			},
			over_quota: true,
			rate_limit: 12_000,
			client_rate_limit: null,
			max_batch_events: 1_000,
		});
		// Over by its rows' bytes alone, its events few: over all the same, as capture answers it.
		const heavy = setup({
			options: {
				ingest: async () => ({
					daily_event_quota: 1_000,
					events_today: 40,
					daily_byte_quota: 8_000_000,
					bytes_today: 8_000_000,
					monthly_budget: null,
					sample: 1,
					month: null,
					rate_limit: null,
					client_rate_limit: null,
					max_batch_events: 1_000,
				}),
			},
		});
		const byBytes = await heavy.call("GET", "/v0", { token: ADMIN });
		expect(v.is(Root, byBytes.body)).toBe(true);
		expect(at(byBytes.body, "ingest")).toMatchObject({
			events_today: 40,
			daily_byte_quota: 8_000_000,
			bytes_today: 8_000_000,
			over_quota: true,
		});
		const light = setup({
			options: {
				ingest: async () => ({
					daily_event_quota: 1_000,
					events_today: 40,
					daily_byte_quota: 8_000_000,
					bytes_today: 7_999_999,
					monthly_budget: null,
					sample: 1,
					month: null,
					rate_limit: null,
					client_rate_limit: null,
					max_batch_events: 1_000,
				}),
			},
		});
		expect(at((await light.call("GET", "/v0", { token: ADMIN })).body, "ingest")).toMatchObject({
			over_quota: false,
		});
		// Unread, said so, and the rest answered.
		const failing = setup({
			options: {
				ingest: async () => {
					throw new Error("usage object unreachable");
				},
			},
		});
		const unread = await failing.call("GET", "/v0", { token: ADMIN });
		expect(unread.status).toBe(200);
		expect(at(unread.body, "ingest")).toBeNull();
		expect(await setup().call("GET", "/v0", { token: ADMIN })).not.toHaveProperty("body.ingest");
	});

	it("say what capture left out as bots', by bot, network, verdict, reason and day, with samples (§4.9)", async () => {
		const sample = {
			at: Date.parse("2026-11-04T09:12:44.103Z"),
			verdict: "dropped" as const,
			reasons: ["ua_bot"],
			event: "$pageview",
			lib: "web",
			user_agent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			host: "shop.example",
			country: "US",
			asn: 15169,
			as_organization: "Google LLC",
			cloudflare_score: null,
		};
		const { call, issue } = setup({
			options: {
				bots: async () => ({
					bot_filter: "drop",
					since: "2026-08-05",
					from: "2026-11-03",
					to: "2026-11-04",
					daily_event_quota: 1000,
					days: [
						{ day: "2026-11-03", verdict: "dropped", reason: "ua_bot", events: 5 },
						{ day: "2026-11-03", verdict: "refused", reason: "rate_client", events: 100 },
						{ day: "2026-11-04", verdict: "dropped", reason: "ua_bot", events: 7 },
						{ day: "2026-11-04", verdict: "dropped", reason: "ua_ai_agent", events: 2 },
						{ day: "2026-11-04", verdict: "marked", reason: "ua_impossible", events: 1 },
					],
					names: [
						{
							day: "2026-11-03",
							verdict: "dropped",
							name: "Googlebot",
							reason: "ua_bot",
							events: 5,
						},
						{
							day: "2026-11-03",
							verdict: "refused",
							name: "curl",
							reason: "rate_client",
							events: 100,
						},
						{
							day: "2026-11-04",
							verdict: "dropped",
							name: "Googlebot",
							reason: "ua_bot",
							events: 4,
						},
						{
							day: "2026-11-04",
							verdict: "dropped",
							name: "AhrefsBot",
							reason: "ua_bot",
							events: 3,
						},
						{
							day: "2026-11-04",
							verdict: "dropped",
							name: "GPTBot",
							reason: "ua_ai_agent",
							events: 2,
						},
						{
							day: "2026-11-04",
							verdict: "marked",
							name: "ua_impossible",
							reason: "ua_impossible",
							events: 1,
						},
					],
					networks: [
						{
							day: "2026-11-03",
							verdict: "dropped",
							asn: 15169,
							as_organization: "Google LLC",
							other: false,
							events: 5,
						},
						{
							day: "2026-11-03",
							verdict: "refused",
							asn: 14061,
							as_organization: "DigitalOcean, LLC",
							other: false,
							events: 100,
						},
						{
							day: "2026-11-04",
							verdict: "dropped",
							asn: 15169,
							as_organization: "Google LLC",
							other: false,
							events: 4,
						},
						{
							day: "2026-11-04",
							verdict: "dropped",
							asn: null,
							as_organization: null,
							other: false,
							events: 5,
						},
						{
							day: "2026-11-04",
							verdict: "marked",
							asn: null,
							as_organization: null,
							other: true,
							events: 1,
						},
					],
					taken: [
						{ day: "2026-11-03", events: 395 },
						{ day: "2026-11-04", events: 590 },
					],
					samples: [sample],
				}),
			},
		});
		const { status, body } = await call("GET", "/v0/bots", { token: ADMIN });
		expect(status).toBe(200);
		expect(v.is(Bots, body)).toBe(true);
		// Shares of the 1,085 events capture had, taken or refused, and of two days' quota of 1,000.
		const sent = (dropped: number, marked: number, refused: number) => ({
			events: dropped + marked + refused,
			dropped,
			marked,
			refused,
		});
		expect(body).toEqual({
			bot_filter: "drop",
			since: "2026-08-05",
			from: "2026-11-03",
			to: "2026-11-04",
			daily_event_quota: 1000,
			taken: 985,
			totals: { dropped: 14, marked: 1, refused: 100 },
			// Without Cloudflare's hosts, account and token, Turnstile's side says what to set.
			turnstile: expect.objectContaining({
				status: "not_configured",
				detail: expect.stringContaining("`cloudflare_hosts`"),
				issued: 0,
			}),
			share: 0.106,
			quota_share: 0.0075,
			bots: [
				{
					name: "curl",
					kind: "bot",
					...sent(0, 0, 100),
					reasons: ["rate_client"],
					share: 0.0922,
					quota_share: 0,
				},
				{
					name: "Googlebot",
					kind: "bot",
					...sent(9, 0, 0),
					reasons: ["ua_bot"],
					share: 0.0083,
					quota_share: 0.0045,
				},
				{
					name: "AhrefsBot",
					kind: "bot",
					...sent(3, 0, 0),
					reasons: ["ua_bot"],
					share: 0.0028,
					quota_share: 0.0015,
				},
				{
					name: "GPTBot",
					kind: "bot",
					...sent(2, 0, 0),
					reasons: ["ua_ai_agent"],
					share: 0.0018,
					quota_share: 0.001,
				},
				{
					name: "ua_impossible",
					kind: "reason",
					...sent(0, 1, 0),
					reasons: ["ua_impossible"],
					share: 0.0009,
					quota_share: 0.0005,
				},
			],
			networks: [
				{
					asn: 14061,
					as_organization: "DigitalOcean, LLC",
					kind: "network",
					...sent(0, 0, 100),
					share: 0.0922,
					quota_share: 0,
				},
				{
					asn: 15169,
					as_organization: "Google LLC",
					kind: "network",
					...sent(9, 0, 0),
					share: 0.0083,
					quota_share: 0.0045,
				},
				{
					asn: null,
					as_organization: null,
					kind: "unknown",
					...sent(5, 0, 0),
					share: 0.0046,
					quota_share: 0.0025,
				},
				{
					asn: null,
					as_organization: null,
					kind: "other",
					...sent(0, 1, 0),
					share: 0.0009,
					quota_share: 0.0005,
				},
			],
			reasons: [
				{ verdict: "refused", reason: "rate_client", events: 100 },
				{ verdict: "dropped", reason: "ua_bot", events: 12 },
				{ verdict: "dropped", reason: "ua_ai_agent", events: 2 },
				{ verdict: "marked", reason: "ua_impossible", events: 1 },
			],
			days: [
				{
					day: "2026-11-04",
					dropped: 9,
					marked: 1,
					refused: 0,
					taken: 590,
					quota_share: 0.01,
					reasons: [
						{ verdict: "dropped", reason: "ua_bot", events: 7 },
						{ verdict: "dropped", reason: "ua_ai_agent", events: 2 },
						{ verdict: "marked", reason: "ua_impossible", events: 1 },
					],
				},
				{
					day: "2026-11-03",
					dropped: 5,
					marked: 0,
					refused: 100,
					taken: 395,
					quota_share: 0.005,
					reasons: [
						{ verdict: "dropped", reason: "ua_bot", events: 5 },
						{ verdict: "refused", reason: "rate_client", events: 100 },
					],
				},
			],
			samples: [
				{
					timestamp: "2026-11-04T09:12:44.103Z",
					verdict: "dropped",
					reasons: ["ua_bot"],
					event: "$pageview",
					lib: "web",
					user_agent: sample.user_agent,
					host: "shop.example",
					country: "US",
					asn: 15169,
					as_organization: "Google LLC",
					cloudflare_score: null,
				},
			],
		});
		// Ingestion's scope, as its warnings are.
		const reader = await issue(["query:read"]);
		expect((await call("GET", "/v0/bots", { token: reader })).body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "ingestion_warning:read" },
		});
		// No usage objects, no audit.
		expect((await setup().call("GET", "/v0/bots", { token: ADMIN })).body).toMatchObject({
			code: "not_configured",
		});
	});

	it("read the bot audit of the UTC days asked, and say an object's older shape without its lists (§4.9)", async () => {
		const asked: Array<{ from?: string; to?: string }> = [];
		const { call } = setup({
			options: {
				bots: async (range) => {
					asked.push(range);
					return {
						bot_filter: "mark",
						since: "2026-06-25",
						days: [{ day: "2026-09-24", verdict: "marked", reason: "datacenter", events: 3 }],
						samples: [],
					};
				},
			},
		});
		const { status, body } = await call("GET", "/v0/bots?date_from=2026-09-01&date_to=2026-09-24", {
			token: ADMIN,
		});
		expect(status).toBe(200);
		expect(v.is(Bots, body)).toBe(true);
		expect(asked).toEqual([{ from: "2026-09-01", to: "2026-09-24" }]);
		// An object's older facts, without a range, a quota or what was taken: every day kept to
		// today, no lists, and no shares.
		expect(body).toMatchObject({
			from: "2026-06-25",
			to: "2026-09-24",
			daily_event_quota: null,
			taken: 0,
			share: null,
			quota_share: null,
			bots: [],
			networks: [],
		});
		await call("GET", "/v0/bots", { token: ADMIN });
		expect(asked[1]).toEqual({});
		for (const query of [
			"date_from=yesterday",
			"date_to=2026-13-45",
			"date_from=2026-09-24&date_to=2026-09-01",
		]) {
			const refused = await call("GET", `/v0/bots?${query}`, { token: ADMIN });
			expect(refused.status, query).toBe(400);
			expect(refused.body).toMatchObject({ code: "invalid_value" });
		}
	});

	it("are issued once, listed without their secret, and work", async () => {
		const { call, issue } = setup();
		const reader = await issue(["query:read"]);
		expect(reader).toMatch(/^prc_[A-Za-z0-9_-]{43}$/);
		const list = await call("GET", "/v0/tokens", { token: ADMIN });
		expect(v.is(TokenList, list.body)).toBe(true);
		expect(JSON.stringify(list.body)).not.toContain(reader);
		expect(at(list.body, "tokens.0")).toMatchObject({
			label: "test",
			scopes: ["query:read"],
			mask: `prc_…${reader.slice(-4)}`,
		});
		const me = await call("GET", "/v0", { token: reader });
		expect(at(me.body, "token")).toMatchObject({ label: "test", scopes: ["query:read"] });
	});

	it("do only what their scopes say", async () => {
		const { call, issue } = setup();
		const reader = await issue(["query:read"]);
		const denied = await call("GET", "/v0/tokens", { token: reader });
		expect(denied.status).toBe(403);
		expect(denied.body).toMatchObject({ code: "missing_scope", extra: { scope: "token:write" } });
		const writer = await issue(["token:write"]);
		expect(
			(
				await call("POST", "/v0/query", {
					token: writer,
					body: { kind: "trend", series: [{ event: "a" }] },
				})
			).status,
		).toBe(403);
	});

	it("cannot grant what they do not have", async () => {
		const { call, issue } = setup();
		const writer = await issue(["token:write", "query:read"]);
		expect(
			(
				await call("POST", "/v0/tokens", {
					token: writer,
					body: { label: "r", scopes: ["query:read"] },
				})
			).status,
		).toBe(201);
		for (const scopes of [["person:read"], ["*"]]) {
			const refused = await call("POST", "/v0/tokens", {
				token: writer,
				body: { label: "r", scopes },
			});
			expect(refused.status).toBe(403);
			expect(refused.body).toMatchObject({ code: "missing_scope", attr: "scopes" });
		}
	});

	it("stop working when revoked", async () => {
		const { call, issue } = setup();
		const reader = await issue(["query:read"]);
		const id = at(
			(await call("GET", "/v0/tokens", { token: ADMIN })).body,
			"tokens.0.id",
		) as string;
		expect((await call("DELETE", `/v0/tokens/${id}`, { token: ADMIN })).status).toBe(204);
		expect((await call("GET", "/v0", { token: reader })).status).toBe(401);
		expect((await call("DELETE", `/v0/tokens/${id}`, { token: ADMIN })).status).toBe(404);
	});

	it("stop working when they expire, and cannot be issued already expired", async () => {
		let now = NOW;
		const { call } = setup({ options: { now: () => now } });
		const early = await call("POST", "/v0/tokens", {
			token: ADMIN,
			body: { label: "old", scopes: ["query:read"], expires_at: "2026-09-01" },
		});
		expect(early.body).toMatchObject({ code: "invalid_value", attr: "expires_at" });
		const issued = await call("POST", "/v0/tokens", {
			token: ADMIN,
			body: { label: "short", scopes: ["query:read"], expires_at: "2026-09-24T13:00:00Z" },
		});
		const token = at(issued.body, "token") as string;
		expect((await call("GET", "/v0", { token })).status).toBe(200);
		now = Date.parse("2026-09-24T13:00:00Z");
		expect((await call("GET", "/v0", { token })).status).toBe(401);
	});

	it("last 90 days unless they say, never with `expires_at: null`, and no longer than their issuer", async () => {
		const DAY = 24 * 3_600_000;
		const { call } = setup();
		const made = async (token: string, body: Record<string, unknown>) =>
			call("POST", "/v0/tokens", {
				token,
				body: { label: "t", scopes: ["query:read", "token:write"], ...body },
			});
		const lasting = await made(ADMIN, {});
		expect(lasting.status).toBe(201);
		expect(at(lasting.body, "expires_at")).toBe(iso(NOW + 90 * DAY));
		expect(at(lasting.body, "created_by")).toBe("admin");
		const forever = await made(ADMIN, { expires_at: null });
		expect(at(forever.body, "expires_at")).toBeNull();
		// A token that expires issues none that outlasts it: by default it ends with it.
		const short = await made(ADMIN, { expires_at: "2026-10-01" });
		const shortToken = at(short.body, "token") as string;
		const capped = await made(shortToken, {});
		expect(capped.status).toBe(201);
		expect(at(capped.body, "expires_at")).toBe(at(short.body, "expires_at"));
		expect(at(capped.body, "created_by")).toBe(at(short.body, "id"));
		for (const expires_at of [null, "2026-12-01"]) {
			const refused = await made(shortToken, { expires_at });
			expect(refused.status, String(expires_at)).toBe(403);
			expect(refused.body).toMatchObject({ code: "outlives_issuer", attr: "expires_at" });
		}
		expect((await made(shortToken, { expires_at: "2026-09-30" })).status).toBe(201);
		// One that never expires may issue one that never does.
		const foreverToken = at(forever.body, "token") as string;
		expect(at((await made(foreverToken, { expires_at: null })).body, "expires_at")).toBeNull();
	});

	it("revoke every token they issued, and theirs, when revoked; and list who issued each", async () => {
		const { call } = setup();
		const issueWith = async (token: string, label: string) => {
			const { status, body } = await call("POST", "/v0/tokens", {
				token,
				body: { label, scopes: ["query:read", "token:write"] },
			});
			expect(status).toBe(201);
			return { id: at(body, "id") as string, token: at(body, "token") as string };
		};
		const leaked = await issueWith(ADMIN, "leaked");
		const minted = await issueWith(leaked.token, "minted");
		const deeper = await issueWith(minted.token, "deeper");
		const bystander = await issueWith(ADMIN, "bystander");
		const listed = (await call("GET", "/v0/tokens", { token: ADMIN })).body as {
			tokens: Array<{ id: string; created_by: string }>;
		};
		expect(new Map(listed.tokens.map((t) => [t.id, t.created_by]))).toEqual(
			new Map([
				[leaked.id, "admin"],
				[minted.id, leaked.id],
				[deeper.id, minted.id],
				[bystander.id, "admin"],
			]),
		);
		expect((await call("DELETE", `/v0/tokens/${leaked.id}`, { token: ADMIN })).status).toBe(204);
		for (const gone of [leaked, minted, deeper])
			expect((await call("GET", "/v0", { token: gone.token })).status).toBe(401);
		expect((await call("GET", "/v0", { token: bystander.token })).status).toBe(200);
	});

	it("issue nothing once revoked, though a location still holds their copy: none they issue outlives them", async () => {
		// Two locations, each with its own copies, over the one token object.
		const here = setup({ options: { tokenCache: memoryCache() } });
		const there = setup({ options: { tokenCache: memoryCache(), tokens: here.tokens } });
		const made = async (token: string, label: string) => {
			const { status, body } = await there.call("POST", "/v0/tokens", {
				token,
				body: { label, scopes: ["admin"], expires_at: null },
			});
			return { status, body, id: at(body, "id") as string, token: at(body, "token") as string };
		};
		const leaked = await made(ADMIN, "leaked");
		// Live, it issues, and what it issues works.
		const minted = await made(leaked.token, "minted");
		expect(minted.status).toBe(201);
		expect((await here.call("GET", "/v0", { token: minted.token })).status).toBe(200);
		expect((await here.call("DELETE", `/v0/tokens/${leaked.id}`, { token: ADMIN })).status).toBe(
			204,
		);
		// There, its copy still answers for the minute; but the token object, asked, issues nothing.
		expect((await there.call("GET", "/v0", { token: leaked.token })).status).toBe(200);
		const survivor = await made(leaked.token, "survivor");
		expect(survivor.status).toBe(401);
		expect(survivor.body).toMatchObject({ code: "unauthorized" });
		// Nothing of its line is left: what it issued before went with it, and after there is none.
		expect((await here.call("GET", "/v0/tokens", { token: ADMIN })).body).toEqual({ tokens: [] });
		expect((await here.call("GET", "/v0", { token: minted.token })).status).toBe(401);
	});

	it("issue a proxy secret with `capture:proxy` alone: for one project, lasting until revoked, and refused by the API", async () => {
		const { call, tokens } = setup();
		const issued = await call("POST", "/v0/tokens", {
			token: ADMIN,
			body: { label: "vercel: shop", scopes: ["capture:proxy"] },
		});
		expect(issued.status).toBe(201);
		const secret = at(issued.body, "token") as string;
		expect(secret).toMatch(/^prx_[A-Za-z0-9_-]{43}$/);
		expect(issued.body).toMatchObject({
			scopes: ["capture:proxy"],
			projects: ["test"],
			expires_at: null,
			template: "proxy",
			limited: true,
			mask: `prx_…${secret.slice(-4)}`,
		});
		expect(at(issued.body, "warning")).toBeUndefined();
		const list = await call("GET", "/v0/tokens", { token: ADMIN });
		expect(v.is(TokenList, list.body)).toBe(true);
		// Never the API's, whatever the route asks.
		const refused = await call("GET", "/v0", { token: secret });
		expect(refused.status).toBe(401);
		expect(JSON.stringify(refused.body)).toContain("proxy secret");
		// What capture asks: live, for its one project, until revoked.
		expect(await verifyProxySecret(secret, { store: tokens, now: NOW })).toMatchObject({
			label: "vercel: shop",
			project: "test",
		});
		expect(await verifyProxySecret(`${secret.slice(0, -1)}x`, { store: tokens, now: NOW })).toBe(
			null,
		);
		const id = at(issued.body, "id") as string;
		expect((await call("DELETE", `/v0/tokens/${id}`, { token: ADMIN })).status).toBe(204);
		expect(await verifyProxySecret(secret, { store: tokens, now: NOW })).toBeNull();
	});

	it("never take an API token as a proxy secret, nor `*` as `capture:proxy`", async () => {
		const { issue, tokens } = setup();
		const all = await issue(["*"]);
		expect(await verifyProxySecret(all, { store: tokens, now: NOW })).toBeNull();
		expect(await verifyProxySecret(`prx_${all.slice(4)}`, { store: tokens, now: NOW })).toBeNull();
	});

	it("refuse a proxy secret with other scopes, full access, every project, or an issuer without project:write", async () => {
		const { call, issue } = setup();
		const ask = (token: string, body: Record<string, unknown>) =>
			call("POST", "/v0/tokens", {
				token,
				body: { label: "p", scopes: ["capture:proxy"], ...body },
			});
		const mixed = await ask(ADMIN, { scopes: ["capture:proxy", "query:read"] });
		expect(mixed.status).toBe(400);
		expect(mixed.body).toMatchObject({ code: "invalid_value", attr: "scopes" });
		const full = await ask(ADMIN, { full_access: true });
		expect(full.body).toMatchObject({ code: "contradictory", attr: "full_access" });
		const every = await ask(ADMIN, { projects: ["*"] });
		expect(every.status).toBe(400);
		expect(every.body).toMatchObject({ code: "invalid_value", attr: "projects" });
		const writer = await issue(["token:write"]);
		const denied = await ask(writer, {});
		expect(denied.status).toBe(403);
		expect(denied.body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "project:write" },
		});
		const owner = await issue(["token:write", "project:write"]);
		expect((await ask(owner, {})).status).toBe(201);
	});

	it("never end a proxy secret with an issuer that expires, unless it says, and then past its issuer too", async () => {
		const { call } = setup();
		const short = await call("POST", "/v0/tokens", {
			token: ADMIN,
			body: {
				label: "short",
				scopes: ["token:write", "project:write"],
				expires_at: "2026-10-01",
			},
		});
		const issuer = at(short.body, "token") as string;
		const ask = (body: Record<string, unknown>) =>
			call("POST", "/v0/tokens", {
				token: issuer,
				body: { label: "p", scopes: ["capture:proxy"], ...body },
			});
		for (const body of [{}, { expires_at: null }]) {
			const proxy = await ask(body);
			expect(proxy.status, JSON.stringify(body)).toBe(201);
			expect(at(proxy.body, "expires_at")).toBeNull();
		}
		// Named, it holds, with no ceiling: later than the issuer's own.
		const named = await ask({ expires_at: "2027-01-01T00:00:00Z" });
		expect(named.status).toBe(201);
		expect(at(named.body, "expires_at")).toBe("2027-01-01T00:00:00Z");
		expect((await ask({ expires_at: "2026-09-01" })).body).toMatchObject({
			code: "invalid_value",
			attr: "expires_at",
		});
		// Any other token it issues still ends with it.
		const other = await call("POST", "/v0/tokens", {
			token: issuer,
			body: { label: "t", scopes: ["token:write"], expires_at: null },
		});
		expect(other.body).toMatchObject({ code: "outlives_issuer" });
	});

	it("leave a proxy secret, and its cached copy, when its issuer is revoked: it goes by its own id", async () => {
		const cache = memoryCache();
		const { call, tokens } = setup({ options: { tokenCache: cache } });
		const capture = (secret: string) =>
			verifyProxySecret(secret, { store: tokens, cache, now: NOW });
		const made = async (token: string, scopes: string[]) => {
			const { status, body } = await call("POST", "/v0/tokens", {
				token,
				body: { label: scopes.join(" "), scopes },
			});
			expect(status).toBe(201);
			return { id: at(body, "id") as string, token: at(body, "token") as string };
		};
		const issuer = await made(ADMIN, ["token:write", "project:write", "query:read"]);
		const minted = await made(issuer.token, ["query:read"]);
		const proxy = await made(issuer.token, ["capture:proxy"]);
		// Each read once, so this location holds a copy of each.
		for (const live of [issuer, minted])
			expect((await call("GET", "/v0", { token: live.token })).status).toBe(200);
		expect(await capture(proxy.token)).toMatchObject({ id: proxy.id });
		expect((await call("DELETE", `/v0/tokens/${issuer.id}`, { token: ADMIN })).status).toBe(204);
		// The issuer and what else it issued gone here at once, their copies dropped.
		for (const gone of [issuer, minted])
			expect((await call("GET", "/v0", { token: gone.token })).status).toBe(401);
		// The proxy secret still live, in the object and in this location's copy alike.
		expect(await tokens.verify(await hashOf(proxy.token), NOW)).toMatchObject({ id: proxy.id });
		expect(await capture(proxy.token)).toMatchObject({ id: proxy.id, project: "test" });
		const listed = (await call("GET", "/v0/tokens", { token: ADMIN })).body as {
			tokens: Array<{ id: string; created_by: string }>;
		};
		expect(listed.tokens).toEqual([
			expect.objectContaining({ id: proxy.id, created_by: issuer.id }),
		]);
		// Revoked by its own id, it goes, its copy here with it.
		expect((await call("DELETE", `/v0/tokens/${proxy.id}`, { token: ADMIN })).status).toBe(204);
		expect(await capture(proxy.token)).toBeNull();
		expect((await call("GET", "/v0/tokens", { token: ADMIN })).body).toEqual({ tokens: [] });
	});

	it("are listed, issued and revoked by the app's person for proxy secrets alone, who asks nothing else", async () => {
		const { call, issue, options } = setup();
		const keeper = {
			id: "oauth:user-1",
			label: "Ada",
			scopes: ["token:write", "project:write"] as const,
			template: "custom",
			limited: true,
			projects: ["test"],
			proxySecretsOnly: true,
		};
		const as = async (who: typeof keeper, method: string, path: string, body?: unknown) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method,
					headers: { "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
				ENV,
				{ ...options, caller: { ...who, scopes: [...who.scopes] } },
			);
			const text = (await response?.text()) ?? "";
			return { status: response?.status, body: text ? (JSON.parse(text) as unknown) : null };
		};
		await issue(["query:read"]);
		const theirs = await call("POST", "/v0/tokens", {
			token: ADMIN,
			body: { label: "shop: nginx", scopes: ["capture:proxy"] },
		});
		const apiToken = at((await call("GET", "/v0/tokens", { token: ADMIN })).body, "tokens.0.id");

		// Listed: the proxy secrets alone.
		const listed = await as(keeper, "GET", "/v0/tokens");
		expect(listed.status).toBe(200);
		expect((listed.body as { tokens: Array<{ id: string }> }).tokens.map((t) => t.id)).toEqual([
			at(theirs.body, "id"),
		]);

		// Issued: a proxy secret, theirs, never expiring; anything else refused.
		const made = await as(keeper, "POST", "/v0/tokens", {
			label: "shop: Vercel",
			scopes: ["capture:proxy"],
		});
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({
			scopes: ["capture:proxy"],
			created_by: "oauth:user-1",
			expires_at: null,
			projects: ["test"],
			template: "proxy",
		});
		for (const body of [
			{ label: "t", scopes: ["token:write"] },
			{ label: "t", scopes: ["project:write"] },
			{ label: "t" },
		]) {
			const refused = await as(keeper, "POST", "/v0/tokens", body);
			expect(refused.status, JSON.stringify(body)).toBe(403);
			expect(refused.body).toMatchObject({ code: "proxy_secrets_only" });
		}

		// Revoked: a proxy secret; any other token is none it knows of.
		expect((await as(keeper, "DELETE", `/v0/tokens/${String(apiToken)}`)).status).toBe(404);
		expect((await as(keeper, "DELETE", `/v0/tokens/${String(at(made.body, "id"))}`)).status).toBe(
			204,
		);
		expect(at((await call("GET", "/v0/tokens", { token: ADMIN })).body, "tokens.length")).toBe(2);

		// Nothing else, whatever its scopes would say.
		for (const [method, path] of [
			["GET", "/v0"],
			["GET", "/v0/project/settings"],
			["PATCH", "/v0/project/settings"],
		] as const) {
			const refused = await as(keeper, method, path, method === "GET" ? undefined : {});
			expect(refused.status, path).toBe(403);
			expect(refused.body).toMatchObject({ code: "proxy_secrets_only" });
		}

		// And as the API asks of anyone: `project:write` to issue one.
		const reader = { ...keeper, scopes: ["token:write"] as const };
		const denied = await as(reader as never, "POST", "/v0/tokens", {
			label: "p",
			scopes: ["capture:proxy"],
		});
		expect(denied.body).toMatchObject({ code: "missing_scope", extra: { scope: "project:write" } });
	});

	describe("proxy secrets in the activity record (§5.45)", () => {
		const recording = () => {
			const p = setup({ options: { flags: new MemoryFlagStore() } });
			const entries = async () =>
				at((await p.call("GET", "/v0/activity", { token: ADMIN })).body, "entries") as Array<
					Record<string, unknown>
				>;
			const made = async (token: string, scopes: string[], label = scopes.join(" ")) => {
				const { status, body } = await p.call("POST", "/v0/tokens", {
					token,
					body: { label, scopes },
				});
				expect(status, JSON.stringify(body)).toBe(201);
				return { id: at(body, "id") as string, token: at(body, "token") as string };
			};
			return { ...p, entries, made };
		};

		it("record a proxy secret's issuing, whoever issues it", async () => {
			const p = recording();
			const issuer = await p.made(ADMIN, ["token:write", "project:write"], "an agent");
			const secret = await p.made(issuer.token, ["capture:proxy"], "shop: Vercel");
			const [entry] = await p.entries();
			expect(entry).toMatchObject({
				scope: "ProjectSecretAPIKey",
				item_id: secret.id,
				item_key: "shop: Vercel",
				activity: "created",
				principal: { id: issuer.id, label: "an agent" },
				limited: true,
				exposure: "none",
				reversible: false,
			});
			// The app's person, as any other.
			const keeper = {
				id: "oauth:user-1",
				label: "Ada",
				scopes: ["token:write", "project:write"] as Grant[],
				template: "custom",
				limited: true,
				projects: ["test"],
				proxySecretsOnly: true,
			};
			const theirs = await handleApi(
				new Request("https://example.com/v0/tokens", {
					method: "POST",
					headers: { "content-type": "application/json", "x-plovent-intent": "the nginx box" },
					body: JSON.stringify({ label: "shop: nginx", scopes: ["capture:proxy"] }),
				}),
				ENV,
				{ ...p.options, caller: keeper },
			);
			expect(theirs?.status).toBe(201);
			expect((await p.entries())[0]).toMatchObject({
				scope: "ProjectSecretAPIKey",
				item_key: "shop: nginx",
				activity: "created",
				principal: { id: "oauth:user-1", label: "Ada" },
				reason: "the nginx box",
			});
		});

		it("record a proxy secret revoked by its own id, and none its issuer's revocation leaves", async () => {
			const p = recording();
			const issuer = await p.made(ADMIN, ["token:write", "project:write"]);
			const secret = await p.made(issuer.token, ["capture:proxy"], "shop: Vercel");
			expect((await p.call("DELETE", `/v0/tokens/${issuer.id}`, { token: ADMIN })).status).toBe(
				204,
			);
			expect((await p.entries()).map((entry) => entry.activity)).toEqual(["created"]);
			expect((await p.call("DELETE", `/v0/tokens/${secret.id}`, { token: ADMIN })).status).toBe(
				204,
			);
			const [entry] = await p.entries();
			expect(entry).toMatchObject({
				scope: "ProjectSecretAPIKey",
				item_id: secret.id,
				item_key: "shop: Vercel",
				activity: "deleted",
				principal: { id: "admin" },
				limited: false,
			});
		});

		it("record nothing of any other token, issued or revoked", async () => {
			const p = recording();
			const token = await p.made(ADMIN, ["query:read"]);
			await p.made(ADMIN, ["agent"]);
			expect((await p.call("DELETE", `/v0/tokens/${token.id}`, { token: ADMIN })).status).toBe(204);
			expect(await p.entries()).toEqual([]);
		});

		it("keep the secret's id, label, project and times, never the secret or its hash", async () => {
			const p = recording();
			const secret = await p.made(ADMIN, ["capture:proxy"], "shop: Vercel");
			await p.call("DELETE", `/v0/tokens/${secret.id}`, { token: ADMIN });
			const [revoked, issued] = await p.entries();
			const kept = {
				id: secret.id,
				label: "shop: Vercel",
				project: "test",
				created_at: iso(NOW),
				expires_at: null,
			};
			for (const [entry, side] of [
				[issued, "after"],
				[revoked, "before"],
			] as const) {
				const whole = (await p.call("GET", `/v0/activity/${String(entry?.id)}`, { token: ADMIN }))
					.body as Record<string, unknown>;
				expect(whole[side]).toEqual(kept);
				expect(whole[side === "after" ? "before" : "after"]).toBeNull();
				const text = JSON.stringify(whole);
				expect(text).not.toContain(secret.token);
				expect(text).not.toContain(secret.token.slice(4));
				expect(text).not.toContain(await hashOf(secret.token));
			}
		});

		it("refuse to put either back: a revoked secret is gone, an issued one is revoked", async () => {
			const p = recording();
			const secret = await p.made(ADMIN, ["capture:proxy"], "shop: Vercel");
			await p.call("DELETE", `/v0/tokens/${secret.id}`, { token: ADMIN });
			const [revoked, issued] = await p.entries();
			for (const [entry, says] of [
				[issued, "DELETE /v0/tokens/{id}"],
				[revoked, "gone for good"],
			] as const) {
				const refused = await p.call("POST", `/v0/activity/${String(entry?.id)}/revert`, {
					token: ADMIN,
				});
				expect(refused.status).toBe(409);
				expect(refused.body).toMatchObject({ code: "conflict" });
				expect(at(refused.body, "detail")).toContain(says);
			}
			// Asked with `token:write`, what issues and revokes one.
			const reader = await p.made(ADMIN, ["activity_log:read", "project:write"]);
			const scoped = await p.call("POST", `/v0/activity/${String(issued?.id)}/revert`, {
				token: reader.token,
			});
			expect(scoped.status).toBe(403);
			expect(scoped.body).toMatchObject({ extra: { scope: "token:write" } });
			expect(await p.entries()).toHaveLength(2);
		});
	});

	it("are only ADMIN_TOKEN where the deployment has no token object", async () => {
		const { call } = setup({
			options: { tokens: undefined as never, now: () => NOW, engine: engine().run },
		});
		const refused = await call("GET", "/v0/tokens", { token: ADMIN });
		expect(refused.body).toMatchObject({ code: "not_configured" });
	});
});

describe("the deployment's health (§4.8)", () => {
	const HEALTH: Health = {
		status: "unhealthy",
		checked_at: NOW,
		version: { id: "v-1", tag: null, timestamp: null },
		problems: [{ code: "late", subject: "cron", detail: "the hourly cron last ran at …" }],
		notices: [{ code: "budget", subject: "test 80%", detail: "2026-11 has cost $40.61 of …" }],
		heartbeats: [
			{
				name: "cron",
				state: "late",
				ok_at: NOW - 3 * 3_600_000,
				failed_at: null,
				error: null,
				due_at: NOW - 3_600_000,
			},
			{
				name: "backup",
				state: "ok",
				ok_at: NOW - 7 * 3_600_000,
				failed_at: null,
				error: null,
				due_at: NOW + 41 * 3_600_000,
				report: { files_copied: 412, bytes_copied: 80_500_113, files_skipped: 9_310, errors: 0 },
			},
		],
		daily_job: { started_at: NOW - 3_600_000, ended_at: null, exit_code: null, reason: null },
		erasures: { pending: 0, oldest_pending_at: null },
		dropped_rows: null,
		dead_letters: {
			days: 28,
			batches: 2,
			events: 140,
			oldest_at: NOW - 7_200_000,
			to_replay: 1,
			by_reason: { Unsent: 2 },
			truncated: false,
		},
		budgets: [
			{
				project: "test",
				budget: 50,
				month: "2026-11",
				events: 19_000_000,
				spent: 40.6106,
				costs: { events: 40.6106, recordings: 0, evaluations: 0 },
				projected: 61.239,
			},
		],
	};

	it("answers a token on every project with what the deployment found, its times as ISO 8601", async () => {
		const { call, issue } = setup({ options: { health: async () => HEALTH } });
		const reader = await issue(["project:read"]);
		const { status, body } = await call("GET", "/v0/health", { token: reader });
		expect(status).toBe(200);
		expect(v.is(HealthAnswer, body)).toBe(true);
		expect(body).toMatchObject({
			status: "unhealthy",
			checked_at: iso(NOW),
			problems: [{ code: "late", subject: "cron" }],
			notices: [{ code: "budget", subject: "test 80%" }],
			heartbeats: [
				{ name: "cron", state: "late", ok_at: iso(NOW - 3 * 3_600_000) },
				{
					name: "backup",
					state: "ok",
					due_at: iso(NOW + 41 * 3_600_000),
					report: { files_copied: 412, bytes_copied: 80_500_113, files_skipped: 9_310, errors: 0 },
				},
			],
			daily_job: { started_at: iso(NOW - 3_600_000), ended_at: null },
			dropped_rows: null,
			dead_letters: { batches: 2, oldest_at: iso(NOW - 7_200_000), to_replay: 1 },
			budgets: [{ project: "test", budget: 50, spent: 40.61, projected: 61.24 }],
		});
		// A heartbeat that keeps no report says none.
		expect((body as { heartbeats: object[] }).heartbeats[0]).not.toHaveProperty("report");
	});

	it("is not_configured where the deployment does not check itself", async () => {
		const { call } = setup();
		expect((await call("GET", "/v0/health", { token: ADMIN })).body).toMatchObject({
			code: "not_configured",
		});
	});

	it("is for a token that acts on every project, where the deployment has several", async () => {
		const site = { id: "site", token: "phc_site", name: "Site" };
		const docs = { id: "docs", token: "phc_docs", name: "Docs" };
		const projects = {
			list: () => [site, docs],
			defaultProject: site,
			optionsFor: () => ({}),
		};
		const { call } = setup({ options: { health: async () => HEALTH, projects } });
		const issueFor = async (on: string[]) =>
			at(
				(
					await call("POST", "/v0/tokens", {
						token: ADMIN,
						body: { label: "h", scopes: ["project:read"], projects: on },
					})
				).body,
				"token",
			) as string;
		const one = await call("GET", "/v0/health", { token: await issueFor(["site"]) });
		expect(one.status).toBe(403);
		expect(one.body).toMatchObject({ code: "wrong_project" });
		expect((await call("GET", "/v0/health", { token: await issueFor(["*"]) })).status).toBe(200);
	});
});

describe("feature flags", () => {
	/** A store whose ids and seeds count up, so a test can name them. */
	const flags = () => {
		let n = 0;
		const allocate = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
		return setup({ options: { flags: new MemoryFlagStore(allocate) } });
	};
	const release = (value: unknown, properties: unknown[] = []) => ({
		rule_type: "targeted_release",
		targeting: { properties },
		value,
	});
	const rollout = (percentage: number) => ({
		rule_type: "percentage_rollout",
		targeting: { properties: [] },
		value: true,
		rollout_percentage: percentage,
		on_rollout_miss: "continue",
	});
	const filters = (rules: object[], fields: Record<string, unknown> = {}) => ({
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules,
		...fields,
	});
	const beta = {
		key: "beta-search",
		name: "Beta search",
		filters: filters([
			release(true, [{ type: "person", key: "plan", operator: "exact", value: "enterprise" }]),
			rollout(50),
		]),
	};
	const rulesOf = (body: unknown) => at(body, "filters.rules") as Record<string, unknown>[];

	it("makes, lists, reads, changes and deletes a flag, its version counting the changes", async () => {
		const { call } = flags();
		const made = await call("POST", "/v0/flags", { token: ADMIN, body: beta });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			id: 1,
			key: "beta-search",
			active: true,
			version: 1,
			created_by: "admin",
			evaluation_runtime: "all",
		});
		// The server gives each rule an id, and a randomized rule its seed.
		expect(rulesOf(made.body)).toEqual([
			{ ...beta.filters.rules[0], id: "00000000-0000-4000-8000-000000000001" },
			{
				...beta.filters.rules[1],
				id: "00000000-0000-4000-8000-000000000002",
				seed: "00000000-0000-4000-8000-000000000003",
				assignment_algorithm: "sha1_60_v1",
			},
		]);
		expect((await call("GET", "/v0/flags", { token: ADMIN })).body).toMatchObject({
			flags: [{ key: "beta-search" }],
		});
		const changed = await call("PATCH", "/v0/flags/beta-search", {
			token: ADMIN,
			body: { active: false },
		});
		expect(changed.body).toMatchObject({ active: false, version: 2 });
		expect(rulesOf(changed.body)).toEqual(rulesOf(made.body));
		expect((await call("DELETE", "/v0/flags/beta-search", { token: ADMIN })).status).toBe(204);
		expect((await call("GET", "/v0/flags/beta-search", { token: ADMIN })).status).toBe(404);
		// A deleted flag's key is free again.
		expect((await call("POST", "/v0/flags", { token: ADMIN, body: beta })).status).toBe(201);
	});

	it("keeps a rule's id and seed as it moves, and refuses what only the server may choose", async () => {
		const { call } = flags();
		const made = await call("POST", "/v0/flags", { token: ADMIN, body: beta });
		const [targeted = {}, randomized = {}] = rulesOf(made.body);
		const change = (rules: object[]) =>
			call("PATCH", "/v0/flags/beta-search", { token: ADMIN, body: { filters: filters(rules) } });

		// Reordered and edited, each rule keeps its identity; the seed need not be sent back.
		const { seed: _, ...unseeded } = randomized;
		const moved = await change([{ ...unseeded, rollout_percentage: 60 }, targeted]);
		expect(moved.status, JSON.stringify(moved.body)).toBe(200);
		expect(rulesOf(moved.body)).toEqual([{ ...randomized, rollout_percentage: 60 }, targeted]);

		const refusal = async (rules: object[]) => {
			const { status, body } = await change(rules);
			expect(status, JSON.stringify(body)).toBe(400);
			return { code: at(body, "code"), attr: at(body, "attr") };
		};
		expect(await refusal([{ ...randomized, seed: "chosen" }])).toEqual({
			code: "invalid_value",
			attr: "filters.rules[0].seed",
		});
		expect(await refusal([{ ...rollout(10), seed: "chosen" }])).toEqual({
			code: "invalid_value",
			attr: "filters.rules[0].seed",
		});
		expect(
			await refusal([{ ...release(true), id: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" }]),
		).toEqual({ code: "invalid_value", attr: "filters.rules[0].id" });
		expect(await refusal([targeted, targeted])).toEqual({
			code: "not_unique",
			attr: "filters.rules[1].id",
		});
	});

	it("shares a holdout's seed among the flags that hold it", async () => {
		const { call } = flags();
		const experiment = (holdout: Record<string, unknown>) => ({
			rule_type: "experiment",
			targeting: { properties: [] },
			experiment_id: 42,
			paused: false,
			rollout_percentage: 100,
			on_rollout_miss: "continue",
			variants: [
				{ key: "control", weight: 50, value: false },
				{ key: "test", weight: 50, value: true },
			],
			holdout,
		});
		const first = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "first", filters: filters([experiment({ id: 7, exclusion_percentage: 10 })]) },
		});
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		const second = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "second", filters: filters([experiment({ id: 7, exclusion_percentage: 10 })]) },
		});
		const holdoutOf = (body: unknown) => rulesOf(body)[0]?.holdout as Record<string, unknown>;
		expect(holdoutOf(second.body).seed).toBe(holdoutOf(first.body).seed);
		expect(rulesOf(second.body)[0]?.seed).not.toBe(rulesOf(first.body)[0]?.seed);
	});

	it("refuses a key twice, and deleting a flag others depend on", async () => {
		const { call } = flags();
		await call("POST", "/v0/flags", { token: ADMIN, body: beta });
		const twice = await call("POST", "/v0/flags", { token: ADMIN, body: beta });
		expect(twice.status).toBe(409);
		const dependent = {
			key: "beta-search-suggestions",
			filters: filters([
				release(true, [
					{ type: "flag", key: "beta-search", operator: "flag_evaluates_to", value: true },
				]),
			]),
		};
		expect((await call("POST", "/v0/flags", { token: ADMIN, body: dependent })).status).toBe(201);
		const refused = await call("DELETE", "/v0/flags/beta-search", { token: ADMIN });
		expect(refused.status).toBe(409);
		expect(String(at(refused.body, "detail"))).toContain(
			"beta-search-suggestions depend on beta-search",
		);
	});

	it("refuses, naming the field, what it cannot evaluate or run safely", async () => {
		const { call } = flags();
		const refusal = async (body: unknown) => {
			const { status, body: answer } = await call("POST", "/v0/flags", { token: ADMIN, body });
			expect(status, JSON.stringify(answer)).toBe(400);
			return { code: at(answer, "code"), attr: at(answer, "attr") };
		};
		const property = (p: Record<string, unknown>) => ({
			key: "f",
			filters: filters([release(true, [p])]),
		});
		const at0 = "filters.rules[0].targeting.properties[0]";

		expect(
			await refusal({
				key: "f",
				filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
			}),
		).toEqual({ code: "unsupported", attr: "filters.version" });
		expect(await refusal(property({ type: "cohort", key: "id", value: 4 }))).toEqual({
			code: "invalid_value",
			attr: `${at0}.value`,
		});
		expect(
			await refusal(property({ type: "person", key: "email", operator: "regex", value: "a(?=b)" })),
		).toEqual({ code: "invalid_value", attr: `${at0}.value` });
		expect(
			await refusal(property({ type: "person", key: "email", operator: "regex", value: "(?x)a" })),
		).toEqual({ code: "invalid_value", attr: `${at0}.value` });
		expect(
			await refusal(property({ type: "person", key: "age", operator: "between", value: [1, 2] })),
		).toMatchObject({ attr: `${at0}.operator` });
		expect(
			await refusal(
				property({ type: "person", key: "version", operator: "semver_gt", value: "v1" }),
			),
		).toEqual({ code: "invalid_value", attr: `${at0}.value` });
		expect(
			await refusal(
				property({ type: "flag", key: "nowhere", operator: "flag_evaluates_to", value: true }),
			),
		).toEqual({ code: "invalid_value", attr: `${at0}.key` });
		expect(await refusal({ key: "f", filters: filters([release("on")]) })).toEqual({
			code: "invalid_value",
			attr: "filters.rules[0].value",
		});
		expect(await refusal({ key: "f", filters: filters([{ ...rollout(33.333) }]) })).toEqual({
			code: "invalid_value",
			attr: "filters.rules[0].rollout_percentage",
		});
		expect(
			await refusal({
				key: "f",
				filters: filters([
					{
						rule_type: "experiment",
						targeting: { properties: [] },
						experiment_id: 1,
						paused: false,
						rollout_percentage: 100,
						on_rollout_miss: "continue",
						variants: [
							{ key: "a", weight: 50, value: true },
							{ key: "b", weight: 40, value: false },
						],
					},
				]),
			}),
		).toEqual({ code: "invalid_value", attr: "filters.rules[0].variants" });
		expect(await refusal({ key: "f", surprise: 1 })).toMatchObject({ attr: "surprise" });
	});

	it("takes a pattern that would backtrack, which RE2 runs in linear time", async () => {
		const { call } = flags();
		const nested = { type: "person", key: "email", operator: "regex", value: "(a+)+$" };
		const made = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "nested", filters: filters([release(true, [nested])]) },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
	});

	it("lists every problem when there is more than one", async () => {
		const { call } = flags();
		const { status, body } = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "f", filters: filters([release("on"), release("off")]) },
		});
		expect(status).toBe(400);
		expect(at(body, "extra.problems")).toEqual([
			expect.objectContaining({ attr: "filters.rules[0].value" }),
			expect.objectContaining({ attr: "filters.rules[1].value" }),
		]);
	});

	it("keeps a flag's return type, and refuses a dependency that would make a cycle", async () => {
		const { call } = flags();
		const on = (key: string, dependency?: string) => ({
			key,
			filters: filters(
				dependency
					? [
							release(true, [
								{ type: "flag", key: dependency, operator: "flag_evaluates_to", value: true },
							]),
						]
					: [],
			),
		});
		await call("POST", "/v0/flags", { token: ADMIN, body: on("a") });
		await call("POST", "/v0/flags", { token: ADMIN, body: on("b", "a") });
		const cycle = await call("PATCH", "/v0/flags/a", {
			token: ADMIN,
			body: { filters: on("a", "b").filters },
		});
		expect(cycle.status).toBe(400);
		expect(String(at(cycle.body, "detail"))).toContain("cycle");
		const retyped = await call("PATCH", "/v0/flags/a", {
			token: ADMIN,
			body: { filters: filters([], { return_type: "string", default_value: null }) },
		});
		expect(retyped.status).toBe(400);
		expect(at(retyped.body, "attr")).toBe("filters.return_type");
	});

	it("makes number and object flags, and holds their values to their types", async () => {
		const { call } = flags();
		const number = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				key: "seat-limit",
				filters: filters([release(25)], { return_type: "number", default_value: 5 }),
			},
		});
		expect(number.status, JSON.stringify(number.body)).toBe(201);
		const object = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				key: "layout",
				filters: filters([release({ theme: "dark" })], {
					return_type: "object",
					default_value: null,
				}),
			},
		});
		expect(object.status, JSON.stringify(object.body)).toBe(201);

		const wrong = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				key: "limit",
				filters: filters([release(2 ** 53)], { return_type: "number", default_value: 5 }),
			},
		});
		expect(wrong.status).toBe(400);
		expect(wrong.body).toMatchObject({ attr: "filters.rules[0].value" });
		const retyped = await call("PATCH", "/v0/flags/seat-limit", {
			token: ADMIN,
			body: { filters: filters([], { return_type: "object", default_value: {} }) },
		});
		expect(retyped.body).toMatchObject({ attr: "filters.return_type" });
	});

	it("says flags are not set up where the store is not bound", async () => {
		const { call } = setup();
		expect((await call("GET", "/v0/flags", { token: ADMIN })).body).toMatchObject({
			code: "not_configured",
		});
	});
});

describe("group flags and group types", () => {
	const store = () => {
		const flags = new MemoryFlagStore();
		return { flags, ...setup({ options: { flags } }) };
	};
	const plan = (index: number | null) => ({
		type: "group",
		key: "plan",
		operator: "exact",
		value: "pro",
		group_type_index: index,
	});
	const filters = (properties: unknown[], index?: number) => ({
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [{ rule_type: "targeted_release", targeting: { properties }, value: true }],
		...(index === undefined ? {} : { aggregation_group_type_index: index }),
	});

	it("lists the group types, by index, as events first named them", async () => {
		const { call, flags, issue } = store();
		expect((await call("GET", "/v0/group_types", { token: ADMIN })).body).toEqual({
			group_types: [],
		});
		await flags.seeGroupTypes(["company", "team"], NOW);
		expect((await call("GET", "/v0/group_types", { token: ADMIN })).body).toEqual({
			group_types: [
				{ group_type_index: 0, group_type: "company" },
				{ group_type_index: 1, group_type: "team" },
			],
		});
		const reader = await issue(["group:read"]);
		expect((await call("GET", "/v0/group_types", { token: reader })).status).toBe(200);
		const flagger = await issue(["feature_flag:read"]);
		expect((await call("GET", "/v0/group_types", { token: flagger })).body).toMatchObject({
			extra: { scope: "group:read" },
		});
	});

	it("makes group flags, and person flags, with properties of any group type", async () => {
		const { call } = store();
		for (const [key, body] of [
			["pro-companies", filters([plan(0), plan(null)], 0)],
			["pro-teams-of-companies", filters([plan(1)], 0)],
			["in-a-pro-company", filters([plan(0)])],
		] as const) {
			const made = await call("POST", "/v0/flags", { token: ADMIN, body: { key, filters: body } });
			expect(made.status, JSON.stringify(made.body)).toBe(201);
		}

		const refusal = async (body: unknown) => {
			const { status, body: answer } = await call("POST", "/v0/flags", { token: ADMIN, body });
			expect(status, JSON.stringify(answer)).toBe(400);
			return { code: at(answer, "code"), attr: at(answer, "attr") };
		};
		expect(await refusal({ key: "f", filters: filters([plan(null)]) })).toEqual({
			code: "invalid_value",
			attr: "filters.rules[0].targeting.properties[0].group_type_index",
		});
		expect(await refusal({ key: "f", filters: filters([], 5) })).toMatchObject({
			attr: "filters.aggregation_group_type_index",
		});
	});

	it("sets group types by hand, with group:write, as a project moved from PostHog has them", async () => {
		const { call, flags, issue } = store();
		await flags.seeGroupTypes(["team", "company"], NOW);
		const set = await call("PUT", "/v0/group_types", {
			token: ADMIN,
			body: {
				group_types: [
					{ group_type_index: 0, group_type: "company" },
					{ group_type_index: 1, group_type: "team" },
				],
			},
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toEqual({
			group_types: [
				{ group_type_index: 0, group_type: "company" },
				{ group_type_index: 1, group_type: "team" },
			],
		});
		const dropped = await call("PUT", "/v0/group_types", {
			token: ADMIN,
			body: { group_types: [{ group_type_index: 0, group_type: "company" }] },
		});
		expect(dropped.status).toBe(400);
		expect(String(at(dropped.body, "detail"))).toContain("team");
		const twice = await call("PUT", "/v0/group_types", {
			token: ADMIN,
			body: {
				group_types: [
					{ group_type_index: 0, group_type: "company" },
					{ group_type_index: 0, group_type: "team" },
				],
			},
		});
		expect(twice.body).toMatchObject({
			code: "not_unique",
			attr: "group_types[1].group_type_index",
		});

		await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "for-teams", filters: filters([], 1) },
		});
		const moved = await call("PUT", "/v0/group_types", {
			token: ADMIN,
			body: {
				group_types: [
					{ group_type_index: 0, group_type: "team" },
					{ group_type_index: 1, group_type: "company" },
				],
			},
		});
		expect(moved.status).toBe(409);
		expect(at(moved.body, "detail")).toBe(
			"for-teams names a group type index that would change; change it first",
		);

		const reader = await issue(["group:read"]);
		const refused = await call("PUT", "/v0/group_types", {
			token: reader,
			body: { group_types: [] },
		});
		expect(refused.body).toMatchObject({ extra: { scope: "group:write" } });
	});
});

describe("cohorts", () => {
	const pro = {
		properties: {
			type: "AND",
			values: [{ type: "person", key: "plan", operator: "exact", value: "pro" }],
		},
	};
	/**
	 * People who answer to a distinct id each, and one, `p-old`, merged into
	 * `p-new` unless `merged` is turned off.
	 */
	const people = () => {
		const changes: [string, number, boolean][] = [];
		const state = { merged: true };
		const byDistinct: Record<string, string> = { ada: "p-ada", grace: "p-grace", old: "p-old" };
		const alive = new Set(["p-ada", "p-grace", "p-old", "p-new"]);
		const survivor = (id: string) => (id === "p-old" && state.merged ? "p-new" : id);
		const port: People = {
			byDistinctId: async (distinctId) => {
				const id = byDistinct[distinctId];
				return id ? { ...PERSON, id: survivor(id) } : null;
			},
			byId: async () => null,
			erase: async () => ({}),
			erasures: async () => null,
			cohortMembership: async (personId, cohortId, member) => {
				const now = survivor(personId);
				if (!alive.has(now)) return null;
				changes.push([now, cohortId, member]);
				return now;
			},
		};
		return { port, changes, state };
	};
	const cohorts = (port?: People) =>
		setup({ options: { flags: new MemoryFlagStore(), ...(port ? { people: port } : {}) } });

	it("makes, reads, changes and deletes a cohort", async () => {
		const { call } = cohorts();
		const made = await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: { name: "Pro", description: "Paying", filters: pro },
		});
		expect(made.status).toBe(201);
		expect(made.body).toEqual({
			id: 1,
			name: "Pro",
			description: "Paying",
			is_static: false,
			filters: pro,
			count: null,
			version: 1,
			created_at: "2026-09-24T12:00:00Z",
			updated_at: "2026-09-24T12:00:00Z",
			created_by: "admin",
			realtime: null,
		});
		expect(v.is(Cohort, made.body)).toBe(true);
		const list = await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: { name: "Beta testers", is_static: true },
		});
		expect(list.body).toMatchObject({ id: 2, is_static: true, filters: null, count: 0 });

		expect((await call("GET", "/v0/cohorts/1", { token: ADMIN })).body).toEqual(made.body);
		const all = await call("GET", "/v0/cohorts", { token: ADMIN });
		expect((at(all.body, "cohorts") as { id: number }[]).map((c) => c.id)).toEqual([1, 2]);

		const renamed = await call("PATCH", "/v0/cohorts/1", {
			token: ADMIN,
			body: { name: "Pro plan" },
		});
		expect(renamed.body).toMatchObject({ name: "Pro plan", filters: pro, version: 2 });
		const flipped = await call("PATCH", "/v0/cohorts/1", {
			token: ADMIN,
			body: { is_static: true },
		});
		expect(flipped.status).toBe(400);
		expect(at(flipped.body, "attr")).toBe("is_static");

		expect((await call("DELETE", "/v0/cohorts/1", { token: ADMIN })).status).toBe(204);
		for (const id of ["1", "7", "abc", "0", "01"]) {
			const gone = await call("GET", `/v0/cohorts/${id}`, { token: ADMIN });
			expect(gone.status, id).toBe(404);
		}
	});

	it("says how far flags can answer a cohort that asks what people did, once a flag names it", async () => {
		const { call } = cohorts();
		const active = {
			name: "Active",
			filters: {
				properties: {
					type: "AND",
					values: [
						{
							type: "behavioral",
							key: "$pageview",
							value: "performed_event",
							time_value: 7,
							time_interval: "day",
						},
					],
				},
			},
		};
		expect((await call("POST", "/v0/cohorts", { token: ADMIN, body: active })).body).toMatchObject({
			realtime: null,
		});
		const flag = {
			key: "for-the-active",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: { properties: [{ type: "cohort", key: "id", value: 1 }] },
						value: true,
					},
				],
			},
		};
		expect((await call("POST", "/v0/flags", { token: ADMIN, body: flag })).status).toBe(201);
		const read = await call("GET", "/v0/cohorts/1", { token: ADMIN });
		// Counted as events arrive from a minute on, and not ready until the events before are counted in.
		expect(at(read.body, "realtime")).toEqual({ ready: false, since: "2026-09-24T12:01:00Z" });
		expect(v.is(Cohort, read.body)).toBe(true);

		// One that asks what flags cannot answer is refused for a flag, saying why.
		const sequence = {
			name: "Converted",
			filters: {
				properties: {
					type: "AND",
					values: [
						{
							type: "behavioral",
							key: "$pageview",
							value: "performed_event_sequence",
							time_value: 7,
							time_interval: "day",
							seq_event: "signup",
							seq_time_value: 1,
							seq_time_interval: "day",
						},
					],
				},
			},
		};
		await call("POST", "/v0/cohorts", { token: ADMIN, body: sequence });
		const refused = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				...flag,
				key: "for-the-converted",
				filters: {
					...flag.filters,
					rules: [
						{
							...flag.filters.rules[0],
							targeting: { properties: [{ type: "cohort", key: "id", value: 2 }] },
						},
					],
				},
			},
		});
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain("a sequence needs the time of every event");
	});

	it("refuses, naming the field, filters it cannot take", async () => {
		const { call } = cohorts();
		const refusal = async (body: unknown) => {
			const { status, body: answer } = await call("POST", "/v0/cohorts", { token: ADMIN, body });
			expect(status, JSON.stringify(answer)).toBe(400);
			return { code: at(answer, "code"), attr: at(answer, "attr") };
		};
		const within = (...values: unknown[]) => ({
			name: "C",
			filters: { properties: { type: "OR", values: [{ type: "AND", values }] } },
		});
		expect(await refusal({ filters: pro })).toEqual({ code: "missing_field", attr: "name" });
		expect(await refusal({ name: "C" })).toEqual({ code: "missing_field", attr: "filters" });
		expect(await refusal({ name: "C", is_static: true, filters: pro })).toEqual({
			code: "invalid_value",
			attr: "filters",
		});
		// A behavioural condition needs its window.
		expect(
			await refusal(within({ type: "behavioral", key: "$pageview", value: "performed_event" })),
		).toMatchObject({ attr: "filters.properties.values[0].values[0].time_value" });
		expect(
			await refusal(
				within({
					type: "behavioral",
					key: "$pageview",
					value: "performed_event",
					explicit_datetime: "last tuesday",
				}),
			),
		).toMatchObject({ attr: "filters.properties.values[0].values[0].explicit_datetime" });
		expect(
			await refusal(within({ type: "person", key: "email", operator: "regex", value: "(?<=@)x" })),
		).toEqual({ code: "invalid_value", attr: "filters.properties.values[0].values[0].value" });
		expect(await refusal(within({ type: "cohort", key: "id", value: 9 }))).toEqual({
			code: "invalid_value",
			attr: "filters.properties.values[0].values[0].value",
		});
	});

	it("refuses a cycle, and deleting what a flag or cohort names", async () => {
		const { call } = cohorts();
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Pro", filters: pro } });
		const naming = (id: number) => ({
			properties: { type: "AND", values: [{ type: "cohort", key: "id", value: id }] },
		});
		await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: { name: "Pro too", filters: naming(1) },
		});
		const cycle = await call("PATCH", "/v0/cohorts/1", {
			token: ADMIN,
			body: { filters: naming(2) },
		});
		expect(cycle.status).toBe(400);
		expect(String(at(cycle.body, "detail"))).toContain("cycle");

		const flag = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				key: "pro-feature",
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [{ type: "cohort", key: "id", value: 2 }] },
							value: true,
						},
					],
				},
			},
		});
		expect(flag.status, JSON.stringify(flag.body)).toBe(201);
		const refused = await call("DELETE", "/v0/cohorts/2", { token: ADMIN });
		expect(refused.status).toBe(409);
		expect(at(refused.body, "detail")).toBe("flag pro-feature names cohort 2; change it first");
		expect((await call("DELETE", "/v0/cohorts/1", { token: ADMIN })).status).toBe(409);
	});

	it("reads with cohort:read, and writes only with cohort:write", async () => {
		const { call, issue } = cohorts();
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Pro", filters: pro } });
		const reader = await issue(["cohort:read"]);
		expect((await call("GET", "/v0/cohorts/1", { token: reader })).status).toBe(200);
		const write = await call("POST", "/v0/cohorts", {
			token: reader,
			body: { name: "X", filters: pro },
		});
		expect(write.body).toMatchObject({ code: "missing_scope", extra: { scope: "cohort:write" } });
		const flagger = await issue(["feature_flag:write"]);
		expect((await call("GET", "/v0/cohorts", { token: flagger })).body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "cohort:read" },
		});
	});

	it("adds people to a static cohort on their own objects, merges followed, and lists them", async () => {
		const { port, changes } = people();
		const { call } = cohorts(port);
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Beta", is_static: true } });
		const added = await call("POST", "/v0/cohorts/1/persons", {
			token: ADMIN,
			body: { person_ids: ["p-ada", "p-old", "p-nobody"], distinct_ids: ["grace", "stranger"] },
		});
		expect(added.status, JSON.stringify(added.body)).toBe(200);
		expect(added.body).toEqual({
			count: 3,
			persons: ["p-ada", "p-new", "p-grace"],
			not_found: ["p-nobody", "stranger"],
		});
		expect(changes).toEqual(
			expect.arrayContaining([
				["p-ada", 1, true],
				["p-new", 1, true],
				["p-grace", 1, true],
			]),
		);
		expect((await call("GET", "/v0/cohorts/1", { token: ADMIN })).body).toMatchObject({ count: 3 });

		const first = await call("GET", "/v0/cohorts/1/persons?limit=2", { token: ADMIN });
		expect(first.body).toEqual({ persons: ["p-ada", "p-grace"], next_cursor: "p-grace" });
		const rest = await call("GET", "/v0/cohorts/1/persons?limit=2&cursor=p-grace", {
			token: ADMIN,
		});
		expect(rest.body).toEqual({ persons: ["p-new"], next_cursor: null });

		const removed = await call("POST", "/v0/cohorts/1/persons/remove", {
			token: ADMIN,
			body: { distinct_ids: ["old"], person_ids: ["p-ada"] },
		});
		expect(removed.body).toEqual({ count: 1, persons: ["p-ada", "p-new"], not_found: [] });
		expect(changes).toContainEqual(["p-new", 1, false]);
	});

	it("takes out, by the id they were added under, a person merged since", async () => {
		const { port, state } = people();
		state.merged = false;
		const { call } = cohorts(port);
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Beta", is_static: true } });
		await call("POST", "/v0/cohorts/1/persons", { token: ADMIN, body: { person_ids: ["p-old"] } });
		state.merged = true;
		const removed = await call("POST", "/v0/cohorts/1/persons/remove", {
			token: ADMIN,
			body: { person_ids: ["p-old"] },
		});
		expect(removed.body).toEqual({ count: 0, persons: ["p-new"], not_found: [] });
		expect((await call("GET", "/v0/cohorts/1/persons", { token: ADMIN })).body).toEqual({
			persons: [],
			next_cursor: null,
		});
	});

	it("adds no one to a dynamic cohort, nor more than a hundred a call, nor without person objects", async () => {
		const { port } = people();
		const { call } = cohorts(port);
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Pro", filters: pro } });
		const dynamic = await call("POST", "/v0/cohorts/1/persons", {
			token: ADMIN,
			body: { person_ids: ["p-ada"] },
		});
		expect(dynamic.status).toBe(400);
		expect(String(at(dynamic.body, "detail"))).toContain("dynamic");
		expect((await call("GET", "/v0/cohorts/1/persons", { token: ADMIN })).status).toBe(400);

		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Beta", is_static: true } });
		const many = Array.from({ length: 60 }, (_, i) => `p-${i}`);
		const tooMany = await call("POST", "/v0/cohorts/2/persons", {
			token: ADMIN,
			body: { person_ids: many, distinct_ids: many },
		});
		expect(tooMany.status).toBe(400);

		const { call: bare } = cohorts({ ...port, cohortMembership: undefined });
		await bare("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Beta", is_static: true } });
		const unbound = await bare("POST", "/v0/cohorts/1/persons", {
			token: ADMIN,
			body: { person_ids: ["p-ada"] },
		});
		expect(unbound.body).toMatchObject({ code: "not_configured" });
	});
});

describe("actions", () => {
	const actions = () => {
		const { plans, run } = engine();
		return { plans, ...setup({ options: { flags: new MemoryFlagStore(), engine: run } }) };
	};
	// PostHog's `test_create_action`.
	const signedUp = {
		name: "user signed up",
		description: "Test description",
		steps: [{ text: "sign up", selector: "div > button", url: "/signup" }],
	};

	it("makes, reads, changes and deletes an action, keeping each step as PostHog does", async () => {
		const { call } = actions();
		const made = await call("POST", "/v0/actions", { token: ADMIN, body: signedUp });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toEqual({
			id: 1,
			name: "user signed up",
			description: "Test description",
			steps: [
				{
					event: null,
					url: "/signup",
					url_matching: "contains",
					tag_name: null,
					text: "sign up",
					text_matching: null,
					href: null,
					href_matching: null,
					selector: "div > button",
					selector_regex: expect.stringMatching(/^\(\^\|;\)button/),
					properties: null,
				},
			],
			tags: [],
			pinned_at: null,
			version: 1,
			created_at: "2026-09-24T12:00:00Z",
			updated_at: "2026-09-24T12:00:00Z",
			created_by: "admin",
		});
		expect(v.is(Action, made.body)).toBe(true);

		// PostHog's `test_update_action`, with each filter's type said.
		const changed = await call("PATCH", "/v0/actions/1", {
			token: ADMIN,
			body: {
				name: "user signed up 2",
				steps: [
					{
						event: "$autocapture",
						text: "sign up NOW",
						selector: "div > button",
						properties: [{ type: "event", key: "$browser", value: "Chrome" }],
						url: null,
					},
					{ event: "$pageview", href: "/a-new-link" },
				],
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			name: "user signed up 2",
			description: "Test description",
			version: 2,
			steps: [
				{
					event: "$autocapture",
					text: "sign up NOW",
					url: null,
					url_matching: "contains",
					properties: [{ type: "event", key: "$browser", value: "Chrome" }],
				},
				{ event: "$pageview", href: "/a-new-link", selector: null, selector_regex: null },
			],
		});
		// `test_update_action_remove_all_steps`; and an event's spaces are its own.
		expect(
			(await call("PATCH", "/v0/actions/1", { token: ADMIN, body: { steps: [] } })).body,
		).toMatchObject({ steps: [], version: 3 });
		const spaced = await call("POST", "/v0/actions", {
			token: ADMIN,
			body: { name: "test event", steps: [{ event: "test_event " }] },
		});
		expect(at(spaced.body, "steps.0.event")).toBe("test_event ");

		const listed = await call("GET", "/v0/actions", { token: ADMIN });
		expect((at(listed.body, "actions") as Array<{ id: number }>).map((a) => a.id)).toEqual([1, 2]);
		expect((await call("DELETE", "/v0/actions/1", { token: ADMIN })).status).toBe(204);
		for (const [method, path] of [
			["GET", "/v0/actions/1"],
			["DELETE", "/v0/actions/1"],
			["PATCH", "/v0/actions/1"],
			["GET", "/v0/actions/nope"],
		] as const) {
			const gone = await call(method, path, {
				token: ADMIN,
				...(method === "PATCH" ? { body: { name: "x" } } : {}),
			});
			expect(gone.status, `${method} ${path}`).toBe(404);
		}
		// Deleted, its name is free.
		expect(
			(await call("POST", "/v0/actions", { token: ADMIN, body: { name: "user signed up 2" } }))
				.status,
		).toBe(201);
	});

	it("refuses a blank name, one another action has, and steps a question could not read", async () => {
		const { call } = actions();
		await call("POST", "/v0/actions", { token: ADMIN, body: signedUp });
		const refusals: Array<[unknown, number, Record<string, unknown>]> = [
			[{ name: "" }, 400, { attr: "name" }],
			// `test_cant_create_action_with_whitespace_only_name`.
			[{ name: "   " }, 400, { code: "invalid_value", attr: "name" }],
			// `test_cant_create_action_with_the_same_name`: a clash with what is there.
			[{ name: "user signed up" }, 409, { detail: "action 1 has the name user signed up already" }],
			// Verbose mode cannot be matched a text at a time; nor can what RE2 cannot run.
			[
				{
					name: "x",
					steps: [{ event: "$autocapture", text: "(?x) Go # now", text_matching: "regex" }],
				},
				400,
				{ attr: "steps[0].text" },
			],
			[
				{ name: "x", steps: [{ event: "$autocapture", text: "(?<=a)b", text_matching: "regex" }] },
				400,
				{ attr: "steps[0].text" },
			],
			[
				{ name: "x", steps: [{ url: "(?=lookahead)", url_matching: "regex" }] },
				400,
				{ attr: "steps[0].url" },
			],
			[
				{ name: "x", steps: [{ properties: [{ type: "event", key: "n", operator: "gt" }] }] },
				400,
				{ code: "missing_field", attr: "steps[0].properties[0].value" },
			],
			[
				{ name: "x", steps: [{ properties: [{ type: "session", key: "$channel_type" }] }] },
				400,
				{ attr: "steps[0].properties[0].type" },
			],
			[{ name: "x", steps: [{ event: "a", nope: 1 }] }, 400, { code: "unknown_field" }],
		];
		for (const [body, status, problem] of refusals) {
			const refused = await call("POST", "/v0/actions", { token: ADMIN, body });
			expect(refused.status, JSON.stringify(body)).toBe(status);
			expect(refused.body, JSON.stringify(body)).toMatchObject(problem);
		}
		const renamed = await call("PATCH", "/v0/actions/1", {
			token: ADMIN,
			body: { name: "user signed up" },
		});
		expect(renamed.status, "its own name is not another's").toBe(200);
	});

	it("keeps tags and a pin as PostHog does, and lists by name, tag and order", async () => {
		let now = NOW;
		const { call } = setup({ options: { flags: new MemoryFlagStore(), now: () => now } });
		const write = (method: string, path: string, body: unknown) =>
			call(method, path, { token: ADMIN, body });
		// `test_create_action_with_tags`, and `tagify`: trimmed, lower case, each once, none blank.
		const made = await write("POST", "/v0/actions", {
			name: "Default",
			tags: ["random", " Hello ", "hello", "  "],
		});
		expect(made.body).toMatchObject({ tags: ["hello", "random"], pinned_at: null });
		// `test_update_action_tags`, `test_undefined_tags_allows_other_props_to_update`,
		// `test_empty_tags_clears_all_tags`.
		expect(
			(
				await write("PATCH", "/v0/actions/1", {
					name: "action new name",
					tags: ["random", "hello"],
				})
			).body,
		).toMatchObject({ name: "action new name", tags: ["hello", "random"] });
		expect(
			(await write("PATCH", "/v0/actions/1", { description: "Internal system metrics." })).body,
		).toMatchObject({ description: "Internal system metrics.", tags: ["hello", "random"] });
		expect((await write("PATCH", "/v0/actions/1", { tags: [] })).body).toMatchObject({ tags: [] });

		// `test_update_action`'s pin: any value pins it as of now, and a pin made before stays.
		const pinned = await write("PATCH", "/v0/actions/1", { pinned_at: "2021-12-11T00:00:00Z" });
		expect(pinned.body).toMatchObject({ pinned_at: "2026-09-24T12:00:00Z" });
		now += 3_600_000;
		expect(
			(await write("PATCH", "/v0/actions/1", { pinned_at: "2030-01-01T00:00:00Z" })).body,
		).toMatchObject({ pinned_at: "2026-09-24T12:00:00Z" });
		expect((await write("PATCH", "/v0/actions/1", { pinned_at: null })).body).toMatchObject({
			pinned_at: null,
		});

		// `test_listing_actions_supports_limit_offset_and_search`, `…_filters_by_tags`,
		// `…_ordering_is_whitelisted`.
		for (const [name, tags] of [
			["alpha", ["billing"]],
			["gamma", ["beta", "billing"]],
			["beta", []],
		] as const) {
			now += 60_000;
			await write("POST", "/v0/actions", { name, tags });
		}
		await write("PATCH", "/v0/actions/3", { pinned_at: "now" });
		const names = async (query: string) => {
			const listed = await call("GET", `/v0/actions${query}`, { token: ADMIN });
			expect(listed.status, query).toBe(200);
			return (at(listed.body, "actions") as Array<{ name: string }>).map((a) => a.name);
		};
		expect(await names("")).toEqual(["action new name", "alpha", "gamma", "beta"]);
		expect(await names("?search=ALph")).toEqual(["alpha"]);
		expect(await names("?tags=billing&tags=beta")).toEqual(["alpha", "gamma"]);
		expect(await names("?ordering=name")).toEqual(["action new name", "alpha", "beta", "gamma"]);
		expect(await names("?ordering=-created_at")).toEqual([
			"beta",
			"gamma",
			"alpha",
			"action new name",
		]);
		expect((await names("?ordering=-pinned_at"))[0]).toBe("gamma");
		const refused = await call("GET", "/v0/actions?ordering=created_by__password", {
			token: ADMIN,
		});
		expect(refused.body).toMatchObject({ code: "invalid_value", attr: "ordering" });
	});

	it("is named by a cohort's behaviour, as PostHog's `event_type: \"actions\"`, in questions", async () => {
		const { call, plans } = actions();
		await call("POST", "/v0/actions", {
			token: ADMIN,
			body: { name: "Welcomed", steps: [{ event: "$pageview", url: "/welcome" }] },
		});
		const behaviour = (key: number) => ({
			properties: {
				type: "AND",
				values: [
					{
						type: "behavioral",
						key,
						event_type: "actions",
						value: "performed_event",
						time_value: 30,
						time_interval: "day",
					},
				],
			},
		});
		const missing = await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: { name: "Nobody", filters: behaviour(7) },
		});
		expect(missing.status).toBe(400);
		expect(missing.body).toMatchObject({ attr: "filters.properties.values[0].key" });
		const made = await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: { name: "Welcomed lately", filters: behaviour(1) },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		// Kept as sent: the action is filled in only where the cohort is read.
		expect(at(made.body, "filters.properties.values.0")).not.toHaveProperty("action");

		plans.length = 0;
		const asked = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "trend",
				series: [{ event: "signup" }],
				filters: [{ type: "cohort", key: "id", value: 1 }],
			},
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		expect(plans.map((plan) => plan.sql).join("\n")).toContain("LIKE '%/welcome%'");

		const kept = await call("DELETE", "/v0/actions/1", { token: ADMIN });
		expect(kept.status).toBe(409);
		expect(kept.body).toMatchObject({ detail: "cohort 1 names action 1; change it first" });
	});

	it("reads with action:read, and writes only with action:write", async () => {
		const { call, issue } = actions();
		await call("POST", "/v0/actions", { token: ADMIN, body: signedUp });
		const reader = await issue(["action:read"]);
		expect((await call("GET", "/v0/actions/1", { token: reader })).status).toBe(200);
		expect(
			(await call("POST", "/v0/actions", { token: reader, body: { name: "x" } })).body,
		).toMatchObject({ code: "missing_scope", extra: { scope: "action:write" } });
		const querier = await issue(["query:read"]);
		expect((await call("GET", "/v0/actions", { token: querier })).body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "action:read" },
		});
	});

	it("is named in place of an event by every question that counts events, as PostHog's ActionsNode", async () => {
		const { call, plans } = actions();
		await call("POST", "/v0/actions", {
			token: ADMIN,
			body: {
				name: "Signed up",
				steps: [{ event: "signup" }, { event: "$pageview", url: "/welcome" }],
			},
		});
		const action = { action: 1 };
		const questions: Array<[string, Record<string, unknown>]> = [
			["trend", { kind: "trend", series: [action] }],
			["funnel", { kind: "funnel", steps: [{ event: "$pageview" }, action] }],
			[
				"funnel exclusion",
				{
					kind: "funnel",
					steps: [{ event: "a" }, { event: "b" }],
					exclusions: [action],
				},
			],
			["retention", { kind: "retention", target: action, returning: { event: null } }],
			["stickiness", { kind: "stickiness", series: [action] }],
			["lifecycle", { kind: "lifecycle", series: [action] }],
			["web overview", { kind: "web_overview", conversion_goal: action }],
			["events", { kind: "events", ...action }],
		];
		for (const [what, question] of questions) {
			plans.length = 0;
			const asked = await call("POST", "/v0/query", { token: ADMIN, body: question });
			expect(asked.status, `${what}: ${JSON.stringify(asked.body)}`).toBe(200);
			const sql = plans.map((plan) => plan.sql).join("\n");
			expect(sql, what).toContain("event = 'signup'");
			expect(sql, what).toContain("LIKE '%/welcome%'");
		}

		const named = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "trend", series: [action], interval: "total" },
		});
		expect(named.body).toMatchObject({
			results: { series: [{ label: "Signed up", event: null, action: 1 }] },
		});
		expect(v.is(TrendAnswer, named.body)).toBe(true);
		const refusals: Array<[Record<string, unknown>, Record<string, unknown>]> = [
			[{ action: 2 }, { attr: "series[0].action", detail: "there is no action with the id 2" }],
			[{ event: "x", action: 1 }, { attr: "series[0].action" }],
			[{}, { code: "missing_field", attr: "series[0].event" }],
		];
		for (const [series, problem] of refusals) {
			const refused = await call("POST", "/v0/query", {
				token: ADMIN,
				body: { kind: "trend", series: [series] },
			});
			expect(refused.status, JSON.stringify(series)).toBe(400);
			expect(refused.body, JSON.stringify(series)).toMatchObject(problem);
		}
		// A text matched by a regular expression, a text at a time, as Basin SQL runs it.
		await call("POST", "/v0/actions", {
			token: ADMIN,
			body: {
				name: "Clicked a plan",
				steps: [{ event: "$autocapture", text: "^(Pro|Team) plan$", text_matching: "regex" }],
			},
		});
		plans.length = 0;
		const texts = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "trend", series: [{ action: 2 }] },
		});
		expect(texts.status, JSON.stringify(texts.body)).toBe(200);
		expect(plans.map((plan) => plan.sql).join("\n")).toContain("(?m:^)(Pro|Team) plan(?m:$)");
		// An exclusion cannot be an action a step it spans is, as PostHog's `is_superset` has it.
		const excluded = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "funnel", steps: [action, { event: "b" }], exclusions: [action] },
		});
		expect(excluded.status).toBe(400);
		expect(excluded.body).toMatchObject({ attr: "exclusions[0]" });
	});
});

describe("group analytics in questions", () => {
	/** A project whose events have named companies, then teams: indexes 0 and 1. */
	const grouped = async () => {
		const { plans, run } = engine();
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["company", "team"], NOW);
		let fetched = 0;
		const list = flags.listGroupTypes.bind(flags);
		flags.listGroupTypes = async () => {
			fetched++;
			return list();
		};
		const api = setup({ options: { flags, engine: run } });
		const ask = async (body: Record<string, unknown>) => {
			plans.length = 0;
			const asked = await api.call("POST", "/v0/query", { token: ADMIN, body });
			return { ...asked, sql: plans.map((plan) => plan.sql).join("\n") };
		};
		return { ...api, ask, fetched: () => fetched };
	};
	const company = { type: "group", group_type_index: 0 } as const;
	const team = { type: "group", group_type_index: 1 } as const;

	it("reads a group type by the index PostHog's fields name it by, in every question", async () => {
		const { ask, call } = await grouped();
		const industry = { ...team, key: "industry", value: "tech" };
		const questions: Array<[string, Record<string, unknown>, string]> = [
			["a filter", { kind: "trend", series: [{ event: null }], filters: [industry] }, "team"],
			[
				"a breakdown",
				{
					kind: "trend",
					series: [{ event: null }],
					breakdowns: [{ ...company, property: "industry" }],
				},
				"company",
			],
			[
				"a group math",
				{
					kind: "trend",
					series: [{ event: null, math: "unique_group", math_group_type_index: 1 }],
				},
				"team",
			],
			[
				"a math counting groups in place of people",
				{
					kind: "trend",
					series: [{ event: null, math: "avg_count_per_actor", math_group_type_index: 0 }],
				},
				"company",
			],
			[
				"a funnel",
				{
					kind: "funnel",
					steps: [{ event: "a" }, { event: "b" }],
					aggregation_group_type_index: 0,
				},
				"company",
			],
			[
				"retention",
				{
					kind: "retention",
					target: { event: "a" },
					returning: { event: null },
					aggregation_group_type_index: 1,
				},
				"team",
			],
			[
				"stickiness",
				{
					kind: "stickiness",
					series: [{ event: null, math: "unique_group", math_group_type_index: 0 }],
				},
				"company",
			],
			[
				"lifecycle",
				{ kind: "lifecycle", series: [{ event: null }], aggregation_group_type_index: 1 },
				"team",
			],
			["web analytics", { kind: "web_overview", filters: [industry] }, "team"],
			["an events list", { kind: "events", filters: [industry] }, "team"],
		];
		for (const [what, question, type] of questions) {
			const asked = await ask(question);
			expect(asked.status, `${what}: ${JSON.stringify(asked.body)}`).toBe(200);
			expect(asked.sql, what).toContain(`'${type}'`);
		}
		// An action's step filters by one too, its index read when a question names it.
		const made = await call("POST", "/v0/actions", {
			token: ADMIN,
			body: { name: "Tech signups", steps: [{ event: "signup", properties: [industry] }] },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const named = await ask({ kind: "trend", series: [{ action: at(made.body, "id") }] });
		expect(named.status, JSON.stringify(named.body)).toBe(200);
		expect(named.sql).toContain("'team'");
		// A persons list reads people, who are in no group.
		const people = await ask({ kind: "persons", filters: [industry] });
		expect(people.status).toBe(400);
		expect(people.body).toMatchObject({ attr: "filters" });
	});

	it("fetches the project's group types only for a question that names one", async () => {
		const { ask, fetched } = await grouped();
		expect((await ask({ kind: "trend", series: [{ event: null }] })).status).toBe(200);
		expect(fetched()).toBe(0);
		await ask({
			kind: "trend",
			series: [{ event: null }],
			filters: [{ ...company, key: "x", operator: "is_set" }],
		});
		expect(fetched()).toBe(1);
	});

	it("refuses an index no group type has, a group math without its type, and a type no math counts", async () => {
		const { ask, call } = await grouped();
		const trend = (series: Record<string, unknown>, more: Record<string, unknown> = {}) =>
			ask({ kind: "trend", series: [{ event: null, ...series }], ...more });
		const refusals: Array<[string, Promise<{ status: number; body: unknown }>, unknown]> = [
			[
				"a filter's",
				trend({}, { filters: [{ type: "group", group_type_index: 2, key: "x" }] }),
				{
					code: "invalid_value",
					attr: "filters[0].group_type_index",
					detail: expect.stringContaining("no group type with the index 2"),
				},
			],
			[
				"a breakdown's",
				trend({}, { breakdowns: [{ type: "group", group_type_index: 4, property: "x" }] }),
				{ attr: "breakdowns[0].group_type_index" },
			],
			[
				"a math's",
				trend({ math: "unique_group", math_group_type_index: 3 }),
				{ attr: "series[0].math_group_type_index" },
			],
			[
				"a group math without its type",
				trend({ math: "first_time_for_group" }),
				{ code: "missing_field", attr: "series[0].math_group_type_index" },
			],
			[
				"a type for a math of events",
				trend({ math: "total", math_group_type_index: 0 }),
				{ code: "invalid_value", attr: "series[0].math_group_type_index" },
			],
			[
				"a type for a person's first time",
				trend({ math: "first_time_for_user", math_group_type_index: 0 }),
				{ attr: "series[0].math_group_type_index" },
			],
			[
				"a group filter with no type",
				trend({}, { filters: [{ type: "group", key: "x" }] }),
				{ attr: "filters[0].group_type_index" },
			],
			[
				"an event filter with a type",
				trend({}, { filters: [{ type: "event", key: "x", group_type_index: 0 }] }),
				{ attr: "filters[0].group_type_index" },
			],
			[
				"stickiness's type without unique_group",
				ask({ kind: "stickiness", series: [{ event: null, math_group_type_index: 0 }] }),
				{ attr: "series[0].math_group_type_index" },
			],
			[
				"stickiness's unique_group without a type",
				ask({ kind: "stickiness", series: [{ event: null, math: "unique_group" }] }),
				{ code: "missing_field", attr: "series[0].math_group_type_index" },
			],
			[
				"a funnel's aggregation",
				ask({
					kind: "funnel",
					steps: [{ event: "a" }, { event: "b" }],
					aggregation_group_type_index: 2,
				}),
				{ attr: "aggregation_group_type_index" },
			],
			[
				"a lifecycle series' math",
				ask({ kind: "lifecycle", series: [{ event: null, math: "unique_group" }] }),
				{ attr: "series[0].math" },
			],
		];
		for (const [what, asked, problem] of refusals) {
			const { status, body } = await asked;
			expect(status, `${what}: ${JSON.stringify(body)}`).toBe(400);
			expect(body, what).toMatchObject(problem as Record<string, unknown>);
		}
		// An action's step names any index when written, and the question naming it is refused.
		const made = await call("POST", "/v0/actions", {
			token: ADMIN,
			body: {
				name: "x",
				steps: [
					{
						event: "a",
						properties: [{ type: "group", group_type_index: 4, key: "x", operator: "is_set" }],
					},
				],
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const named = await trend({ event: undefined, action: at(made.body, "id") });
		expect(named.status).toBe(400);
		expect(named.body).toMatchObject({ attr: "series[0].action" });
		expect(String((named.body as { detail: string }).detail)).toContain("index 4");
	});

	it("reads a group's property in an action a cohort names, as PostHog's cohort query does", async () => {
		const { ask, call } = await grouped();
		const made = await call("POST", "/v0/actions", {
			token: ADMIN,
			body: {
				name: "x",
				steps: [{ event: "a", properties: [{ ...company, key: "x", operator: "is_set" }] }],
			},
		});
		const cohort = await call("POST", "/v0/cohorts", {
			token: ADMIN,
			body: {
				name: "Did x",
				filters: {
					properties: {
						type: "AND",
						values: [
							{
								type: "behavioral",
								key: at(made.body, "id"),
								event_type: "actions",
								value: "performed_event",
								time_value: 30,
								time_interval: "day",
							},
						],
					},
				},
			},
		});
		expect(cohort.status, JSON.stringify(cohort.body)).toBe(201);
		const asked = await ask({
			kind: "trend",
			series: [{ event: null }],
			filters: [{ type: "cohort", key: "id", value: at(cohort.body, "id") }],
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		// The cohort's events joined to their group, as it is now.
		const { sql } = asked;
		expect(sql).toContain("WHERE project_id = 'test'\n          AND group_type = 'company'");
		expect(sql).toContain(`${DIALECTS.r2sql.jsonText("grp0.properties", "'x'")} IS NOT NULL`);
	});
});

describe("flag definitions, for server SDKs to evaluate themselves", () => {
	const PROJECT_TOKEN = "phc_project";
	const env: ApiEnv = { ...ENV, PROJECT_TOKEN };
	const definitions = () => {
		const flags = new MemoryFlagStore();
		const made = setup({ env, options: { flags } });
		const get = async (
			query: string,
			init: { token?: string; headers?: Record<string, string> } = {},
		) => {
			const response = await handleApi(
				new Request(`https://example.com/posthog/flags/definitions${query}`, {
					headers: {
						...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
						...init.headers,
					},
				}),
				env,
				made.options,
			);
			if (!response) throw new Error("not an API path");
			const text = await response.text();
			return {
				status: response.status,
				headers: response.headers,
				body: text ? (JSON.parse(text) as unknown) : null,
			};
		};
		return { ...made, get };
	};
	const off = { version: 2, return_type: "boolean", default_value: false, rules: [] };
	const rollout = {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				value: true,
				rollout_percentage: 50,
				on_rollout_miss: "continue",
			},
		],
	};

	it("gives an SDK that names no version PostHog's feed, with no Rules v2 flag in it", async () => {
		const { call, get } = definitions();
		await call("POST", "/v0/flags", { token: ADMIN, body: { key: "beta", filters: rollout } });
		const legacy = await get(`?token=${PROJECT_TOKEN}&send_cohorts`, { token: ADMIN });
		expect(legacy.status).toBe(200);
		expect(legacy.body).toEqual({
			flags: [],
			group_type_mapping: {},
			cohorts: {},
			minimal_flag_called_events: false,
			property_matching_version: 2,
		});
		expect(legacy.headers.get("etag")).toBe('W/"legacy"');
	});

	it("gives v=2 the project's group types, which group flags name by index", async () => {
		const { call, get, options } = definitions();
		await options.flags?.seeGroupTypes(["company", "team"], NOW);
		const made = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "for-teams", filters: { ...off, aggregation_group_type_index: 1 } },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const feed = await get(`?token=${PROJECT_TOKEN}&v=2`, { token: ADMIN });
		expect(at(feed.body, "group_type_mapping")).toEqual({ "0": "company", "1": "team" });
		expect(at(feed.body, "flags")).toMatchObject([
			{ key: "for-teams", filters: { aggregation_group_type_index: 1 } },
		]);
	});

	it("gives v=2 the dynamic cohorts its flags name, and leaves a static one to /flags", async () => {
		const { call, get } = definitions();
		const pro = {
			properties: { type: "AND", values: [{ type: "person", key: "plan", value: "pro" }] },
		};
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Pro", filters: pro } });
		await call("POST", "/v0/cohorts", { token: ADMIN, body: { name: "Beta", is_static: true } });
		const inCohort = (id: number) => ({
			type: "cohort",
			key: "id",
			value: id,
		});
		const made = await call("POST", "/v0/flags", {
			token: ADMIN,
			body: {
				key: "pro-or-beta",
				filters: {
					...off,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [inCohort(1)] },
							value: true,
						},
						{
							rule_type: "targeted_release",
							targeting: { properties: [inCohort(2)] },
							value: true,
						},
					],
				},
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const feed = await get(`?token=${PROJECT_TOKEN}&v=2`, { token: ADMIN });
		expect(at(feed.body, "cohorts")).toEqual({ "1": pro.properties });
	});

	it("gives v=2 every flag's config, seeds and all, and spares a poll that finds nothing new", async () => {
		const { call, get } = definitions();
		await call("POST", "/v0/flags", { token: ADMIN, body: { key: "beta", filters: rollout } });
		await call("POST", "/v0/flags", {
			token: ADMIN,
			body: { key: "idle", active: false, filters: off },
		});
		const first = await get(`?token=${PROJECT_TOKEN}&v=2`, { token: ADMIN });
		expect(first.status).toBe(200);
		expect(at(first.body, "flags")).toMatchObject([
			{
				key: "beta",
				active: true,
				has_experiment: false,
				filters: { rules: [{ seed: expect.any(String) }] },
			},
			{ key: "idle", active: false },
		]);
		const etag = first.headers.get("etag") as string;
		expect(etag).toMatch(/^W\/"v2-\d+"$/);
		const again = await get(`?token=${PROJECT_TOKEN}&v=2`, {
			token: ADMIN,
			headers: { "if-none-match": etag },
		});
		expect(again.status).toBe(304);
		expect(again.body).toBeNull();
		await call("PATCH", "/v0/flags/idle", { token: ADMIN, body: { active: true } });
		const changed = await get(`?token=${PROJECT_TOKEN}&v=2`, {
			token: ADMIN,
			headers: { "if-none-match": etag },
		});
		expect(changed.status).toBe(200);
		expect(changed.headers.get("etag")).not.toBe(etag);
	});

	it("asks what PostHog's asks: a key that may read flags, and the project's token", async () => {
		const { issue, get } = definitions();
		const reader = await issue(["feature_flag:read"]);
		const querier = await issue(["query:read"]);
		expect((await get(`?token=${PROJECT_TOKEN}`)).status).toBe(401);
		expect(await get(`?token=${PROJECT_TOKEN}`, { token: querier })).toMatchObject({
			status: 403,
			body: { code: "missing_scope" },
		});
		expect((await get(`?token=${PROJECT_TOKEN}`, { token: reader })).status).toBe(200);
		expect(await get("", { token: reader })).toMatchObject({
			status: 400,
			body: { attr: "token" },
		});
		expect(await get("?token=phc_someone_else", { token: reader })).toMatchObject({
			status: 403,
			body: { code: "wrong_project" },
		});
		const posted = await handleApi(
			new Request(`https://example.com/posthog/flags/definitions?token=${PROJECT_TOKEN}`, {
				method: "POST",
				headers: { authorization: `Bearer ${reader}` },
			}),
			env,
			{ flags: new MemoryFlagStore() },
		);
		expect(posted?.status).toBe(405);
	});
});

describe("the local flags feed, for a site's own server (§5.46)", () => {
	const PROJECT_TOKEN = "phc_project";
	const env: ApiEnv = {
		...ENV,
		PROJECT_TOKEN,
		PROJECT_TIMEZONE: "Europe/Berlin",
		WEEK_START: "monday",
	};
	const deploymentKey = crypto.getRandomValues(new Uint8Array(32));
	const feedOf = (options: ApiOptions = {}) => {
		const flags = new MemoryFlagStore();
		const made = setup({
			env,
			options: { flags, carryKey: async () => deploymentKey, ...options },
		});
		const get = async (
			query: string,
			init: { token?: string; headers?: Record<string, string> } = {},
		) => {
			const response = await handleApi(
				new Request(`https://example.com/v0/flags/local${query}`, {
					headers: {
						...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
						...init.headers,
					},
				}),
				env,
				made.options,
			);
			if (!response) throw new Error("not an API path");
			const text = await response.text();
			return {
				status: response.status,
				headers: response.headers,
				body: text ? (JSON.parse(text) as unknown) : null,
			};
		};
		return { ...made, get };
	};
	const rollout = {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				value: true,
				rollout_percentage: 50,
				on_rollout_miss: "continue",
			},
		],
	};

	it("gives the flags /flags evaluates, the project's settings, its carry key and consent rule", async () => {
		const { call, get, issue } = feedOf();
		await call("POST", "/v0/flags", { token: ADMIN, body: { key: "beta", filters: rollout } });
		const reader = await issue(["local_evaluation"]);
		const feed = await get(`?token=${PROJECT_TOKEN}`, { token: reader });
		expect(feed.status, JSON.stringify(feed.body)).toBe(200);
		expect(feed.body).toMatchObject({
			version: 1,
			project: "test",
			timezone: "Europe/Berlin",
			weekStart: "monday",
			hasFeatureFlags: true,
			cookielessExperiments: {},
			// Counting before an answer as PostHog's cookieless mode does, unless the project says.
			consent: {
				required: expect.arrayContaining(["DE", "GB", "CH"]),
				unknown_country: true,
				before_answer: "hash",
			},
		});
		const flags = at(feed.body, "flags") as Array<Record<string, unknown>>;
		expect(flags).toHaveLength(1);
		// Its seeds too, which a local evaluator cannot assign without.
		expect(at(flags[0], "filters.rules.0.seed")).toEqual(expect.any(String));
		// The project's own carry key: opens its visits, and is not the deployment's.
		const key = decodeCarryKey(at(feed.body, "carryKey"));
		expect(key).toEqual(await carryKeyFor(deploymentKey, "test"));
		expect(key).not.toEqual(deploymentKey);
		const sealed = await sealCarry(key as Uint8Array, "test", { hash: "cookieless_x", held: [] });
		expect(await openCarry(await carryKeyFor(deploymentKey, "test"), "test", sealed)).toEqual({
			hash: "cookieless_x",
			held: [],
		});
	});

	it("is asked as /flags/definitions is: a token with feature_flag:read, for its project", async () => {
		const { get, issue } = feedOf();
		expect((await get(`?token=${PROJECT_TOKEN}`)).status).toBe(401);
		const other = await issue(["query:read"]);
		expect((await get(`?token=${PROJECT_TOKEN}`, { token: other })).status).toBe(403);
		const reader = await issue(["feature_flag:read"]);
		expect((await get("", { token: reader })).status).toBe(400);
		expect((await get("?token=phc_other", { token: reader })).status).toBe(403);
	});

	it("is given without a token to a caller in front, as the deployment's Site entrypoint is", async () => {
		const { get } = feedOf({
			caller: {
				id: "site",
				label: "a site's service binding",
				scopes: ["feature_flag:read"],
				projects: ["*"],
			},
		});
		expect((await get(`?token=${PROJECT_TOKEN}`)).status).toBe(200);
	});

	it("spares a poll that finds nothing new, with its ETag", async () => {
		const { call, get } = feedOf();
		const first = await get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		const etag = first.headers.get("etag") as string;
		expect(etag).toMatch(/^W\/"local-[0-9a-f]{24}"$/u);
		const again = await get(`?token=${PROJECT_TOKEN}`, {
			token: ADMIN,
			headers: { "if-none-match": etag },
		});
		expect(again.status).toBe(304);
		await call("POST", "/v0/flags", { token: ADMIN, body: { key: "beta", filters: rollout } });
		const changed = await get(`?token=${PROJECT_TOKEN}`, {
			token: ADMIN,
			headers: { "if-none-match": etag },
		});
		expect(changed.status).toBe(200);
		expect(changed.headers.get("etag")).not.toBe(etag);
	});

	it("carries the project's own salts of the days, never a day's own, to whoever may read it", async () => {
		const salts = new MemoryCookielessStore();
		const site = {
			id: "site",
			label: "a site's service binding",
			scopes: ["feature_flag:read" as const],
			projects: ["*"],
		};
		const bound = await feedOf({ caller: site, cookielessSalts: salts }).get(
			`?token=${PROJECT_TOKEN}`,
		);
		expect(bound.status).toBe(200);
		// Over the internet too, with a token holding `feature_flag:read` for the project.
		const internet = feedOf({ cookielessSalts: salts });
		const reader = await internet.issue(["feature_flag:read"]);
		const overInternet = await internet.get(`?token=${PROJECT_TOKEN}`, { token: reader });
		expect(overInternet.status).toBe(200);
		for (const feed of [bound, overInternet]) {
			const given = readEdgeCookieless(at(feed.body, "cookieless"));
			// No country read strictly unless the project counts by country before an answer.
			expect(given).toMatchObject({ mode: 2, strict: [] });
			const days = Object.keys(given?.salts ?? {});
			expect(days.length).toBeGreaterThan(0);
			for (const day of days) {
				const sent = decodeBase64url(given?.salts[day]?.salt ?? "");
				const daySalt = salts.salts.get(day)?.salt as Uint8Array;
				// The project's, derived from the day's: never the day's, nor another project's.
				expect(sent).not.toEqual(daySalt);
				expect(sent).toEqual(await projectSaltFor(daySalt, "test"));
				expect(sent).not.toEqual(await projectSaltFor(daySalt, "other"));
			}
			// No day's salt of the deployment's anywhere in it, in either base64.
			const text = JSON.stringify(feed.body);
			for (const { salt } of salts.salts.values()) {
				const plain = btoa(String.fromCharCode(...salt)).replace(/=+$/u, "");
				expect(text).not.toContain(plain);
				expect(text).not.toContain(plain.replace(/\+/gu, "-").replace(/\//gu, "_"));
			}
		}
		// Never to a project's public token, which no API request is taken with.
		expect((await internet.get(`?token=${PROJECT_TOKEN}`, { token: PROJECT_TOKEN })).status).toBe(
			401,
		);
		// A day salted before, its salt every project's: nothing of it.
		const before = new MemoryCookielessStore();
		const today = new Date().toISOString().slice(0, 10);
		before.salts.set(today, { salt: new Uint8Array(16).fill(7), scheme: 3 });
		const old = await feedOf({ caller: site, cookielessSalts: before }).get(
			`?token=${PROJECT_TOKEN}`,
		);
		expect(at(old.body, "cookieless.salts")).not.toHaveProperty(today);
		// A project counting by country says so in its rule, and names its strict countries:
		// Germany unless it lists its own.
		const strict = feedOf({ cookielessSalts: salts });
		const settings = (body: Record<string, unknown>) =>
			strict.call("PATCH", "/v0/project/settings", { token: ADMIN, body });
		expect((await settings({ consent_before_answer: "by_country" })).status).toBe(200);
		const counted = await strict.get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		expect(at(counted.body, "consent.before_answer")).toBe("by_country");
		expect(readEdgeCookieless(at(counted.body, "cookieless"))?.strict).toEqual(["DE"]);
		await settings({ consent_strict_countries: ["AT"] });
		const listed = await strict.get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		expect(readEdgeCookieless(at(listed.body, "cookieless"))?.strict).toEqual(["AT"]);
		// Back to the default: the list is kept and read by no one.
		await settings({ consent_before_answer: "hash" });
		const back = await strict.get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		expect(at(back.body, "consent.before_answer")).toBe("hash");
		expect(readEdgeCookieless(at(back.body, "cookieless"))?.strict).toEqual([]);
		// Without the deployment's salts, none.
		const { get } = feedOf({ cookielessSalts: undefined });
		const none = await get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		expect(at(none.body, "cookieless")).toBeUndefined();
	});

	it("carries no key where cookieless mode is off", async () => {
		const { get } = feedOf({ carryKey: undefined });
		const feed = await get(`?token=${PROJECT_TOKEN}`, { token: ADMIN });
		expect(feed.status).toBe(200);
		expect(at(feed.body, "carryKey")).toBeUndefined();
	});
});

describe("a trend", () => {
	const window = { from: "2026-09-21", to: "2026-09-23" };
	// Rows as the trend builder answers them: per series, per period index;
	// a null index is the whole window.
	const rows = [
		{ series: 0, kind: 0, bucket: null, idx: 0, value: 5 },
		{ series: 0, kind: 0, bucket: null, idx: 2, value: 7 },
		{ series: 0, kind: 0, bucket: null, idx: null, value: 12 },
		{ series: 1, kind: 0, bucket: null, idx: 0, value: 6 },
		{ series: 1, kind: 0, bucket: null, idx: 2, value: 7 },
		{ series: 1, kind: 0, bucket: null, idx: null, value: 13 },
	];
	const ask = async (
		body: Record<string, unknown>,
		options: Partial<ApiOptions> = {},
		env = ENV,
	) => {
		const { plans, run } = engine(rows);
		const { call } = setup({
			env,
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, ...options },
		});
		const answer = await call("POST", "/v0/query", { token: ADMIN, body });
		return { ...answer, plans };
	};

	it("reads its window's late arrivals, where the late index found them", async () => {
		const asked: Array<{ from: string; to: string; after: string }> = [];
		const late_index = async (
			asks: ReadonlyArray<{ window: { from: Date; to: Date }; after: number }>,
		) => {
			for (const ask of asks) {
				asked.push({
					from: ask.window.from.toISOString(),
					to: ask.window.to.toISOString(),
					after: new Date(ask.after).toISOString(),
				});
			}
			return asks.map(() => [
				{ from: new Date("2026-09-26T08:00:00Z"), to: new Date("2026-09-26T09:00:00Z") },
			]);
		};
		const { status, body, plans } = await ask(
			{ kind: "trend", window, series: [{ event: "$pageview" }], raw: true },
			{ late_index },
		);
		expect(status).toBe(200);
		expect(asked).toEqual([
			{
				from: "2026-09-21T00:00:00.000Z",
				to: "2026-09-24T00:00:00.000Z",
				after: "2026-09-24T01:00:00.000Z",
			},
		]);
		const late =
			"OR (e.__ingest_ts >= TIMESTAMP '2026-09-26 07:55:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-26 09:05:00.000')";
		expect(plans[0]?.sql).toContain(late);
		expect(at(body, "meta.sql")).toContain(late);
		// Without an index, as before.
		const before = await ask({
			kind: "trend",
			window,
			series: [{ event: "$pageview" }],
			raw: true,
		});
		expect(before.plans[0]?.sql).not.toContain("ingested_at");
	});

	it("answers every day of its window, zeros included, with what it cost", async () => {
		const { status, body, plans } = await ask({
			kind: "trend",
			window,
			series: [{ event: "$pageview" }, { event: null, label: "Everything" }],
		});
		expect(status).toBe(200);
		expect(v.is(TrendAnswer, body)).toBe(true);
		expect(at(body, "results.periods")).toEqual([
			"2026-09-21T00:00:00Z",
			"2026-09-22T00:00:00Z",
			"2026-09-23T00:00:00Z",
		]);
		expect(at(body, "results.series")).toEqual([
			{
				series: 0,
				label: "$pageview",
				event: "$pageview",
				math: "total",
				values: [5, 0, 7],
				total: 12,
			},
			{ series: 1, label: "Everything", event: null, math: "total", values: [6, 0, 7], total: 13 },
		]);
		expect(at(body, "meta")).toMatchObject({
			window: { from: "2026-09-21T00:00:00Z", to: "2026-09-24T00:00:00Z" },
			timezone: "UTC",
			source: "raw",
			cached: false,
			computed_at: "2026-09-24T12:00:00Z",
			scanned_bytes: 1234,
			files_scanned: 3,
		});
		// Nothing here vouched for the rollup, so it did not answer, and says why.
		expect(at(body, "meta.rollup_declined")).toBeTruthy();
		expect(plans.at(-1)?.sql).toContain("e.event = '$pageview'");
	});

	it("filters by a cohort's people: its conditions worked out as it runs, a static one's listed", async () => {
		const flags = new MemoryFlagStore();
		await flags.createCohort(
			{
				name: "Pro buyers",
				filters: {
					properties: {
						type: "AND",
						values: [
							{ type: "person", key: "plan", operator: "exact", value: "pro" },
							{
								type: "behavioral",
								key: "purchase",
								value: "performed_event_multiple",
								operator: "gte",
								operator_value: 2,
								time_value: 30,
								time_interval: "day",
							},
						],
					},
				},
			},
			"admin",
			NOW,
		);
		await flags.createCohort({ name: "Beta", is_static: true }, "admin", NOW);
		await flags.recordMembers(2, ["00000000-0000-4000-8000-000000000001"], true, NOW);
		const cohort = (id: number, operator?: string) => ({
			type: "cohort",
			key: "id",
			value: id,
			...(operator ? { operator } : {}),
		});
		const { status, body, plans } = await ask(
			{
				kind: "trend",
				window,
				series: [{ event: "$pageview", math: "dau", filters: [cohort(2, "not_in")] }],
				filters: [cohort(1)],
			},
			{ flags },
		);
		expect(status, JSON.stringify(body)).toBe(200);
		const sql = plans.at(-1)?.sql ?? "";
		// The behaviour's window, thirty days back from the start of today on the question's clock.
		expect(sql).toContain("e.event = 'purchase'");
		expect(sql).toContain("e.timestamp >= TIMESTAMP '2026-08-25 00:00:00.000'");
		expect(sql).toContain("c.n >= 2");
		expect(sql).toContain("IN (SELECT pn.key");
		expect(sql).toContain("NOT EXISTS (SELECT 1 FROM (SELECT pn.key");
		expect(sql).not.toContain("NOT IN (");
		expect(sql).not.toContain("IS NOT TRUE");
		expect(sql).toContain("'8000000000004001'");

		const refused = async (filters: unknown[], stores: Partial<ApiOptions> = { flags }) => {
			const answer = await ask(
				{ kind: "trend", window, series: [{ event: "a" }], filters },
				stores,
			);
			return { status: answer.status, body: answer.body };
		};
		expect(await refused([cohort(9)])).toMatchObject({
			status: 400,
			body: { attr: "filters[0].value", detail: "there is no cohort with the id 9" },
		});
		expect((await refused([cohort(1)], {})).body).toMatchObject({ code: "not_configured" });
		await flags.createCohort(
			{
				name: "On a version",
				filters: {
					properties: {
						type: "AND",
						values: [{ type: "person", key: "app", operator: "semver_gt", value: "1.2.0" }],
					},
				},
			},
			"admin",
			NOW,
		);
		// A version compared as PostHog's questions compare one: gated, then by its numbers.
		const versioned = await ask(
			{ kind: "trend", window, series: [{ event: "a" }], filters: [cohort(3)] },
			{ flags },
		);
		expect(versioned.status, JSON.stringify(versioned.body)).toBe(200);
		expect(versioned.plans.at(-1)?.sql).toContain(
			`lpad(regexp_replace(${DIALECTS.r2sql.jsonText("pn.properties", "'app'")}`,
		);
	});

	it("cuts periods in the question's time zone, or the project's, and says so", async () => {
		const berlin = await ask({
			kind: "trend",
			window,
			timezone: "Europe/Berlin",
			series: [{ event: "a" }],
		});
		expect(at(berlin.body, "results.periods.0")).toBe("2026-09-21T00:00:00+02:00");
		expect(at(berlin.body, "meta.timezone")).toBe("Europe/Berlin");
		expect(berlin.plans.at(-1)?.sql).toContain("AT TIME ZONE 'Europe/Berlin'");
		const project = await ask(
			{ kind: "trend", window, series: [{ event: "a" }] },
			{},
			{
				...ENV,
				PROJECT_TIMEZONE: "America/New_York",
			},
		);
		expect(at(project.body, "results.periods.0")).toBe("2026-09-21T00:00:00-04:00");
		const wrong = await ask({
			kind: "trend",
			window,
			timezone: "Mars/Olympus",
			series: [{ event: "a" }],
		});
		expect(wrong.body).toMatchObject({ code: "invalid_value", attr: "timezone" });
	});

	it("cuts weeks on the project's first day: Sunday, as PostHog, unless it says Monday", async () => {
		for (const [env, expected] of [
			[ENV, "date_trunc('week', e.timestamp + INTERVAL '1 day')"],
			[{ ...ENV, WEEK_START: "monday" }, "date_trunc('week', e.timestamp)"],
		] as const) {
			const { body, plans } = await ask(
				{
					kind: "trend",
					window: { from: "2026-09-02", to: "2026-09-16" },
					interval: "week",
					series: [{ event: "a" }],
				},
				{},
				env,
			);
			expect(plans.at(-1)?.sql).toContain(expected);
			expect(at(body, "results.periods.0")).toBe(
				env.WEEK_START ? "2026-08-31T00:00:00Z" : "2026-08-30T00:00:00Z",
			);
		}
	});

	it("breaks down by a property, naming each line's value", async () => {
		const broken = [
			{ series: 0, kind: 0, bucket: "Chrome", idx: 0, value: 4 },
			{ series: 0, kind: 0, bucket: "Chrome", idx: null, value: 4 },
			{ series: 0, kind: 1, bucket: null, idx: null, value: 1 },
			{ series: 0, kind: 2, bucket: null, idx: null, value: 2 },
		];
		const { plans, run } = engine(broken);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const { body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "trend",
				window,
				series: [{ event: "a", math: "dau" }],
				breakdowns: [{ type: "event", property: "$browser" }],
				breakdown_limit: 1,
				filters: [{ type: "event", key: "$current_url", operator: "icontains", value: "/pricing" }],
			},
		});
		expect(
			(at(body, "results.series") as Array<Record<string, unknown>>).map((s) => [
				s.breakdown,
				s.other,
				s.total,
			]),
		).toEqual([
			[["Chrome"], undefined, 4],
			[[null], undefined, 1],
			[null, true, 2],
		]);
		expect(plans.at(-1)?.sql).toContain("strpos(lower(e.url), lower('/pricing')) > 0");
	});

	it("is cached, and asked again on `refresh`", async () => {
		const { run } = engine(rows);
		const cache = new MemoryQueryCache();
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, cache },
		});
		const body = { kind: "trend", window, series: [{ event: "$pageview" }] };
		expect(at((await call("POST", "/v0/query", { token: ADMIN, body })).body, "meta.cached")).toBe(
			false,
		);
		expect(at((await call("POST", "/v0/query", { token: ADMIN, body })).body, "meta.cached")).toBe(
			true,
		);
		const fresh = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, refresh: true },
		});
		expect(at(fresh.body, "meta.cached")).toBe(false);
	});

	it("is not answered from before an erasure: its key carries the project's erasure epoch", async () => {
		const { run } = engine(rows);
		const cache = new MemoryQueryCache();
		let epoch: string | null = "1";
		const { call } = setup({
			options: {
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine: run,
				cache,
				erasureEpoch: async () => epoch,
			},
		});
		// A settled window, which keeps for an hour: nothing but the epoch asks it again in time.
		const body = { kind: "trend", window, series: [{ event: "$pageview" }] };
		const cached = async (more: Record<string, unknown> = {}) =>
			at(
				(await call("POST", "/v0/query", { token: ADMIN, body: { ...body, ...more } })).body,
				"meta.cached",
			);
		expect(await cached()).toBe(false);
		expect(await cached()).toBe(true);
		// A person it counted is erased: the epoch moves once they are hidden, and the same
		// question is the engine's to answer again.
		epoch = "2";
		expect(await cached()).toBe(false);
		expect(await cached()).toBe(true);
		// A refresh keeps its answer under the epoch it read before asking.
		expect(await cached({ refresh: true })).toBe(false);
		expect(await cached()).toBe(true);
		// The epoch unreadable, nothing is read or kept: asked each time.
		epoch = null;
		expect(await cached()).toBe(false);
		expect(await cached()).toBe(false);
		// And what was kept under the epoch before is still not what the next one reads.
		epoch = "3";
		expect(await cached()).toBe(false);
	});

	it("says what is not built yet, and where, rather than answering a different question", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ kind: "funnel", steps: [{ event: "a" }, { event: "a" }], order: "unordered" }, "steps"],
		];
		for (const [body, attr] of cases) {
			const { status, body: error } = await ask(body);
			expect(status, JSON.stringify(body)).toBe(501);
			expect(error).toMatchObject({ code: "not_implemented", attr });
		}
		// An expression in SQL needs SQL's parser, which this deployment has not been given.
		const sql = await ask({
			kind: "trend",
			series: [{ event: "a" }],
			filters: [{ type: "sql", key: "1 = 1" }],
		});
		expect(sql.body).toMatchObject({ code: "not_configured" });
	});

	it("answers the first-time maths from every event when nothing vouches for the first-seen table", async () => {
		const trend = await ask({
			kind: "trend",
			window,
			series: [
				{ event: "signup", math: "first_time_for_user" },
				{
					event: "signup",
					math: "first_matching_event_for_user",
					filters: [{ type: "event", key: "plan", value: "pro" }],
				},
			],
		});
		expect(trend.status).toBe(200);
		expect(at(trend.body, "meta.source")).toBe("raw");
		expect(trend.plans[0]?.sql).toContain("min(e.timestamp) AS first_ts");
		expect(at(trend.body, "results.series.1.math")).toBe("first_matching_event_for_user");
		for (const retention_type of ["retention_first_time", "retention_first_ever_occurrence"]) {
			const retention = await ask({
				kind: "retention",
				target: { event: "signup" },
				returning: { event: null },
				retention_type,
			});
			expect(retention.status, retention_type).toBe(200);
			expect(v.is(RetentionAnswer, retention.body)).toBe(true);
			expect(retention.plans[0]?.sql).toContain("min(e.timestamp) AS first_ts");
		}
	});

	it("reads `all` as from the first event, and without one as the default start", async () => {
		const asked = async (first: string | null, body: Record<string, unknown>) => {
			const plans: QueryPlan[] = [];
			const run: QueryEngine = {
				run: async (plan) => {
					plans.push(plan);
					return { rows: plan.sql.startsWith("SELECT min(timestamp) AS first") ? [{ first }] : [] };
				},
			};
			// A new engine each time: the first event is kept per engine.
			const { call } = setup({
				options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
			});
			return { ...(await call("POST", "/v0/query", { token: ADMIN, body })), plans };
		};
		const trend = { kind: "trend", window: { from: "all" }, series: [{ event: "a" }] };
		const found = await asked("2026-09-20 10:30:00", trend);
		expect(found.status).toBe(200);
		// A trend's: of its own events, after 1980, as PostHog's trends take it.
		expect(found.plans[0]?.sql).toBe(
			"SELECT min(timestamp) AS first FROM plovent.events WHERE project_id = 'test' AND timestamp > TIMESTAMP '1980-01-01 00:00:00.000' AND event IN ('a')",
		);
		// From the start of its day: nothing happened before it, and a day is
		// where the rollup can answer from.
		expect(at(found.body, "meta.window.from")).toBe("2026-09-20T00:00:00Z");
		expect(at(found.body, "results.periods.0")).toBe("2026-09-20T00:00:00Z");
		const none = await asked(null, trend);
		expect(at(none.body, "meta.window.from")).toBe("2026-09-17T00:00:00Z");
		const retention = await asked("2026-09-20 10:30:00", {
			kind: "retention",
			window: { from: "all" },
			interval: "week",
			target: { event: "a" },
			returning: { event: "a" },
		});
		expect(retention.status).toBe(200);
		expect(at(retention.body, "results.cohorts.0.period")).toBe("2026-09-20T00:00:00Z");
		// Retention's: of any event, after 2015, as PostHog's unfiltered one.
		expect(retention.plans[0]?.sql).toBe(
			"SELECT min(timestamp) AS first FROM plovent.events WHERE project_id = 'test' AND timestamp > TIMESTAMP '2015-01-01 00:00:00.000'",
		);
		const end = await asked(null, { ...trend, window: { from: "-7d", to: "all" } });
		expect(end.status).toBe(400);
		expect(end.body).toMatchObject({ code: "invalid_value", attr: "window.to" });
	});

	it("refuses what a math cannot take, and a filter it cannot read", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ kind: "trend", series: [{ event: "a", math: "sum" }] }, "series[0].math_property"],
			[
				{ kind: "trend", series: [{ event: "a", math: "dau", math_property: "x" }] },
				"series[0].math_property",
			],
			[
				{
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ type: "event", key: "k", operator: "gt", value: "ten" }],
				},
				"filters[0].value",
			],
			[
				{
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ type: "event", key: "k", operator: "between", value: [5, 1] }],
				},
				"filters[0].value",
			],
			[
				{
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ type: "event", key: "k", operator: "regex", value: "(?=x)" }],
				},
				"filters[0].value",
			],
			[
				{
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ any: [{ type: "event", key: "k", operator: "exact" }] }],
				},
				"filters[0].any[0].value",
			],
			[
				{
					kind: "funnel",
					steps: [{ event: "a" }, { event: "b" }],
					breakdown_attribution: "step",
					breakdown_attribution_step: 3,
				},
				"breakdown_attribution_step",
			],
		];
		for (const [body, attr] of cases) {
			const { status, body: error } = await ask(body);
			expect(status, JSON.stringify(body)).toBe(400);
			expect(error, JSON.stringify(body)).toMatchObject({ attr });
		}
	});

	it("passes on what R2 SQL refused, with the SQL, and what failed", async () => {
		const failing = (error: unknown): QueryEngine => ({
			run: async () => {
				throw error;
			},
		});
		const plan: QueryPlan = { sql: "SELECT 1", reads: [], tables: [], source: "raw" };
		const body = { kind: "trend", window, series: [{ event: "a" }] };
		const refused = await ask(body, {
			engine: failing(new QueryError("R2 SQL answered 400: over budget", plan, 400)),
		});
		expect(refused.status).toBe(422);
		expect(refused.body).toMatchObject({ code: "engine_refused" });
		expect(String(at(refused.body, "extra.sql"))).toContain("date_trunc");
		const failed = await ask(body, { engine: failing(new Error("R2 SQL is down")) });
		expect(failed.status).toBe(502);
		expect(failed.body).toMatchObject({ type: "server_error", code: "engine_failed" });
	});

	it("refuses a body that is not JSON, or too large", async () => {
		const { call } = setup();
		expect((await call("POST", "/v0/query", { token: ADMIN, body: "{nope" })).body).toMatchObject({
			code: "invalid_json",
		});
		const huge = { kind: "trend", series: [{ event: "x".repeat(70_000) }] };
		expect((await call("POST", "/v0/query", { token: ADMIN, body: huge })).status).toBe(413);
	});

	it("says where R2 SQL is missing", async () => {
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: undefined },
		});
		const { body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "trend", series: [{ event: "a" }] },
		});
		expect(body).toMatchObject({ code: "not_configured" });
	});
});

describe("a funnel and retention", () => {
	it("answers a funnel's steps, with rates and times", async () => {
		const { plans, run } = engine([
			{ kind: 0, bucket: null, step_1: 10, step_2: 4, avg_1: 30, median_1: 20 },
		]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const { status, body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "funnel",
				steps: [{ event: "$pageview", label: "Viewed" }, { event: "signup" }],
				conversion_window: { value: 1, unit: "hour" },
			},
		});
		expect(status).toBe(200);
		expect(v.is(FunnelAnswer, body)).toBe(true);
		expect(at(body, "results.steps")).toEqual([
			{
				step: 1,
				event: "$pageview",
				label: "Viewed",
				persons: 10,
				conversion_rate: 1,
				step_conversion_rate: 1,
				average_seconds: null,
				median_seconds: null,
			},
			{
				step: 2,
				event: "signup",
				label: "signup",
				persons: 4,
				conversion_rate: 0.4,
				step_conversion_rate: 0.4,
				average_seconds: 30,
				median_seconds: 20,
			},
		]);
		expect(plans.at(-1)?.sql).toContain("INTERVAL '3600 seconds'");
	});

	it("answers an unordered funnel's steps as PostHog names them, and orders the plan", async () => {
		const { plans, run } = engine([
			{ kind: 0, bucket: null, step_1: 10, step_2: 4, avg_1: 30, median_1: 20 },
		]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const funnel = (more: Record<string, unknown>) =>
			call("POST", "/v0/query", {
				token: ADMIN,
				body: { kind: "funnel", steps: [{ event: "$pageview" }, { event: "signup" }], ...more },
			});
		const unordered = await funnel({
			order: "unordered",
			exclusions: [{ event: "refund" }],
		});
		expect(unordered.status, JSON.stringify(unordered.body)).toBe(200);
		expect(v.is(FunnelAnswer, unordered.body)).toBe(true);
		expect(
			(at(unordered.body, "results.steps") as Array<{ event: unknown; label: string }>).map(
				(step) => [step.event, step.label],
			),
		).toEqual([
			[null, "Completed 1 step"],
			[null, "Completed 2 steps"],
		]);
		// Each event again, a window later, and the exclusion among the events read.
		expect(plans.at(-1)?.sql).toContain("UNION ALL");
		expect(plans.at(-1)?.sql).toContain("'refund'");
		const strict = await funnel({ order: "strict" });
		expect(strict.status).toBe(200);
		expect(plans.at(-1)?.sql).toContain("uniform");
	});

	it("answers a funnel's time to convert as bins, and its trends by period", async () => {
		const { plans, run } = engine([
			{ people: 3, lo: 2220, width: 40290, bins: 2, mean: 29540, middle: 3600, bin: 0, persons: 2 },
			{ people: 3, lo: 2220, width: 40290, bins: 2, mean: 29540, middle: 3600, bin: 2, persons: 1 },
		]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const steps = [{ event: "$pageview" }, { event: "signup" }, { event: "purchase" }];
		const times = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "funnel", steps, view: "time_to_convert", to_step: 2 },
		});
		expect(times.status, JSON.stringify(times.body)).toBe(200);
		expect(v.is(FunnelAnswer, times.body)).toBe(true);
		expect(at(times.body, "results")).toEqual({
			bins: [
				{ seconds: 2220, persons: 2 },
				{ seconds: 42510, persons: 0 },
				{ seconds: 82800, persons: 1 },
			],
			average_seconds: 29540,
			median_seconds: 3600,
		});
		expect(plans.at(-1)?.sql).toContain("cbrt");

		const trends = setup({
			options: {
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine: engine([
					{ kind: 0, bucket: null, pi: 0, entered: 4, converted: 1 },
					{ kind: 0, bucket: null, pi: 2, entered: 3, converted: 3 },
				]).run,
			},
		});
		const by = await trends.call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "funnel",
				steps,
				view: "trends",
				window: { from: "2026-09-22", to: "2026-09-24" },
			},
		});
		expect(by.status, JSON.stringify(by.body)).toBe(200);
		expect(v.is(FunnelAnswer, by.body)).toBe(true);
		expect(at(by.body, "results")).toEqual({
			periods: ["2026-09-22T00:00:00Z", "2026-09-23T00:00:00Z", "2026-09-24T00:00:00Z"],
			series: [{ entered: [4, 0, 3], converted: [1, 0, 3], conversion_rate: [25, 0, 100] }],
		});
		// The last periods, whose window has not passed, can be left out: at
		// noon on the 24th, a day's window has passed only for the 22nd's.
		const kept = await trends.call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "funnel",
				steps,
				view: "trends",
				window: { from: "2026-09-22", to: "2026-09-24" },
				conversion_window: { value: 1, unit: "day" },
				hide_incomplete_periods: true,
			},
		});
		expect(at(kept.body, "results.periods")).toEqual(["2026-09-22T00:00:00Z"]);
		expect(at(kept.body, "results.series")).toEqual([
			{ entered: [4], converted: [1], conversion_rate: [25] },
		]);
	});

	it("refuses a view's fields where they do not apply", async () => {
		const { run } = engine([]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const steps = [{ event: "a" }, { event: "b" }];
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ from_step: 1 }, "from_step"],
			[{ view: "trends", bin_count: 3 }, "bin_count"],
			[{ view: "time_to_convert", interval: "hour" }, "interval"],
			[{ hide_incomplete_periods: true }, "hide_incomplete_periods"],
			[{ view: "trends", from_step: 2 }, "from_step"],
			[{ view: "trends", to_step: 3 }, "to_step"],
			[
				{ view: "time_to_convert", breakdowns: [{ type: "event", property: "$browser" }] },
				"breakdowns",
			],
		];
		for (const [more, attr] of cases) {
			const { status, body } = await call("POST", "/v0/query", {
				token: ADMIN,
				body: { kind: "funnel", steps, ...more },
			});
			expect(status, JSON.stringify(more)).toBe(400);
			expect(body, JSON.stringify(more)).toMatchObject({ attr });
		}
	});

	it("refuses exclusions and attributions PostHog refuses, naming them", async () => {
		const { run } = engine([]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const three = [{ event: "a" }, { event: "b" }, { event: "c" }];
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ steps: three, exclusions: [{ event: "x", from_step: 2, to_step: 2 }] }, "exclusions[0]"],
			[{ steps: three, exclusions: [{ event: "x", from_step: 3 }] }, "exclusions[0]"],
			[{ steps: three, exclusions: [{ event: "x", to_step: 4 }] }, "exclusions[0]"],
			[
				{ steps: three, order: "unordered", exclusions: [{ event: "x", to_step: 2 }] },
				"exclusions[0]",
			],
			// Every event of step b would be the exclusion's.
			[
				{
					steps: three,
					exclusions: [{ event: "b", filters: [{ type: "event", key: "k", value: "v" }] }],
				},
				"exclusions[0]",
			],
			[
				{
					steps: three,
					order: "unordered",
					breakdowns: [{ type: "event", property: "$browser" }],
					breakdown_attribution: "step",
					breakdown_attribution_step: 2,
				},
				"breakdown_attribution_step",
			],
		];
		for (const [more, attr] of cases) {
			const { status, body } = await call("POST", "/v0/query", {
				token: ADMIN,
				body: { kind: "funnel", ...more },
			});
			expect(status, JSON.stringify(more)).toBe(400);
			expect(body, JSON.stringify(more)).toMatchObject({ attr });
		}
		// One filtered step within another of the same event is refused unordered.
		const { status, body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "funnel",
				order: "unordered",
				steps: [{ event: "a" }, { event: "a", filters: [{ type: "event", key: "k", value: "v" }] }],
			},
		});
		expect(status).toBe(501);
		expect(body).toMatchObject({ code: "not_implemented", attr: "steps" });
	});

	it("answers the web overview's figures, and the stats table's rows", async () => {
		const { plans, run } = engine([
			{
				visitors: 2,
				previous_visitors: 1,
				views: 2,
				previous_views: 2,
				sessions: 2,
				previous_sessions: 1,
				duration: 0,
				previous_duration: 86_400,
				bounce_rate: 1,
				previous_bounce_rate: 0,
			},
		]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const overview = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "web_overview",
				window: { from: "2026-09-08", to: "2026-09-15" },
				compare: true,
				filters: [{ type: "session", key: "$channel_type", value: "Organic Search" }],
			},
		});
		expect(overview.status, JSON.stringify(overview.body)).toBe(200);
		expect(v.is(WebOverviewAnswer, overview.body)).toBe(true);
		expect(
			(
				at(overview.body, "results") as Array<{
					key: string;
					value: unknown;
					change_from_previous_pct: unknown;
				}>
			).map((item) => [item.key, item.value, item.change_from_previous_pct]),
		).toEqual([
			["visitors", 2, 100],
			["views", 2, 0],
			["sessions", 2, 100],
			["session duration", 0, -100],
			["bounce rate", 100, null],
		]);
		expect(plans.at(-1)?.sql).toContain("channel_type");

		const table = setup({
			options: {
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine: engine([
					{
						b1: "/",
						visitors: 2,
						previous_visitors: null,
						views: 2,
						previous_views: null,
						fill: 2 / 3,
						rn: 1,
					},
					{
						b1: "/login",
						visitors: 1,
						previous_visitors: null,
						views: 1,
						previous_views: null,
						fill: 1 / 3,
						rn: 2,
					},
				]).run,
			},
		});
		const stats = await table.call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "web_stats", breakdown: "page", limit: 1 },
		});
		expect(stats.status, JSON.stringify(stats.body)).toBe(200);
		expect(v.is(WebStatsAnswer, stats.body)).toBe(true);
		expect(at(stats.body, "results")).toEqual({
			rows: [{ breakdown_value: "/", visitors: [2, null], views: [2, null], fill_fraction: 2 / 3 }],
			has_more: true,
		});
	});

	it("refuses a session property where no session is read, or one PostHog has not", async () => {
		const { run } = engine([]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const cases: Array<[Record<string, unknown>, string]> = [
			[
				{
					kind: "retention",
					target: { event: "a" },
					returning: { event: "a" },
					filters: [{ type: "session", key: "$channel_type", value: "x" }],
				},
				"filters[0].type",
			],
			[
				{
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ type: "session", key: "$favourite_colour", value: "x" }],
				},
				"filters[0].key",
			],
			[
				{
					kind: "web_overview",
					filters: [{ type: "session", key: "$favourite_colour", value: "x" }],
				},
				"filters[0].key",
			],
			[
				{ kind: "web_stats", breakdown: "browser", include_avg_time_on_page: true },
				"include_avg_time_on_page",
			],
		];
		for (const [body, attr] of cases) {
			const { status, body: error } = await call("POST", "/v0/query", { token: ADMIN, body });
			expect(status, JSON.stringify(body)).toBe(400);
			expect(error, JSON.stringify(body)).toMatchObject({ attr });
		}
	});

	it("answers retention's cohorts over whole periods, listing only the intervals that have begun", async () => {
		const { run } = engine([
			{ cohort: 0, k: 0, persons: 5 },
			{ cohort: 0, k: 1, persons: 2 },
			{ cohort: 1, k: 0, persons: 3 },
		]);
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run },
		});
		const { status, body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "retention",
				target: { event: "signup" },
				returning: { event: null },
				total_intervals: 3,
			},
		});
		expect(status).toBe(200);
		expect(v.is(RetentionAnswer, body)).toBe(true);
		const cohorts = at(body, "results.cohorts") as Array<{ period: string; retained: number[] }>;
		// The last three days, today included.
		expect(cohorts.map((c) => c.period)).toEqual([
			"2026-09-22T00:00:00Z",
			"2026-09-23T00:00:00Z",
			"2026-09-24T00:00:00Z",
		]);
		expect(cohorts.map((c) => c.retained)).toEqual([[5, 2, 0], [3, 0], [0]]);
		expect(at(body, "meta.window")).toEqual({
			from: "2026-09-22T00:00:00Z",
			to: "2026-09-25T00:00:00Z",
		});
	});
});

describe("pricing", () => {
	const files = {
		snapshot_id: "1",
		files: [
			{
				content: 0 as const,
				// An 8 MB footer, and its page index: 47 bytes a page of each of
				// five columns, a page to 20,000 rows.
				file_size: 50_000_000 + 47 * 5 * 50,
				record_count: 1_000_000,
				ingest: {
					min: Date.parse("2026-09-01T00:00:00Z"),
					max: Date.parse("2026-09-30T00:00:00Z"),
				},
				columns: {
					event: 1_000_000,
					timestamp: 2_000_000,
					__ingest_ts: 1_000_000,
					person_key: 8_000_000,
					properties: 30_000_000,
				},
			},
		],
	};
	const tableFiles = async () => files;
	const body = {
		kind: "trend",
		window: { from: "2026-09-21", to: "2026-09-23" },
		series: [{ event: "a", math: "dau" }],
	};

	it("prices a dry run from the manifests, and reads nothing", async () => {
		const { plans, run } = engine();
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, tableFiles },
		});
		const { status, body: answer } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, dry_run: true },
		});
		expect(status).toBe(200);
		expect(at(answer, "results")).toBeNull();
		// The events' file for its columns and footer, 20 MB; and — this
		// stand-in giving every table the same file — `person_overrides`'s,
		// 16 MB.
		expect(at(answer, "meta.estimate")).toMatchObject({
			bytes: 36_000_000,
			billed_bytes: 36_000_000,
			files: 2,
		});
		expect(plans).toHaveLength(0);
	});

	it("refuses a question over its budget, saying what it would cost", async () => {
		const { plans, run } = engine();
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, tableFiles },
		});
		const over = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, max_bytes: 1000 },
		});
		expect(over.status).toBe(422);
		expect(over.body).toMatchObject({
			code: "over_budget",
			attr: "max_bytes",
			extra: { max_bytes: 1000 },
		});
		expect(plans).toHaveLength(0);
		const project = setup({
			env: { ...ENV, QUERY_MAX_BYTES: "5000" },
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, tableFiles },
		});
		expect((await project.call("POST", "/v0/query", { token: ADMIN, body })).body).toMatchObject({
			code: "over_budget",
		});
		const raised = await project.call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, max_bytes: 6000 },
		});
		expect(raised.body).toMatchObject({ code: "invalid_value", attr: "max_bytes" });
	});

	it("refuses, and does not run, a question whose manifests could not be read", async () => {
		const { plans, run } = engine();
		const failing = async () => {
			throw new Error("the catalog answered 401");
		};
		const { call } = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, tableFiles: failing },
		});
		for (const asked of [body, { ...body, dry_run: true }]) {
			const refused = await call("POST", "/v0/query", { token: ADMIN, body: asked });
			expect(refused.status).toBe(503);
			expect(refused.body).toMatchObject({ type: "server_error", code: "pricing_unavailable" });
			expect(refused.headers.get("retry-after")).toBe("60");
		}
		expect(plans).toHaveLength(0);
	});

	it("says when the events table it read last took a commit: a cached answer's, as of its computing", async () => {
		const committed = NOW - 90_000;
		const withCommit = async () => ({ ...files, committed_at: committed });
		const { run } = engine();
		const fresh = setup({
			options: {
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine: run,
				tableFiles: withCommit,
			},
		});
		const answer = await fresh.call("POST", "/v0/query", { token: ADMIN, body });
		expect(answer.status).toBe(200);
		expect(at(answer.body, "meta.committed_through")).toBe(
			new Date(committed).toISOString().replace(".000Z", "Z"),
		);
		// Computed before that commit and kept since: what it holds is what was committed then.
		const computed = NOW - 600_000;
		const cachedRun: QueryEngine = {
			run: async () => ({ rows: [], cached: true, computed_at: computed }),
		};
		const cached = setup({
			options: {
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine: cachedRun,
				tableFiles: withCommit,
			},
		});
		const kept = await cached.call("POST", "/v0/query", { token: ADMIN, body });
		expect(at(kept.body, "meta.committed_through")).toBe(
			new Date(computed).toISOString().replace(".000Z", "Z"),
		);
		// Without the commit's time, or for a dry run, it says nothing of it.
		const unsaid = setup({
			options: { tokens: new MemoryTokenStore(), now: () => NOW, engine: run, tableFiles },
		});
		const none = await unsaid.call("POST", "/v0/query", { token: ADMIN, body });
		expect(at(none.body, "meta.committed_through")).toBeUndefined();
		const dry = await fresh.call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, dry_run: true },
		});
		expect(at(dry.body, "meta.committed_through")).toBeUndefined();
	});

	it("holds a question that prices to its estimate against the hour, not its whole budget", async () => {
		const tokens = new MemoryTokenStore();
		const { run } = engine();
		const { call } = setup({
			env: { ...ENV, TOKEN_HOURLY_BYTES: "40000000" },
			options: { tokens, now: () => NOW, engine: run, tableFiles },
		});
		// About 36 MB, under the hour's 40 MB, where its 10 GB budget would not be.
		expect((await call("POST", "/v0/query", { token: ADMIN, body })).status).toBe(200);
	});

	it("says a dry run needs the manifests where the deployment cannot read them", async () => {
		const { call } = setup();
		const { status, body: answer } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { ...body, dry_run: true },
		});
		expect(status).toBe(404);
		expect(answer).toMatchObject({ code: "not_configured" });
	});
});

describe("a token's hourly budget", () => {
	const body = {
		kind: "trend",
		window: { from: "2026-09-21", to: "2026-09-23" },
		series: [{ event: "a" }],
	};

	it("charges what each question read, and refuses, unpriced, the one the hour has no whole budget left for", async () => {
		const tokens = new MemoryTokenStore();
		const { run } = engine();
		const { call, issue } = setup({
			// No manifests here: each question is taken to read its whole budget before it runs.
			env: { ...ENV, TOKEN_HOURLY_BYTES: "3000", QUERY_MAX_BYTES: "1300" },
			options: { tokens, now: () => NOW, engine: run },
		});
		const reader = await issue(["query:read"]);
		// The stand-in engine reads 1234 bytes a question, which is what each is charged.
		expect((await call("POST", "/v0/query", { token: reader, body })).status).toBe(200);
		expect(
			(await call("POST", "/v0/query", { token: reader, body: { ...body, refresh: true } })).status,
		).toBe(200);
		expect(await tokens.used((await tokens.list())[0]?.id ?? "", NOW)).toBe(2468);
		// 2468 read, and 1300 more would pass 3000: never let through on trust.
		const refused = await call("POST", "/v0/query", {
			token: reader,
			body: { ...body, refresh: true },
		});
		expect(refused.status).toBe(429);
		expect(refused.body).toMatchObject({
			type: "throttled_error",
			code: "hourly_budget",
			extra: { used: 2468, budget: 3000, unpriced: true, max_bytes: 1300 },
		});
		expect(String(at(refused.body, "detail"))).toContain(
			"unpriced, is taken to read its whole budget",
		);
		// Until the hour ends: 12:00 now, so an hour.
		expect(refused.headers.get("retry-after")).toBe("3600");
		// Another token has its own hour.
		const other = await issue(["query:read"]);
		expect(
			(await call("POST", "/v0/query", { token: other, body: { ...body, refresh: true } })).status,
		).toBe(200);
	});

	it("does not charge an answer the cache gave", async () => {
		const tokens = new MemoryTokenStore();
		const { run } = engine();
		const { call } = setup({
			options: { tokens, now: () => NOW, engine: run, cache: new MemoryQueryCache() },
		});
		await call("POST", "/v0/query", { token: ADMIN, body });
		await call("POST", "/v0/query", { token: ADMIN, body });
		expect(await tokens.used("admin", NOW)).toBe(1234);
	});
});

describe("a property kept in a column of its own", () => {
	const set = (key: string) => [{ type: "event", key, operator: "is_set" }];

	it("is refused wherever a question would filter, break down or count by it, naming the column", async () => {
		const ran = engine();
		const { call } = setup({ options: { engine: ran.run } });
		const trend = { kind: "trend", series: [{ event: "$pageview" }] };
		const asked: Array<[unknown, string]> = [
			[{ ...trend, filters: set("$groups") }, "filters[0].key"],
			[
				{ kind: "trend", series: [{ event: "a", filters: set("$elements_chain") }] },
				"series[0].filters[0].key",
			],
			[
				{ ...trend, breakdowns: [{ type: "event", property: "$groups" }] },
				"breakdowns[0].property",
			],
			[
				{ kind: "trend", series: [{ event: "a", math: "sum", math_property: "$elements" }] },
				"series[0].math_property",
			],
			[
				{ kind: "funnel", steps: [{ event: "a" }, { event: "b", filters: set("$groups") }] },
				"steps[1].filters[0].key",
			],
			[
				{
					kind: "funnel",
					steps: [{ event: "a" }, { event: "b" }],
					breakdowns: [{ type: "event", property: "$elements_chain" }],
				},
				"breakdowns[0].property",
			],
			[
				{
					kind: "retention",
					target: { event: "signup", filters: set("$groups") },
					returning: { event: null },
				},
				"target.filters[0].key",
			],
			[{ kind: "events", filters: set("$groups") }, "filters[0].key"],
		];
		for (const [body, attr] of asked) {
			const { status, body: error } = await call("POST", "/v0/query", { token: ADMIN, body });
			expect(status, attr).toBe(400);
			expect(error, attr).toMatchObject({ code: "invalid_value", attr });
			expect(at(error, "detail"), attr).toMatch(/`(groups|elements_chain)` column.*POST \/v0\/sql/);
		}
		expect(ran.plans).toEqual([]);
	});

	it("is read from its column by an events list, as SQL reads it", async () => {
		const ran = engine();
		const { call } = setup({ options: { engine: ran.run } });
		const { status } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "events",
				columns: ["groups", "properties.$groups", "properties.$elements_chain"],
			},
		});
		expect(status).toBe(200);
		const sql = ran.plans[0]?.sql ?? "";
		expect(sql).toContain("e.groups AS c0, e.groups AS c1, e.elements_chain AS c2");
	});

	it("takes every column SQL's `events` has, as an events list's `columns` should", async () => {
		const ran = engine();
		const { call } = setup({ options: { engine: ran.run } });
		const names = EVENTS_COLUMNS.map((column) => column.name);
		const { status, body } = await call("POST", "/v0/query", {
			token: ADMIN,
			body: { kind: "events", columns: names },
		});
		expect(status, JSON.stringify(body)).toBe(200);
	});

	it("is not a person's property of the same name, nor a property named as every object's methods", async () => {
		const ran = engine();
		const { call } = setup({ options: { engine: ran.run } });
		const person = await call("POST", "/v0/query", {
			token: ADMIN,
			body: {
				kind: "trend",
				series: [{ event: "a" }],
				filters: [{ type: "person", key: "$groups", operator: "is_set" }],
			},
		});
		expect(person.status).toBe(200);
		for (const key of ["toString", "constructor"]) {
			const own = await call("POST", "/v0/query", {
				token: ADMIN,
				body: {
					kind: "trend",
					series: [{ event: "a" }],
					filters: [{ type: "event", key, value: "x" }],
				},
			});
			expect(own.status, key).toBe(200);
		}
		const sql = ran.plans.map((plan) => plan.sql).join("\n");
		expect(sql).toContain("'toString'");
		expect(sql).toContain("'constructor'");
		expect(sql).not.toContain("native code");
	});
});
