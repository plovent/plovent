// Ad accounts (API.md §5.64, the internal plan's F4), through the API:
// connected with the customer's own credential, tested with the cheapest read
// and its setup problem said as what to do, sealed with ENCRYPTION_KEY bound
// to the project and the account and never said back, read at once and daily,
// a person's to connect (`project:write`, never the agent template whatever it
// holds), its tables in SQL's schema, and its spend joined to the sessions its
// ads sent. The account's object is the real one over `node:sqlite`; the
// platforms are stand-ins.

import { randomBytes } from "node:crypto";
import { secretBox } from "@plovent/secrets";
import {
	type AdCredential,
	AdAccounts,
	type AdReadParams,
	adSealedFor,
	adTableName,
} from "@plovent/warehouse/ads";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	fakeFetch,
	fakeGoogle,
	googleAccountRows,
	googleError,
	serviceAccount,
} from "../../warehouse/src/ads/fakes.fixture.ts";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import { type ApiEnv, handleApi } from "./api.ts";
import type { AdsDeps, AdsStore } from "./ads.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-11-18T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };

/** The object's work, asked as its stub is: what `objectAds` answers in a deployment. */
function storeOf(accounts: AdAccounts): AdsStore {
	return {
		list: async () => accounts.state.accounts(),
		get: async (id) => accounts.state.account(id),
		byPlatformId: async (platform, id) => accounts.state.byPlatformId(platform, id),
		sealed: async (id) => accounts.state.sealed(id),
		runs: async (id, limit) => accounts.state.runs(id, limit),
		operationsUsed: async (project, day) => accounts.state.operationsUsed(project, day),
		tables: async () => [...accounts.state.tablesMade()],
		connect: async (input, sealed, test) => accounts.connect(input, sealed, test),
		recordTest: async (id, test) => accounts.recordTest(id, test),
		update: async (id, change, sealed) => accounts.update(id, change, sealed),
		remove: async (id, by) => accounts.remove(id, by),
		syncNow: async (id, by) => accounts.syncNow(id, by),
	} as AdsStore;
}

async function setup(
	platformFetch: AdsDeps["fetch"],
	options: { boxed?: boolean; engine?: QueryEngine } = {},
) {
	const tokens = new MemoryTokenStore();
	const box = options.boxed === false ? null : await secretBox(randomBytes(32).toString("base64"));
	const started: AdReadParams[] = [];
	let n = 0;
	const accounts = new AdAccounts(
		nodeSql(),
		"shop",
		{ start: async (params) => void started.push(params) },
		() => NOW,
		() => `0000000${++n}`,
	);
	const ads: AdsDeps = {
		store: storeOf(accounts),
		box,
		fetch: platformFetch,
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
			{ tokens, now: () => NOW, ads, ...(options.engine ? { engine: options.engine } : {}) },
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes })).body.token as string;
	return { accounts, started, call, issue, box };
}

const googleBody = async (key?: Awaited<ReturnType<typeof serviceAccount>>["key"]) => ({
	platform: "google",
	account_id: "123-456-7890",
	credentials: { service_account: JSON.stringify(key ?? (await serviceAccount()).key) },
});

describe("connecting an ad account", () => {
	it("tests it, seals its credential to the project and the account, never says it back, and reads it at once", async () => {
		const google = fakeGoogle(googleAccountRows());
		const t = await setup(google.fetch);
		const { key } = await serviceAccount();
		const made = await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody(key));
		expect(made.status).toBe(201);
		const account = made.body.account as Json;
		expect(account).toMatchObject({
			platform: "google",
			account_id: "1234567890",
			name: "Acme",
			currency: "USD",
			status: "active",
			credential: { kind: "service_account", hint: key.client_email, cloud_project: "acme-ads" },
		});
		expect(made.body.test).toMatchObject({ ok: true });
		// The test was one GAQL query, the token asked of Google's own endpoint.
		expect(google.requests.map((r) => new URL(r.url).host)).toEqual([
			"oauth2.googleapis.com",
			"googleads.googleapis.com",
		]);
		// Never said back, here or anywhere it is read.
		for (const text of [
			made.text,
			(await t.call("GET", "/v0/ad_accounts", ADMIN)).text,
			(await t.call("GET", `/v0/ad_accounts/${account.id}`, ADMIN)).text,
		]) {
			expect(text).not.toContain("PRIVATE KEY");
			expect(text).not.toContain(key.private_key.slice(40, 80));
		}
		// Sealed to this project and this account: it opens there, and nowhere else.
		const sealed = t.accounts.state.sealed(String(account.id)) as string;
		expect(sealed.startsWith("v1.")).toBe(true);
		const opened = await t.box?.open<AdCredential>(sealed, adSealedFor("shop", String(account.id)));
		expect(opened).toMatchObject({
			platform: "google",
			service_account: { client_email: key.client_email },
		});
		await expect(t.box?.open(sealed, adSealedFor("other", String(account.id)))).rejects.toThrow();
		expect(t.started).toEqual([
			{ project: "shop", account: account.id, run: expect.stringMatching(/^adr_/) },
		]);
	});

	it("keeps one that cannot be read yet, needing setup, with exactly what to do", async () => {
		const google = fakeGoogle({}, () =>
			googleError(403, "authorizationError", "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION"),
		);
		const t = await setup(google.fetch);
		const made = await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody());
		expect(made.status).toBe(201);
		expect(made.body.account).toMatchObject({
			status: "needs_setup",
			setup: { code: "cloud_project_not_approved" },
		});
		expect((made.body.test as Json).problem).toMatchObject({
			fix: expect.stringMatching(/Apply for Explorer access/),
		});
		expect(t.started).toEqual([]);
	});

	it("refuses the same account twice, a credential of another platform's kind, and a bad id", async () => {
		const t = await setup(fakeGoogle(googleAccountRows()).fetch);
		expect((await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody())).status).toBe(201);
		expect((await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody())).status).toBe(409);
		const wrong = await t.call("POST", "/v0/ad_accounts", ADMIN, {
			platform: "google",
			account_id: "1234567890",
			credentials: { access_token: "EAAB123456789" },
		});
		expect(wrong.body).toMatchObject({ code: "invalid_credentials" });
		const id = await t.call("POST", "/v0/ad_accounts", ADMIN, {
			...(await googleBody()),
			account_id: "12",
		});
		expect(id.body).toMatchObject({ code: "invalid_value", attr: "account_id" });
	});

	it("is a person's: `project:write`, never the agent template, whatever was added to it", async () => {
		const t = await setup(fakeGoogle(googleAccountRows()).fetch);
		const reader = await t.issue(["project:read", "query:read"]);
		expect(
			(await t.call("POST", "/v0/ad_accounts", reader, await googleBody())).body,
		).toMatchObject({ code: "missing_scope" });
		expect((await t.call("GET", "/v0/ad_accounts", reader)).status).toBe(200);
		const agent = await t.issue(["agent", "project:write"]);
		const refused = await t.call("POST", "/v0/ad_accounts", agent, await googleBody());
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_ad_accounts" });
		const writer = await t.issue(["project:write"]);
		expect((await t.call("POST", "/v0/ad_accounts", writer, await googleBody())).status).toBe(201);
	});

	it("says it is not set up without the key credentials are sealed with", async () => {
		const t = await setup(fakeGoogle(googleAccountRows()).fetch, { boxed: false });
		const made = await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody());
		expect(made.status).toBe(404);
		expect(made.body).toMatchObject({
			code: "not_configured",
			detail: expect.stringMatching(/ENCRYPTION_KEY/),
		});
	});
});

describe("an account once connected", () => {
	it("is tested again, read now once at a time, changed with a credential tested, and removed with its rows", async () => {
		let denied = true;
		const google = fakeGoogle(googleAccountRows(), () =>
			denied ? googleError(403, "authorizationError", "USER_PERMISSION_DENIED") : null,
		);
		const t = await setup(google.fetch);
		const account = (await t.call("POST", "/v0/ad_accounts", ADMIN, await googleBody())).body
			.account as Json;
		expect(account.status).toBe("needs_setup");
		denied = false;
		const tested = await t.call("POST", `/v0/ad_accounts/${account.id}/test`, ADMIN);
		expect(tested.body).toMatchObject({
			test: { ok: true },
			account: { status: "active", setup: null },
		});
		const synced = await t.call("POST", `/v0/ad_accounts/${account.id}/sync`, ADMIN);
		expect(synced.status).toBe(202);
		const again = await t.call("POST", `/v0/ad_accounts/${account.id}/sync`, ADMIN);
		expect(again).toMatchObject({ status: 409, body: { code: "sync_running" } });
		const detail = await t.call("GET", `/v0/ad_accounts/${account.id}`, ADMIN);
		expect(detail.body.operations).toEqual({ day: "2026-11-18", used: 2 + 11, limit: 1440 });
		expect((detail.body.runs as Json[])[0]).toMatchObject({ trigger: "manual", status: "running" });

		const before = t.accounts.state.sealed(String(account.id));
		const { key } = await serviceAccount();
		const changed = await t.call("PATCH", `/v0/ad_accounts/${account.id}`, ADMIN, {
			credentials: { service_account: key },
			settings: { lookback_days: 14 },
		});
		expect(changed.body).toMatchObject({
			account: { credential: { hint: key.client_email }, settings: { lookback_days: 14 } },
			test: { ok: true },
		});
		expect(t.accounts.state.sealed(String(account.id))).not.toBe(before);
		expect(
			(
				await t.call("PATCH", `/v0/ad_accounts/${account.id}`, ADMIN, {
					settings: { lookback_days: 31 },
				})
			).status,
		).toBe(400);

		const removed = await t.call("DELETE", `/v0/ad_accounts/${account.id}`, ADMIN);
		expect(removed).toMatchObject({ status: 202, body: { account: { status: "removing" } } });
		// Its read still runs: the purge waits for it, so none of that read's rows is left.
		const read = t.started.at(-1);
		expect(read).not.toHaveProperty("purge");
		await t.accounts.finishRun(
			String(read?.run),
			{ status: "completed", rows: {}, requests: 11 },
			null,
		);
		expect(t.started.at(-1)).toMatchObject({ purge: true });
		expect(t.accounts.state.account(String(account.id))).toMatchObject({ status: "removing" });
	});

	it("names its tables in SQL's schema once a read made them", async () => {
		const t = await setup(fakeGoogle(googleAccountRows()).fetch);
		t.accounts.tablesMade(["metrics", "assets"]);
		const listed = await t.call("GET", "/v0/ad_accounts", ADMIN);
		expect((listed.body.tables as Json[]).map((one) => one.name)).toEqual([
			"ad_assets",
			"ad_metrics",
		]);
		const schema = await t.call("GET", "/v0/schema", ADMIN);
		expect(schema.text).toContain("ad_metrics");
		expect(schema.text).toContain("day_key");
		expect(schema.text).not.toContain("ad_keywords");
	});
});

describe("spend against the sessions it sent", () => {
	it("joins each ad group's spend to the sessions its ads sent, by the platforms' days", async () => {
		const asked: string[] = [];
		const engine: QueryEngine = {
			run: async (plan: QueryPlan) => {
				asked.push(plan.sql);
				if (plan.sql.includes(adTableName("shop", "metrics"))) {
					return {
						rows: [
							{
								platform: "google",
								campaign_id: "11",
								ad_group_id: "111",
								currency: "USD",
								impressions: 1000,
								clicks: 50,
								cost: 40,
								platform_conversions: 2,
								platform_conversions_value: 100,
							},
						],
					};
				}
				return {
					rows: [
						{
							platform: "google",
							campaign_id: "11",
							ad_group_id: "111",
							ad_id: null,
							sessions: 20,
							conversions: 4,
							revenue: 200,
						},
						{
							platform: "meta",
							campaign_id: "c1",
							ad_group_id: "s1",
							ad_id: "a1",
							sessions: 3,
							conversions: 0,
							revenue: 0,
						},
					],
				};
			},
		};
		const t = await setup(fakeFetch(() => ({ body: {} })).fetch, { engine });
		t.accounts.tablesMade(["metrics"]);
		const reader = await t.issue(["query:read"]);
		const answer = await t.call("POST", "/v0/ad_accounts/performance", reader, {
			date_from: "2026-11-11T00:00:00Z",
			date_to: "2026-11-18T00:00:00Z",
			conversion_goal: { event: "purchase" },
		});
		expect(answer.status).toBe(200);
		expect(answer.body.results).toMatchObject({
			level: "ad_group",
			goal: { event: "purchase", source: "question" },
			from: "2026-11-11",
			to: "2026-11-17",
			spend_read: true,
		});
		const rows = (answer.body.results as Json).rows as Json[];
		expect(rows[0]).toMatchObject({
			ad_group_id: "111",
			cost: 40,
			sessions: 20,
			conversions: 4,
			cost_per_conversion: 10,
			roas: 5,
			sessions_per_click: 0.4,
		});
		expect(rows[1]).toMatchObject({ platform: "meta", cost: 0, sessions: 3, roas: null });
		expect(asked.find((sql) => sql.includes("ads_metrics"))).toContain(
			"date >= '2026-11-11' AND date <= '2026-11-17'",
		);
		const meta = await t.call("POST", "/v0/ad_accounts/performance", reader, {
			platform: "meta",
			level: "campaign",
		});
		expect(((meta.body.results as Json).rows as Json[]).map((row) => row.platform)).toEqual([
			"meta",
		]);
	});
});
