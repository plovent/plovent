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
import type { QueryEngine, QueryPlan } from "@plovent/query";
import {
	SEARCH_TYPES,
	type SearchCredential,
	SearchConsoles,
	type SearchReadParams,
	searchSealedFor,
	type SearchTableKind,
	searchTableName,
} from "@plovent/warehouse/search";
import { describe, expect, it } from "vitest";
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
	options: { boxed?: boolean; engine?: QueryEngine } = {},
) {
	const tokens = new MemoryTokenStore();
	const box = options.boxed === false ? null : await secretBox(randomBytes(32).toString("base64"));
	const started: SearchReadParams[] = [];
	let n = 0;
	const consoles = new SearchConsoles(
		nodeSql(),
		"shop",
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
			ENV,
			{
				tokens,
				now: () => NOW,
				searchConsole,
				...(options.engine ? { engine: options.engine } : {}),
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
		t.consoles.tablesMade(["by_date", "by_query_page", "sitemaps"]);
		const listed = await t.call("GET", "/v0/search_console", ADMIN);
		expect((listed.body.tables as Json[]).map((one) => one.name)).toEqual([
			"search_analytics_by_date",
			"search_analytics_by_query_page",
			"search_sitemaps",
		]);
		const schema = await t.call("GET", "/v0/schema", ADMIN);
		expect(schema.text).toContain("search_analytics_by_query_page");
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

/** DuckDB, each table's location read as its rows; the SQL it was asked kept. */
function duckEngine() {
	const asked: string[] = [];
	const engine: QueryEngine = {
		run: async (plan: QueryPlan) => {
			asked.push(plan.sql);
			let sql = plan.sql;
			for (const [kind, rows] of Object.entries(TABLES)) {
				sql = sql.replaceAll(
					`warehouse.${searchTableName("shop", kind as SearchTableKind)}`,
					valuesOf(rows as Rows),
				);
			}
			return { rows: duckRows(sql) };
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
			},
			{
				key: "boots",
				clicks: 3,
				impressions: 200,
				ctr: 0.015,
				position: 12,
				previous: { clicks: 0, impressions: 0, ctr: null, position: null },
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
