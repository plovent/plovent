// Bing Webmaster Tools connections and `bing_performance` (API.md §5.72),
// through the API: a key tested with `GetUserSites`, sealed with
// ENCRYPTION_KEY bound to the project and the connection and never said back,
// read at once; a key Bing refuses or a site it has not verified refused with
// what to do; an account with no verified site kept needing setup; one site
// read by one connection; a person's to connect (never the agent template);
// read now within the day's four; disconnected with its tables kept; the
// tables in SQL's schema; and the question asked of the tables by DuckDB.
// The connections are the real ones over `node:sqlite`; Bing is a stand-in.

import { randomBytes } from "node:crypto";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import { secretBox } from "@plovent/secrets";
import {
	type BingCredential,
	type BingReadParams,
	bingSealedFor,
	type BingTableKind,
	bingTableName,
	BingWebmasters,
} from "@plovent/warehouse/bing";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { duckRows, hasDuckDb } from "../../query/src/engines.fixture.ts";
import { type ApiEnv, askSaved, handleApi } from "./api.ts";
import type { BingDeps, BingStore } from "./bingwebmaster.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;
type Rows = Array<Record<string, unknown>>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };
const KEY = "0123456789abcdef0123456789abcdef";
const SITE = "https://example.com/";

function storeOf(bings: BingWebmasters): BingStore {
	return {
		list: async () => bings.state.connections(),
		get: async (id) => bings.state.connection(id),
		sealed: async (id) => bings.state.sealed(id),
		runs: async (id, limit) => bings.state.runs(id, limit),
		tables: async () => [...bings.state.tablesMade()],
		connect: async (input, sealed, test) => bings.connect(input, sealed, test),
		recordTest: async (id, test) => bings.recordTest(id, test),
		update: async (id, change, sealed) => bings.update(id, change, sealed),
		remove: async (id) => bings.remove(id),
		syncNow: async (id, by) => bings.syncNow(id, by),
	} as BingStore;
}

type Answer = { status?: number; body: unknown };

/** A stand-in Bing: `GetUserSites` as said, the URLs it was asked kept. */
function fakeBing(sites: () => Answer) {
	const asked: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = String(input);
		asked.push(url);
		const answer = new URL(url).pathname.endsWith("/GetUserSites")
			? sites()
			: { status: 404, body: {} };
		return new Response(JSON.stringify(answer.body), {
			status: answer.status ?? 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
	};
	return { fetch: fetch as BingDeps["fetch"], asked };
}

const verified = (...urls: string[]): Answer => ({
	body: { d: urls.map((Url) => ({ Url, IsVerified: true })) },
});

async function setup(bing: BingDeps["fetch"], options: { engine?: QueryEngine } = {}) {
	const tokens = new MemoryTokenStore();
	const box = await secretBox(randomBytes(32).toString("base64"));
	const started: BingReadParams[] = [];
	let n = 0;
	const bings = new BingWebmasters(
		nodeSql(),
		"shop",
		{ start: async (params) => void started.push(params) },
		() => NOW,
		() => `0000000${++n}`,
	);
	const bingWebmaster: BingDeps = {
		store: storeOf(bings),
		box,
		fetch: bing,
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
				bingWebmaster,
				...(options.engine ? { engine: options.engine } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
	return { bings, started, call, issue, box };
}

const connect = (more: Json = {}) => ({ credentials: { api_key: KEY }, ...more });

describe("connecting a Bing Webmaster Tools key", () => {
	it("tests it, seals it, never says it back, and reads it at once", async () => {
		const bing = fakeBing(() => verified(SITE));
		const t = await setup(bing.fetch);
		const made = await t.call("POST", "/v0/bing_webmaster", ADMIN, connect());
		expect(made.status).toBe(201);
		const connection = made.body.connection as Json;
		expect(connection).toMatchObject({
			id: expect.stringMatching(/^bwc_/),
			sites: [],
			read_sites: [SITE],
			status: "active",
			credential: { kind: "api_key", hint: `…${KEY.slice(-4)}` },
		});
		expect(made.body.test).toEqual({ ok: true, sites: [SITE] });
		expect(bing.asked).toHaveLength(1);
		for (const text of [
			made.text,
			(await t.call("GET", "/v0/bing_webmaster", ADMIN)).text,
			(await t.call("GET", `/v0/bing_webmaster/${connection.id}`, ADMIN)).text,
		]) {
			expect(text).not.toContain(KEY);
		}
		const sealed = t.bings.state.sealed(String(connection.id)) as string;
		expect(
			await t.box.open<BingCredential>(sealed, bingSealedFor("shop", String(connection.id))),
		).toEqual({ api_key: KEY });
		await expect(
			t.box.open(sealed, bingSealedFor("other", String(connection.id))),
		).rejects.toThrow();
		expect(t.started).toEqual([
			{
				project: "shop",
				account: connection.id,
				run: expect.stringMatching(/^bwr_/),
				source: "bing_webmaster",
			},
		]);
	});

	it("refuses a key Bing calls invalid, saying where to make one, the key never said", async () => {
		const bing = fakeBing(() => ({
			status: 400,
			body: { ErrorCode: 3, Message: "InvalidApiKey" },
		}));
		const t = await setup(bing.fetch);
		const refused = await t.call("POST", "/v0/bing_webmaster", ADMIN, connect());
		expect(refused).toMatchObject({
			status: 400,
			body: { code: "api_key_invalid", attr: "credentials" },
		});
		expect(String(refused.body.detail)).toContain("API Key");
		expect(refused.text).not.toContain(KEY);
		expect(t.bings.state.connections()).toEqual([]);
	});

	it("refuses a site the account has not verified, and keeps an account with none needing setup", async () => {
		let sites = verified(SITE);
		const t = await setup(fakeBing(() => sites).fetch);
		const other = await t.call(
			"POST",
			"/v0/bing_webmaster",
			ADMIN,
			connect({ sites: ["https://other.example.org/"] }),
		);
		expect(other).toMatchObject({
			status: 400,
			body: { code: "site_not_verified", attr: "sites" },
		});
		sites = { body: { d: [] } };
		const none = await t.call("POST", "/v0/bing_webmaster", ADMIN, connect());
		expect(none.status).toBe(201);
		expect(none.body.connection).toMatchObject({
			status: "needs_setup",
			setup: { code: "no_verified_sites" },
		});
		expect(t.started).toEqual([]);
	});

	it("reads a bare host as its verified site, and one site by one connection", async () => {
		const t = await setup(fakeBing(() => verified(SITE)).fetch);
		const made = await t.call(
			"POST",
			"/v0/bing_webmaster",
			ADMIN,
			connect({ sites: ["example.com"] }),
		);
		expect(made.body.connection).toMatchObject({ read_sites: [SITE] });
		const again = await t.call("POST", "/v0/bing_webmaster", ADMIN, connect());
		expect(again.status).toBe(409);
	});

	it("is a person's to connect: refused the agent template and a reader", async () => {
		const t = await setup(fakeBing(() => verified(SITE)).fetch);
		const agent = await t.issue(["agent", "project:write"]);
		expect(await t.call("POST", "/v0/bing_webmaster", agent, connect())).toMatchObject({
			status: 403,
			body: { code: "agent_bing_webmaster" },
		});
		const reader = await t.issue(["project:read"]);
		expect((await t.call("POST", "/v0/bing_webmaster", reader, connect())).body).toMatchObject({
			code: "missing_scope",
		});
		expect((await t.call("GET", "/v0/bing_webmaster", reader)).status).toBe(200);
	});

	it("reads again by hand once one is done, tests again, and disconnects with its tables kept", async () => {
		const t = await setup(fakeBing(() => verified(SITE)).fetch);
		const id = String(
			((await t.call("POST", "/v0/bing_webmaster", ADMIN, connect())).body.connection as Json).id,
		);
		expect((await t.call("POST", `/v0/bing_webmaster/${id}/sync`, ADMIN)).body).toMatchObject({
			code: "sync_running",
		});
		t.bings.finishRun(t.started[0]?.run ?? "", {
			status: "completed",
			rows: { bing_query_stats: 1 },
			requests: 5,
			sites: [SITE],
			through: { [SITE]: "2026-12-12" },
		});
		t.bings.tablesMade(["query_stats", "crawl_issues"]);
		const sync = await t.call("POST", `/v0/bing_webmaster/${id}/sync`, ADMIN);
		expect(sync).toMatchObject({ status: 202, body: { run: { trigger: "manual" } } });
		const tested = await t.call("POST", `/v0/bing_webmaster/${id}/test`, ADMIN);
		expect(tested.body.test).toEqual({ ok: true, sites: [SITE] });
		const schema = await t.call("GET", "/v0/schema", ADMIN);
		expect(schema.text).toContain("bing_query_stats");
		expect(schema.text).toContain("bing_crawl_issues");
		expect(schema.text).not.toContain("bing_page_stats");
		expect((await t.call("DELETE", `/v0/bing_webmaster/${id}`, ADMIN)).status).toBe(200);
		expect((await t.call("GET", `/v0/bing_webmaster/${id}`, ADMIN)).status).toBe(404);
		expect((await t.call("GET", "/v0/schema", ADMIN)).text).toContain("bing_query_stats");
	});
});

// ---- bing_performance ---------------------------------------------------------------

const stat = (
	date: string,
	key: string,
	clicks: number,
	impressions: number,
	position: number,
) => ({
	site_url: SITE,
	date,
	query: key,
	impressions,
	clicks,
	avg_click_position: position,
	avg_impression_position: position,
});

const TABLES: Partial<Record<BingTableKind, Rows>> = {
	query_stats: [
		// Weighted: (2 × 100 + 10 × 300) / 400 = 8; a plain average would say 6.
		stat("2026-12-05", "acme shoes", 10, 100, 2),
		stat("2026-12-12", "acme boots", 5, 300, 10),
		// Before the days asked, and another site's.
		stat("2026-10-01", "acme shoes", 99, 999, 1),
		{ ...stat("2026-12-12", "acme shoes", 99, 999, 1), site_url: "https://other.example/" },
	],
	page_stats: [
		{
			site_url: SITE,
			date: "2026-12-12",
			page: "https://example.com/shoes",
			impressions: 50,
			clicks: 5,
			avg_click_position: 3,
			avg_impression_position: 3,
		},
	],
};

const sqlValue = (value: unknown) =>
	typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

const valuesOf = (rows: Rows) => {
	const columns = Object.keys(rows[0] ?? {});
	return `(SELECT * FROM (VALUES ${rows.map((row) => `(${columns.map((c) => sqlValue(row[c])).join(", ")})`).join(", ")}) AS t(${columns.join(", ")}))`;
};

function duckEngine() {
	const engine: QueryEngine = {
		run: async (plan: QueryPlan) => {
			let sql = plan.sql;
			for (const [kind, rows] of Object.entries(TABLES)) {
				sql = sql.replaceAll(
					`warehouse.${bingTableName("shop", kind as BingTableKind)}`,
					valuesOf(rows as Rows),
				);
			}
			return { rows: duckRows(sql) };
		},
	};
	return engine;
}

describe.skipIf(!hasDuckDb())("bing_performance, asked of the tables", () => {
	async function connected(read = true) {
		const t = await setup(fakeBing(() => verified(SITE)).fetch, { engine: duckEngine() });
		const id = String(
			((await t.call("POST", "/v0/bing_webmaster", ADMIN, connect())).body.connection as Json).id,
		);
		if (read) {
			t.bings.finishRun(t.started[0]?.run ?? "", {
				status: "completed",
				rows: {},
				requests: 5,
				sites: [SITE],
				through: { [SITE]: "2026-12-12" },
			});
			t.bings.tablesMade(["query_stats", "page_stats"]);
		}
		const reader = await t.issue(["query:read"]);
		const ask = (question: Json) =>
			t.call("POST", "/v0/query", reader, { kind: "bing_performance", ...question });
		return { t, id, ask };
	}

	it("says when nothing is connected, and when a key is connected and not read yet", async () => {
		const t = await setup(fakeBing(() => verified(SITE)).fetch, { engine: duckEngine() });
		const reader = await t.issue(["query:read"]);
		const none = await t.call("POST", "/v0/query", reader, { kind: "bing_performance" });
		expect(none.body.results).toMatchObject({ status: "not_connected", rows: [] });
		const { ask } = await connected(false);
		expect((await ask({})).body.results).toMatchObject({ status: "not_read", site: SITE });
	});

	it("answers by query, Bing's position weighted by impressions, the days ending on Bing's last", async () => {
		const { ask } = await connected();
		const answer = await ask({ window: { from: "-28d" } });
		expect(answer.status).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			site: SITE,
			sites: [SITE],
			dimension: "query",
			last_day: "2026-12-12",
			days: { from: "2026-11-15", to: "2026-12-12" },
			table: "bing_query_stats",
			totals: { clicks: 15, impressions: 400, position: 8 },
		});
		expect(results.rows).toEqual([
			{ key: "acme shoes", clicks: 10, impressions: 100, ctr: 0.1, position: 2 },
			{ key: "acme boots", clicks: 5, impressions: 300, ctr: 5 / 300, position: 10 },
		]);
		const searched = await ask({ search: "BOOTS" });
		expect((searched.body.results as { rows: Json[] }).rows.map((row) => row.key)).toEqual([
			"acme boots",
		]);
	});

	it("answers by page and by day, refuses a site not read, and is never saved", async () => {
		const { ask } = await connected();
		const pages = (await ask({ dimension: "page" })).body.results as Json;
		expect(pages).toMatchObject({
			table: "bing_page_stats",
			rows: [{ key: "https://example.com/shoes", clicks: 5, impressions: 50, position: 3 }],
		});
		const days = (await ask({ dimension: "date" })).body.results as { rows: Json[] };
		expect(days.rows.map((row) => row.key)).toEqual(["2026-12-12", "2026-12-05"]);
		const other = await ask({ site: "https://other.example/" });
		expect(other).toMatchObject({ status: 400, body: { attr: "site" } });
		// An insight's alert or a dashboard asks no saved one.
		await expect(askSaved(ENV, { now: () => NOW }, { kind: "bing_performance" })).rejects.toThrow(
			"`bing_performance` is asked, never saved",
		);
	});
});
