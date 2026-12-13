// Search Console connections (API.md §5.72), through the API: a pasted
// property brought to Search Console's form, tested with `GET /sites`, a near
// miss or an unverified property refused with what to give instead, one the
// service account is not yet a user of kept needing setup, the key sealed
// with ENCRYPTION_KEY bound to the project and the connection and never said
// back, read at once and daily, a person's to connect (`project:write`, never
// the agent template), disconnected with its tables kept, and its tables in
// SQL's schema under PostHog's names. The connections are the real ones over
// `node:sqlite`; Google is a stand-in.

import { randomBytes } from "node:crypto";
import { secretBox } from "@plovent/secrets";
import { type BuildOptions, LOCAL_CATALOG, type QueryEngine, type QueryPlan } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import {
	SEARCH_TYPES,
	type SearchCredential,
	SearchConsoles,
	type SearchReadParams,
	searchSealedFor,
	type SearchTableKind,
	searchTableName,
} from "@plovent/warehouse/search";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { duckRows, hasDuckDb } from "../../query/src/engines.fixture.ts";
import { type Answer, fakeFetch, serviceAccount } from "../../warehouse/src/ads/fakes.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import type { SearchDeps, SearchStore } from "./searchconsole.ts";
import { SEARCH_TYPE_NAMES } from "./searchconsoleschema.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };

/** The connections' work, asked as their stub is: what `objectSearchConsole` answers in a deployment. */
function storeOf(consoles: SearchConsoles): SearchStore {
	return {
		list: async () => consoles.state.connections(),
		get: async (id) => consoles.state.connection(id),
		byProperty: async (property) => consoles.state.byProperty(property),
		sealed: async (id) => consoles.state.sealed(id),
		runs: async (id, limit) => consoles.state.runs(id, limit),
		tables: async () => [...consoles.state.tablesMade()],
		connect: async (input, sealed, test) => consoles.connect(input, sealed, test),
		recordTest: async (id, test) => consoles.recordTest(id, test),
		update: async (id, change, sealed) => consoles.update(id, change, sealed),
		remove: async (id) => consoles.remove(id),
		syncNow: async (id, by) => consoles.syncNow(id, by),
	} as SearchStore;
}

type Site = { siteUrl: string; permissionLevel: string };

/** A stand-in Google: its token endpoint and `GET /sites`. */
function fakeGoogle(sites: () => Site[] | Answer) {
	return fakeFetch((request) => {
		if (request.url === "https://oauth2.googleapis.com/token")
			return { body: { access_token: "ya29.token", expires_in: 3599 } };
		if (request.url === "https://searchconsole.googleapis.com/webmasters/v3/sites") {
			const answer = sites();
			return Array.isArray(answer) ? { body: { siteEntry: answer } } : answer;
		}
		return { status: 404, body: { error: { code: 404 } } };
	});
}

const restricted = (siteUrl: string): Site => ({ siteUrl, permissionLevel: "siteRestrictedUser" });

async function setup(
	google: SearchDeps["fetch"],
	options: {
		boxed?: boolean;
		engine?: QueryEngine;
		project?: string;
		build?: Pick<BuildOptions, "catalog" | "dialect">;
	} = {},
) {
	const project = options.project ?? "shop";
	const tokens = new MemoryTokenStore();
	const box = options.boxed === false ? null : await secretBox(randomBytes(32).toString("base64"));
	const started: SearchReadParams[] = [];
	let n = 0;
	const consoles = new SearchConsoles(
		nodeSql(),
		project,
		{ start: async (params) => void started.push(params) },
		() => NOW,
		() => `0000000${++n}`,
	);
	const searchConsole: SearchDeps = {
		store: storeOf(consoles),
		box,
		fetch: google,
		namespace: "warehouse",
	};
	const call = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			{ ...ENV, PROJECT_ID: project },
			{
				tokens,
				now: () => NOW,
				searchConsole,
				...(options.engine ? { engine: options.engine } : {}),
				...(options.build ? { build: options.build } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
	return { consoles, started, call, issue, box };
}

const connectBody = async (property: string, key?: SearchCredential) => ({
	property,
	credentials: { service_account: JSON.stringify(key ?? (await serviceAccount()).key) },
});

describe("connecting a Search Console property", () => {
	it("takes the search types the read reads, as the app's schema names them without the warehouse", () => {
		expect([...SEARCH_TYPE_NAMES]).toEqual([...SEARCH_TYPES]);
	});

	it("brings a pasted name to Search Console's form, tests it, seals its key, never says it back, and reads it at once", async () => {
		const google = fakeGoogle(() => [restricted("sc-domain:example.com")]);
		const t = await setup(google.fetch);
		const { key } = await serviceAccount();
		const made = await t.call("POST", "/v0/search_console", ADMIN, {
			...(await connectBody("'SC-DOMAIN:Example.com/'", key)),
			search_types: ["image", "web", "image"],
		});
		expect(made.status).toBe(201);
		const connection = made.body.connection as Json;
		expect(connection).toMatchObject({
			property: "sc-domain:example.com",
			search_types: ["web", "image"],
			permission: "siteRestrictedUser",
			status: "active",
			credential: { kind: "service_account", hint: key.client_email, cloud_project: "acme-ads" },
		});
		expect(made.body.test).toMatchObject({ ok: true });
		// A token for Search Console's read-only scope, then one call.
		expect(google.requests.map((r) => new URL(r.url).host)).toEqual([
			"oauth2.googleapis.com",
			"searchconsole.googleapis.com",
		]);
		for (const text of [
			made.text,
			(await t.call("GET", "/v0/search_console", ADMIN)).text,
			(await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN)).text,
		]) {
			expect(text).not.toContain("PRIVATE KEY");
			expect(text).not.toContain(key.private_key.slice(40, 80));
		}
		const sealed = t.consoles.state.sealed(String(connection.id)) as string;
		const opened = await t.box?.open<SearchCredential>(
			sealed,
			searchSealedFor("shop", String(connection.id)),
		);
		expect(opened).toMatchObject({ client_email: key.client_email });
		await expect(
			t.box?.open(sealed, searchSealedFor("other", String(connection.id))),
		).rejects.toThrow();
		expect(t.started).toEqual([
			{
				project: "shop",
				account: connection.id,
				run: expect.stringMatching(/^scr_/),
				source: "search_console",
			},
		]);
	});

	it("refuses Search Console's own address, a near miss of a listed property, and an unverified one, saying what to give", async () => {
		let sites: Site[] = [restricted("https://plotlens.ai/")];
		const google = fakeGoogle(() => sites);
		const t = await setup(google.fetch);
		const ui = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://search.google.com/search-console/performance"),
		);
		expect(ui).toMatchObject({
			status: 400,
			body: { code: "search_console_url", attr: "property" },
		});
		expect(google.requests).toHaveLength(0);
		const bare = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("plotlens.ai"),
		);
		expect(bare).toMatchObject({ status: 400, body: { code: "property_not_listed" } });
		expect(String(bare.body.detail)).toContain("`https://plotlens.ai/`");
		sites = [{ siteUrl: "https://plotlens.ai/", permissionLevel: "siteUnverifiedUser" }];
		const unverified = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://plotlens.ai"),
		);
		expect(unverified).toMatchObject({ status: 400, body: { code: "property_unverified" } });
		expect(t.consoles.state.connections()).toEqual([]);
	});

	it("keeps one the service account is not yet a user of, needing setup, with exactly what to do", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://other.example/")]).fetch);
		const { key } = await serviceAccount();
		const made = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://example.com/", key),
		);
		expect(made.status).toBe(201);
		expect(made.body.connection).toMatchObject({
			status: "needs_setup",
			setup: { code: "property_not_shared" },
		});
		expect(String((made.body.test as { problem: { fix: string } }).problem.fix)).toContain(
			`Add user: ${key.client_email}, permission Restricted`,
		);
		expect(t.started).toEqual([]);
	});

	it("refuses the same property twice and a key that is none", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://example.com/")]).fetch);
		expect(
			(await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com/")))
				.status,
		).toBe(201);
		expect(
			(await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com")))
				.status,
		).toBe(409);
		const wrong = await t.call("POST", "/v0/search_console", ADMIN, {
			property: "https://example.com/",
			credentials: { service_account: "{}" },
		});
		expect(wrong.body).toMatchObject({ code: "invalid_credentials" });
		const untested = await t.call("POST", "/v0/search_console", ADMIN, {
			...(await connectBody("example.com")),
			test: false,
		});
		expect(untested.body).toMatchObject({ code: "property_form", attr: "property" });
	});

	it("is a person's: `project:write`, never the agent template, whatever was added to it", async () => {
		const t = await setup(fakeGoogle(() => [restricted("https://example.com/")]).fetch);
		const reader = await t.issue(["project:read", "query:read"]);
		expect(
			(
				await t.call(
					"POST",
					"/v0/search_console",
					reader,
					await connectBody("https://example.com/"),
				)
			).body,
		).toMatchObject({ code: "missing_scope" });
		expect((await t.call("GET", "/v0/search_console", reader)).status).toBe(200);
		const agent = await t.issue(["agent", "project:write"]);
		const refused = await t.call(
			"POST",
			"/v0/search_console",
			agent,
			await connectBody("https://example.com/"),
		);
		expect(refused).toMatchObject({ status: 403, body: { code: "agent_search_console" } });
	});

	it("says it is not set up without the key keys are sealed with, or without the object", async () => {
		const t = await setup(fakeGoogle(() => []).fetch, { boxed: false });
		const made = await t.call(
			"POST",
			"/v0/search_console",
			ADMIN,
			await connectBody("https://example.com/"),
		);
		expect(made).toMatchObject({ status: 404, body: { code: "not_configured" } });
		expect(String(made.body.detail)).toContain("ENCRYPTION_KEY");
		const unbound = await handleApi(
			new Request("https://example.com/v0/search_console", {
				headers: { authorization: `Bearer ${ADMIN}` },
			}),
			ENV,
			{ tokens: new MemoryTokenStore(), now: () => NOW },
		);
		expect(unbound?.status).toBe(404);
	});
});

describe("a property once connected", () => {
	it("is tested again, read now once at a time, its search types and key changed, and disconnected with its tables kept", async () => {
		let sites: Site[] = [];
		const t = await setup(fakeGoogle(() => sites).fetch);
		const connection = (
			await t.call("POST", "/v0/search_console", ADMIN, await connectBody("https://example.com/"))
		).body.connection as Json;
		expect(connection).toMatchObject({ status: "needs_setup", setup: { code: "no_properties" } });
		sites = [restricted("https://example.com/")];
		const tested = await t.call("POST", `/v0/search_console/${connection.id}/test`, ADMIN);
		expect(tested.body).toMatchObject({
			test: { ok: true, permission: "siteRestrictedUser" },
			connection: { status: "active", setup: null },
		});
		const synced = await t.call("POST", `/v0/search_console/${connection.id}/sync`, ADMIN);
		expect(synced.status).toBe(202);
		expect(synced.body.run).toMatchObject({ trigger: "manual", sitemaps: true, status: "running" });
		const again = await t.call("POST", `/v0/search_console/${connection.id}/sync`, ADMIN);
		expect(again).toMatchObject({ status: 409, body: { code: "sync_running" } });
		const detail = await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN);
		expect((detail.body.runs as Json[])[0]).toMatchObject({ trigger: "manual" });

		const { key } = await serviceAccount();
		const before = t.consoles.state.sealed(String(connection.id));
		const changed = await t.call("PATCH", `/v0/search_console/${connection.id}`, ADMIN, {
			credentials: { service_account: key },
			search_types: ["news"],
			paused: true,
		});
		expect(changed.body).toMatchObject({
			connection: {
				credential: { hint: key.client_email },
				search_types: ["web", "news"],
				status: "paused",
				next_read_at: null,
			},
			test: { ok: true },
		});
		expect(t.consoles.state.sealed(String(connection.id))).not.toBe(before);
		expect(
			(
				await t.call("PATCH", `/v0/search_console/${connection.id}`, ADMIN, {
					search_types: ["discover"],
				})
			).status,
		).toBe(400);

		t.consoles.tablesMade(["by_query"]);
		const removed = await t.call("DELETE", `/v0/search_console/${connection.id}`, ADMIN);
		expect(removed).toMatchObject({ status: 200, body: { connection: { id: connection.id } } });
		expect((await t.call("GET", `/v0/search_console/${connection.id}`, ADMIN)).status).toBe(404);
		// Its tables stay in SQL's schema: the rows are the project's to drop.
		const listed = await t.call("GET", "/v0/search_console", ADMIN);
		expect(listed.body).toMatchObject({
			results: [],
			tables: [{ name: "search_analytics_by_query" }],
		});
	});

	it("names its tables in SQL's schema under PostHog's names once a read made them", async () => {
		const t = await setup(fakeGoogle(() => []).fetch);
		t.consoles.tablesMade(["by_date", "by_query_page", "ai_by_page", "sitemaps"]);
		const listed = await t.call("GET", "/v0/search_console", ADMIN);
		expect((listed.body.tables as Json[]).map((one) => one.name)).toEqual([
			"search_analytics_by_date",
			"search_analytics_by_query_page",
			"search_ai_by_page",
			"search_sitemaps",
		]);
		const schema = await t.call("GET", "/v0/schema", ADMIN);
		expect(schema.text).toContain("search_analytics_by_query_page");
		expect(schema.text).toContain("search_ai_by_page");
		expect(schema.text).not.toContain("search_ai_by_date");
		expect(schema.text).toContain("search_sitemaps");
		expect(schema.text).not.toContain("search_analytics_by_device");
	});
});

// ---- search_performance -------------------------------------------------------------

type Rows = Array<Record<string, string | number>>;

const PROPERTY = "sc-domain:example.com";

/** A row of a table, the property's `web` results unless said. */
const at = (date: string, clicks: number, impressions: number, position: number, more = {}) => ({
	property: PROPERTY,
	search_type: "web",
	date,
	clicks,
	impressions,
	ctr: impressions ? clicks / impressions : 0,
	position,
	...more,
});

/**
 * The tables a read made, as rows: run by DuckDB with each table's location
 * read as those rows, so the SQL the question asks is the SQL run.
 */
const TABLES: Partial<Record<SearchTableKind, Rows>> = {
	by_date: [
		// The period before.
		at("2026-12-01", 20, 200, 4),
		// The days asked: weighted, (2 × 100 + 10 × 300) / 400 = 8; a plain average would say 6.
		at("2026-12-04", 10, 100, 2),
		at("2026-12-10", 5, 300, 10),
		// Long before, and another property's.
		at("2026-11-01", 999, 999, 1),
		at("2026-12-04", 999, 999, 1, { property: "https://example.com/" }),
	],
	by_query: [
		at("2026-12-01", 20, 150, 3, { query: "acme" }),
		at("2026-12-04", 8, 80, 1, { query: "acme" }),
		at("2026-12-10", 2, 20, 9, { query: "acme" }),
		at("2026-12-10", 3, 200, 12, { query: "boots" }),
	],
	by_country: [
		at("2026-12-04", 10, 100, 2, { country: "usa" }),
		at("2026-12-10", 5, 300, 10, { country: "zzz" }),
	],
	by_query_page: [
		at("2026-12-04", 8, 80, 1, { query: "acme", page: "https://example.com/shoes?x=1" }),
		at("2026-12-04", 1, 10, 5, { query: "boots", page: "https://www.example.com/shoes" }),
		at("2026-12-04", 2, 20, 9, { query: "acme", page: "https://example.com/" }),
	],
};

const valuesOf = (rows: Rows) => {
	const columns = Object.keys(rows[0] ?? {});
	const value = (v: unknown) =>
		typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
	return `(SELECT * FROM (VALUES ${rows.map((row) => `(${columns.map((c) => value(row[c])).join(", ")})`).join(", ")}) AS t(${columns.join(", ")}))`;
};

/**
 * DuckDB, each table's location read as its rows; the SQL it was asked
 * kept. With an engine of the project's events, the rest of a plan is that
 * engine's.
 */
function duckEngine(
	tables: Partial<Record<SearchTableKind, Rows>> = TABLES,
	project = "shop",
	events?: QueryEngine,
) {
	const asked: string[] = [];
	const engine: QueryEngine = {
		run: async (plan: QueryPlan) => {
			asked.push(plan.sql);
			let sql = plan.sql;
			for (const [kind, rows] of Object.entries(tables)) {
				sql = sql.replaceAll(
					`warehouse.${searchTableName(project, kind as SearchTableKind)}`,
					valuesOf(rows as Rows),
				);
			}
			return events ? events.run({ ...plan, sql }) : { rows: duckRows(sql) };
		},
	};
	return { engine, asked };
}

describe.skipIf(!hasDuckDb())("search performance, asked of the tables", () => {
	async function connected(read = true) {
		const { engine, asked } = duckEngine();
		const t = await setup(fakeGoogle(() => [restricted(PROPERTY)]).fetch, { engine });
		const made = await t.call("POST", "/v0/search_console", ADMIN, await connectBody(PROPERTY));
		const id = String((made.body.connection as Json).id);
		if (read) {
			const kept = t.consoles.state.connection(id);
			if (!kept) throw new Error("not kept");
			t.consoles.state.putConnection({ ...kept, read_through: { web: "2026-12-10" } });
			t.consoles.tablesMade(Object.keys(TABLES) as SearchTableKind[]);
		}
		const reader = await t.issue(["query:read"]);
		const ask = (question: Json) =>
			t.call("POST", "/v0/query", reader, { kind: "search_performance", ...question });
		return { t, id, ask, asked };
	}

	it("says when nothing is connected, and when a property is connected and not read yet", async () => {
		const { engine } = duckEngine();
		const t = await setup(fakeGoogle(() => []).fetch, { engine });
		const reader = await t.issue(["query:read"]);
		const none = await t.call("POST", "/v0/query", reader, { kind: "search_performance" });
		expect(none.status).toBe(200);
		expect(none.body.results).toMatchObject({ status: "not_connected", rows: [], totals: null });
		const { ask } = await connected(false);
		expect((await ask({})).body.results).toMatchObject({
			status: "not_read",
			property: PROPERTY,
			last_day: null,
		});
	});

	it("ends the days on the last one read, weighs position by impressions, and compares each row with the days before", async () => {
		const { ask, asked } = await connected();
		const answer = await ask({ window: { from: "-7d" } });
		expect(answer.status).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			property: PROPERTY,
			properties: [PROPERTY],
			search_type: "web",
			dimension: "query",
			// Seven days, ending on the last one the tables hold, three before today.
			days: { from: "2026-12-04", to: "2026-12-10" },
			previous_days: { from: "2026-11-27", to: "2026-12-03" },
			last_day: "2026-12-10",
			totals: { clicks: 15, impressions: 400, ctr: 15 / 400, position: 8 },
			previous_totals: { clicks: 20, impressions: 200, position: 4 },
			table: "search_analytics_by_query",
		});
		expect((results.daily as Json[]).map((day) => day.date)).toEqual(["2026-12-04", "2026-12-10"]);
		expect(results.rows).toEqual([
			{
				key: "acme",
				clicks: 10,
				impressions: 100,
				ctr: 0.1,
				position: (1 * 80 + 9 * 20) / 100,
				previous: { clicks: 20, impressions: 150, ctr: 20 / 150, position: 3 },
				landing: null,
			},
			{
				key: "boots",
				clicks: 3,
				impressions: 200,
				ctr: 0.015,
				position: 12,
				previous: { clicks: 0, impressions: 0, ctr: null, position: null },
				landing: null,
			},
		]);
		// The days before asked again only for the rows shown.
		expect(asked.at(-1)).toContain("query IN ('acme', 'boots')");
		expect(asked.every((sql) => sql.includes(`property = '${PROPERTY}'`))).toBe(true);
	});

	it("reads a day's totals, countries as alpha-2, a query's pages, and a page's queries by its path on any host", async () => {
		const { ask } = await connected();
		const daily = (await ask({ dimension: "date", window: { from: "-7d" }, compare: false })).body
			.results as Json;
		expect(daily).toMatchObject({ previous_days: null, previous_totals: null });
		expect((daily.rows as Json[]).map((row) => [row.key, row.clicks, row.previous])).toEqual([
			["2026-12-10", 5, null],
			["2026-12-04", 10, null],
		]);
		const countries = (await ask({ dimension: "country", window: { from: "-7d" } })).body
			.results as Json;
		expect((countries.rows as Json[]).map((row) => row.key)).toEqual(["US", null]);
		const pages = (
			await ask({ dimension: "page", query: "acme", window: { from: "-7d" }, compare: false })
		).body.results as Json;
		expect(pages.table).toBe("search_analytics_by_query_page");
		expect((pages.rows as Json[]).map((row) => row.key)).toEqual([
			"https://example.com/shoes?x=1",
			"https://example.com/",
		]);
		const onPath = (
			await ask({ dimension: "query", path: "/shoes", window: { from: "-7d" }, compare: false })
		).body.results as Json;
		expect((onPath.rows as Json[]).map((row) => [row.key, row.position])).toEqual([
			["acme", 1],
			["boots", 5],
		]);
	});

	it("refuses filters that don't go with the breakdown, and a property not connected", async () => {
		const { ask } = await connected();
		expect((await ask({ dimension: "query", query: "acme" })).body).toMatchObject({
			attr: "query",
		});
		expect((await ask({ dimension: "country", page: "https://example.com/" })).body).toMatchObject({
			attr: "page",
		});
		expect((await ask({ page: "https://example.com/", path: "/" })).body).toMatchObject({
			attr: "path",
		});
		const unknown = await ask({ property: "https://elsewhere.com/" });
		expect(unknown.status).toBe(400);
		expect(unknown.body.detail).toContain(PROPERTY);
	});
});

// ---- AI Overviews and AI Mode ---------------------------------------------------------

/** A row of AI Overviews and AI Mode's tables, as Google gives one: no position. */
const aiAt = (date: string, clicks: number, impressions: number, more = {}) => ({
	property: PROPERTY,
	search_type: "web",
	date,
	clicks,
	impressions,
	ctr: impressions ? clicks / impressions : 0,
	...more,
});

const AI_TABLES: Partial<Record<SearchTableKind, Rows>> = {
	...TABLES,
	ai_by_date: [aiAt("2026-12-01", 2, 40), aiAt("2026-12-04", 3, 60), aiAt("2026-12-10", 1, 40)],
	ai_by_page: [
		aiAt("2026-12-01", 2, 40, { page: "https://example.com/guide" }),
		aiAt("2026-12-04", 3, 50, { page: "https://example.com/guide" }),
		aiAt("2026-12-10", 1, 40, { page: "https://example.com/shoes" }),
	],
	ai_by_country: [aiAt("2026-12-04", 3, 60, { country: "deu" })],
};

describe.skipIf(!hasDuckDb())("AI Overviews and AI Mode, asked of their own tables", () => {
	async function connected(aiRead = true) {
		const { engine, asked } = duckEngine(AI_TABLES);
		const t = await setup(fakeGoogle(() => [restricted(PROPERTY)]).fetch, { engine });
		const made = await t.call("POST", "/v0/search_console", ADMIN, await connectBody(PROPERTY));
		const id = String((made.body.connection as Json).id);
		const kept = t.consoles.state.connection(id);
		if (!kept) throw new Error("not kept");
		t.consoles.state.putConnection({
			...kept,
			read_through: aiRead
				? { web: "2026-12-10", generative_ai: "2026-12-10" }
				: { web: "2026-12-10" },
		});
		t.consoles.tablesMade(
			(Object.keys(AI_TABLES) as SearchTableKind[]).filter(
				(kind) => aiRead || !kind.startsWith("ai_"),
			),
		);
		const reader = await t.issue(["query:read"]);
		const ask = (question: Json) =>
			t.call("POST", "/v0/query", reader, { kind: "search_performance", ...question });
		return { ask, asked };
	}

	it("answers clicks, impressions and CTR by page unless said, against the days before, with no position", async () => {
		const { ask, asked } = await connected();
		const answer = await ask({ scope: "generative_ai", window: { from: "-7d" } });
		expect(answer.status).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			scope: "generative_ai",
			search_type: "web",
			dimension: "page",
			days: { from: "2026-12-04", to: "2026-12-10" },
			last_day: "2026-12-10",
			totals: { clicks: 4, impressions: 100, ctr: 0.04, position: null },
			previous_totals: { clicks: 2, impressions: 40, ctr: 0.05, position: null },
			table: "search_ai_by_page",
		});
		expect(results.rows).toEqual([
			{
				key: "https://example.com/guide",
				clicks: 3,
				impressions: 50,
				ctr: 0.06,
				position: null,
				previous: { clicks: 2, impressions: 40, ctr: 0.05, position: null },
				landing: null,
			},
			{
				key: "https://example.com/shoes",
				clicks: 1,
				impressions: 40,
				ctr: 0.025,
				position: null,
				previous: { clicks: 0, impressions: 0, ctr: null, position: null },
				landing: null,
			},
		]);
		// Read from AI Overviews' own tables, never summing a position they don't hold.
		expect(asked.every((sql) => sql.includes("search_ai_by_") && !sql.includes("position"))).toBe(
			true,
		);
		const daily = (
			await ask({ scope: "generative_ai", dimension: "date", window: { from: "-7d" } })
		).body.results as Json;
		expect((daily.rows as Json[]).map((row) => [row.key, row.clicks, row.position])).toEqual([
			["2026-12-10", 1, null],
			["2026-12-04", 3, null],
		]);
		const countries = (
			await ask({ scope: "generative_ai", dimension: "country", window: { from: "-7d" } })
		).body.results as Json;
		expect((countries.rows as Json[]).map((row) => row.key)).toEqual(["DE"]);
		// The search results' own figures are as they were.
		const overall = (await ask({ window: { from: "-7d" } })).body.results as Json;
		expect(overall).toMatchObject({ scope: "overall", totals: { clicks: 15, position: 8 } });
	});

	it("refuses a query, a page's queries, another search type and a goal's conversions", async () => {
		const { ask } = await connected();
		const refused = async (question: Json) =>
			(await ask({ scope: "generative_ai", ...question })).body;
		expect(await refused({ dimension: "query" })).toMatchObject({ attr: "dimension" });
		expect(await refused({ query: "acme" })).toMatchObject({ attr: "query" });
		expect(await refused({ path: "/shoes" })).toMatchObject({ attr: "path" });
		expect(await refused({ search_type: "image" })).toMatchObject({ attr: "search_type" });
		expect(await refused({ conversion_goal: { event: "purchase" } })).toMatchObject({
			attr: "conversion_goal",
		});
	});

	it("says AI Overviews is not read yet where only the search results are", async () => {
		const { ask } = await connected(false);
		const results = (await ask({ scope: "generative_ai" })).body.results as Json;
		expect(results).toMatchObject({ status: "not_read", scope: "generative_ai", rows: [] });
		expect(String(results.detail)).toContain("2026-05-18");
		expect(((await ask({})).body.results as Json).status).toBe("ok");
	});
});

// ---- Google organic landings' conversions ---------------------------------------------

describe.skipIf(!hasDuckDb())(
	"search performance's pages beside the conversions they landed",
	() => {
		const cleanups: Array<() => void> = [];
		afterAll(() => {
			for (const done of cleanups) done();
		});

		let sessions = 0;
		const landing = (person: string, at: string, url: string, properties: Json = {}): Made => ({
			person,
			event: "$pageview",
			at,
			session: sessionId(++sessions, at.slice(0, 10)),
			properties: {
				$current_url: url,
				$pathname: new URL(url).pathname,
				$referring_domain: "www.google.com",
				...properties,
			},
		});
		const bought = (person: string, at: string): Made => ({ person, event: "purchase", at });
		const PRICING = "https://example.com/pricing";

		// PostHog's case of landing pages that keep out what Google's organic results did not
		// send and of a query never credited (`test_marketing_search_query_runner.py` at 91bf421c).
		const EVENTS: Made[] = [
			// From Google's results, bought from: its query string cut.
			landing("organic", "2026-12-08 18:00:00", `${PRICING}?ref=a#plans`),
			bought("organic", "2026-12-08 19:00:00"),
			// The last Pacific day read, late in the evening: 05:00 UTC the day after.
			landing("late", "2026-12-11 05:00:00", PRICING),
			bought("late", "2026-12-11 05:30:00"),
			// The day after it in Pacific time: not among the days.
			landing("after", "2026-12-11 09:00:00", PRICING),
			bought("after", "2026-12-11 09:30:00"),
			// A Google ad, Bing's results, a Microsoft Ads click: no organic landing, credit kept.
			landing("paid", "2026-12-08 18:00:00", PRICING, { utm_source: "google", utm_medium: "cpc" }),
			bought("paid", "2026-12-08 19:00:00"),
			landing("bing", "2026-12-08 18:00:00", PRICING, { $referring_domain: "www.bing.com" }),
			bought("bing", "2026-12-08 19:00:00"),
			landing("msclkid", "2026-12-08 18:00:00", `${PRICING}?msclkid=m`),
			bought("msclkid", "2026-12-08 19:00:00"),
			// A visit from Google that bought nothing.
			landing("browsing", "2026-12-09 18:00:00", "https://www.example.com/blog"),
		];
		const PAGES: Partial<Record<SearchTableKind, Rows>> = {
			by_date: [at("2026-12-08", 30, 600, 3)],
			by_page: [
				at("2026-12-08", 20, 400, 2, { page: PRICING }),
				at("2026-12-08", 9, 150, 5, { page: "https://www.example.com/blog" }),
				at("2026-12-08", 1, 50, 9, { page: "https://example.com/about" }),
			],
		};

		async function asking() {
			const events = madeEngine(EVENTS);
			cleanups.push(events.done);
			const { engine } = duckEngine(PAGES, "test", events.engine);
			const t = await setup(fakeGoogle(() => [restricted(PROPERTY)]).fetch, {
				engine,
				project: "test",
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			});
			const made = await t.call("POST", "/v0/search_console", ADMIN, await connectBody(PROPERTY));
			const id = String((made.body.connection as Json).id);
			const kept = t.consoles.state.connection(id);
			if (!kept) throw new Error("not kept");
			t.consoles.state.putConnection({ ...kept, read_through: { web: "2026-12-10" } });
			t.consoles.tablesMade(Object.keys(PAGES) as SearchTableKind[]);
			const reader = await t.issue(["query:read"]);
			return (question: Json) =>
				t.call("POST", "/v0/query", reader, { kind: "search_performance", ...question });
		}

		it("sets each page's Google organic sessions and the conversions credited to them beside its clicks, by host and path", async () => {
			const ask = await asking();
			const answer = await ask({
				dimension: "page",
				window: { from: "-7d" },
				conversion_goal: { event: "purchase" },
			});
			expect(answer.status).toBe(200);
			const results = answer.body.results as Json;
			expect(results.days).toEqual({ from: "2026-12-04", to: "2026-12-10" });
			const rows = Object.fromEntries(
				(results.rows as Json[]).map((row) => [row.key, [row.clicks, row.landing]]),
			);
			expect(rows).toEqual({
				[PRICING]: [20, { sessions: 2, conversions: 2 }],
				"https://www.example.com/blog": [9, { sessions: 1, conversions: 0 }],
				"https://example.com/about": [1, { sessions: 0, conversions: 0 }],
			});
			expect(results.landing).toEqual({
				model: "last_touch",
				lookback_days: 90,
				sessions: 3,
				conversions: 2,
				more: false,
			});
			// Without a goal, nothing is read of the site's own events.
			const plain = (await ask({ dimension: "page", window: { from: "-7d" } })).body
				.results as Json;
			expect(plain.landing).toBeNull();
			expect((plain.rows as Json[]).every((row) => row.landing === null)).toBe(true);
		});

		it("never credits a query: a goal is refused but with pages, and with a query's pages", async () => {
			const ask = await asking();
			const goal = { event: "purchase" };
			for (const question of [
				{ conversion_goal: goal },
				{ dimension: "country", conversion_goal: goal },
				{ dimension: "page", query: "acme", conversion_goal: goal },
			]) {
				const refused = await ask(question);
				expect(refused.status).toBe(400);
				expect(refused.body).toMatchObject({ attr: "conversion_goal" });
			}
		});
	},
);

// ---- search_opportunities -------------------------------------------------------------

describe.skipIf(!hasDuckDb())("search findings, asked of the tables", () => {
	// The last day read is 2026-12-10: low CTR over Dec 4 to 10, the rest over Nov 13 to Dec 10
	// against Oct 16 to Nov 12.
	const pair = (date: string, query: string, page: string, c: number, i: number, p: number) =>
		at(date, c, i, p, { query, page });
	const FINDINGS: Partial<Record<SearchTableKind, Rows>> = {
		by_date: [at("2026-12-10", 1, 1, 1)],
		by_query_page: [
			// Low CTR: 1 click in 300 at 3, summed over two days.
			pair("2026-12-05", "acme shoes", "https://example.com/shoes", 1, 200, 3),
			pair("2026-12-09", "acme shoes", "https://example.com/shoes", 0, 100, 3),
			// Clicked enough: 2%, no finding.
			pair("2026-12-09", "acme", "https://example.com/", 4, 200, 1),
			// Seen too rarely: 99 impressions.
			pair("2026-12-09", "rare", "https://example.com/rare", 0, 99, 2),
			// Past the second page: weighted (10 × 100 + 40 × 100) / 200 = 25.
			pair("2026-12-09", "deep", "https://example.com/deep", 0, 100, 10),
			pair("2026-12-08", "deep", "https://example.com/deep", 0, 100, 40),
			// Striking distance over 28 days, the low-CTR pair's days aside: 8 at 150 impressions.
			pair("2026-11-20", "running shoes", "https://example.com/run", 10, 150, 8),
			// At 4, too high for striking distance; clicked enough for no low CTR.
			pair("2026-11-20", "boots", "https://example.com/boots", 30, 500, 4),
		],
		by_page: [
			// Falling: 100 clicks before, 60 now (down 40%).
			at("2026-10-20", 100, 2000, 3, { page: "https://example.com/blog" }),
			at("2026-11-20", 60, 1800, 4, { page: "https://example.com/blog" }),
			// Down 19%: no finding.
			at("2026-10-20", 100, 900, 3, { page: "https://example.com/steady" }),
			at("2026-11-20", 81, 900, 3, { page: "https://example.com/steady" }),
			// Down by half, from too few clicks to say.
			at("2026-10-20", 99, 900, 3, { page: "https://example.com/small" }),
			at("2026-11-20", 40, 900, 3, { page: "https://example.com/small" }),
		],
	};

	async function asking() {
		const { engine, asked } = duckEngine(FINDINGS);
		const t = await setup(fakeGoogle(() => [restricted(PROPERTY)]).fetch, { engine });
		const made = await t.call("POST", "/v0/search_console", ADMIN, await connectBody(PROPERTY));
		const id = String((made.body.connection as Json).id);
		const kept = t.consoles.state.connection(id);
		if (!kept) throw new Error("not kept");
		t.consoles.state.putConnection({ ...kept, read_through: { web: "2026-12-10" } });
		t.consoles.tablesMade(Object.keys(FINDINGS) as SearchTableKind[]);
		const reader = await t.issue(["query:read"]);
		return {
			ask: (question: Json = {}) =>
				t.call("POST", "/v0/query", reader, { kind: "search_opportunities", ...question }),
			asked,
		};
	}

	it("finds low CTR on the first pages, striking distance and falling pages, the most impressions first, each naming its query and page", async () => {
		const { ask, asked } = await asking();
		const answer = await ask();
		expect(answer.status).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({ status: "ok", property: PROPERTY, last_day: "2026-12-10" });
		const findings = results.findings as Json[];
		expect(findings.map((one) => [one.type, one.query, one.page])).toEqual([
			["falling_page", null, "https://example.com/blog"],
			["low_ctr", "acme shoes", "https://example.com/shoes"],
			["striking_distance", "running shoes", "https://example.com/run"],
		]);
		expect(findings[0]).toMatchObject({
			days: { from: "2026-11-13", to: "2026-12-10" },
			clicks: 60,
			previous: { clicks: 100, impressions: 2000 },
			sentence:
				"https://example.com/blog had 60 clicks from Google in the 28 days to Dec 10, down 40% from 100 in the 28 days before.",
		});
		expect(findings[1]).toMatchObject({
			days: { from: "2026-12-04", to: "2026-12-10" },
			clicks: 1,
			impressions: 300,
			position: 3,
			previous: null,
			sentence:
				'"acme shoes" showed https://example.com/shoes 300 times in the 7 days to Dec 10, at position 3.0, and was clicked 0.3% of the time: its title and description may not answer the search.',
		});
		expect(findings[2]).toMatchObject({ position: 8, impressions: 150 });
		expect(results.more).toBe(0);
		// The low-CTR pair is said once, though it is in striking distance's days too at 3; the
		// days before the falling page's read in the same pass.
		expect(asked.some((sql) => sql.includes("'2026-10-16'"))).toBe(true);
		const one = (await ask({ limit: 1 })).body.results as Json;
		expect((one.findings as Json[]).map((finding) => finding.type)).toEqual(["falling_page"]);
		expect(one.more).toBe(2);
	});

	it("says when nothing is connected, and is asked, never saved", async () => {
		const { engine } = duckEngine(FINDINGS);
		const t = await setup(fakeGoogle(() => []).fetch, { engine });
		const reader = await t.issue(["query:read"]);
		const none = await t.call("POST", "/v0/query", reader, { kind: "search_opportunities" });
		expect(none.body.results).toMatchObject({ status: "not_connected", findings: [] });
		const tooMany = await t.call("POST", "/v0/query", reader, {
			kind: "search_opportunities",
			limit: 21,
		});
		expect(tooMany.status).toBe(400);
	});
});

// ---- PostHog's organic case -----------------------------------------------------------

describe.skipIf(!hasDuckDb())(
	"search performance as PostHog's search report reads organic rows",
	() => {
		// `test_organic_positions_are_weighted_and_details_keep_query_page_filters`
		// (`test_marketing_search_query_runner.py` at 91bf421c), its rows on our days.
		const row = (date: string, query: string, page: string, c: number, i: number, p: number) =>
			at(date, c, i, p, { query, page });
		const ORGANIC: Partial<Record<SearchTableKind, Rows>> = {
			by_date: [at("2026-12-08", 105, 1050, 8), at("2026-11-30", 8, 200, 4)],
			by_query: [
				at("2026-12-08", 100, 1000, 8.2, { query: "analytics" }),
				at("2026-12-08", 5, 50, 2, { query: "other" }),
				at("2026-11-30", 8, 200, 4, { query: "analytics" }),
			],
			by_query_page: [
				row("2026-12-08", "analytics", "https://example.com/a", 10, 100, 1),
				row("2026-12-08", "analytics", "https://example.com/b", 90, 900, 9),
				row("2026-12-08", "other", "https://example.com/a?variant=example#plans", 5, 50, 2),
				row("2026-11-30", "analytics", "https://example.com/a", 8, 200, 4),
			],
		};

		it("weighs positions, and keeps a query's pages and a page's queries to their filters, by address or by path", async () => {
			const { engine } = duckEngine(ORGANIC);
			const t = await setup(fakeGoogle(() => [restricted(PROPERTY)]).fetch, { engine });
			const made = await t.call("POST", "/v0/search_console", ADMIN, await connectBody(PROPERTY));
			const id = String((made.body.connection as Json).id);
			const kept = t.consoles.state.connection(id);
			if (!kept) throw new Error("not kept");
			t.consoles.state.putConnection({ ...kept, read_through: { web: "2026-12-10" } });
			t.consoles.tablesMade(Object.keys(ORGANIC) as SearchTableKind[]);
			const reader = await t.issue(["query:read"]);
			const ask = async (question: Json) =>
				(
					await t.call("POST", "/v0/query", reader, {
						kind: "search_performance",
						window: { from: "-7d" },
						...question,
					})
				).body.results as Json;
			// The pairs summed: (1 × 100 + 9 × 900) / 1000 = 8.2, and the week before's 4.
			const pairs = (await ask({ dimension: "page", query: "analytics" })).rows as Json[];
			expect(pairs.map((one) => one.key).sort()).toEqual([
				"https://example.com/a",
				"https://example.com/b",
			]);
			expect(pairs.reduce((sum, one) => sum + Number(one.clicks), 0)).toBe(100);
			const queries = (await ask({})).rows as Json[];
			expect(queries[0]).toMatchObject({
				key: "analytics",
				clicks: 100,
				impressions: 1000,
				ctr: 0.1,
				position: 8.2,
				previous: { position: 4 },
			});
			// By its address as Google reports it, only that address; by its path, the query string cut.
			const exact = (await ask({ page: "https://example.com/a" })).rows as Json[];
			expect(exact.map((one) => [one.key, one.clicks])).toEqual([["analytics", 10]]);
			const byPath = (await ask({ path: "/a" })).rows as Json[];
			expect(byPath.map((one) => one.key).sort()).toEqual(["analytics", "other"]);
			expect(byPath.reduce((sum, one) => sum + Number(one.clicks), 0)).toBe(15);
			// A page named with a quote in it is a page, never SQL.
			const quoted = await ask({ page: "https://example.com/a' OR 1=1 --" });
			expect(quoted.rows).toEqual([]);
		});
	},
);
