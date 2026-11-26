/**
 * An ad account's read end to end, as its Workflow runs it: the account's
 * object over `node:sqlite`, the platforms stood in for, the tables written
 * to an in-memory Iceberg catalog and read back by DuckDB with their deletes
 * applied. A read made twice leaves what one leaves; a headline taken out
 * and a day emptied are gone; a rate limit is slept through, a day's quota
 * and a setup problem end the run as what they are; Meta's insights job is
 * polled with the Workflow asleep; a removal deletes every row it had.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import type { Sql } from "../store.ts";
import {
	type Answer,
	fakeFetch,
	fakeGoogle,
	googleAccountRows,
	googleError,
	serviceAccount,
} from "./fakes.fixture.ts";
import { META_BLOCK_MS } from "./meta.ts";
import { AdAccounts } from "./object.ts";
import { type AdReadDeps, type AdSteps, runAdRead } from "./read.ts";
import { adTableName } from "./tables.ts";
import { replaceAccountRows } from "./write.ts";
import {
	type AdCredential,
	type AdReadParams,
	DEFAULT_GOOGLE_DAILY_OPERATIONS,
	DEFAULT_LOOKBACK_DAYS,
	DEFAULT_META_CONVERSION_ACTIONS,
} from "./types.ts";

const work = mkdtempSync(join(tmpdir(), "ads-read-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A Workflow's steps: each kept once by its name, its sleeps recorded. */
function steps() {
	const kept = new Map<string, unknown>();
	const slept: Array<[string, number]> = [];
	const ran: string[] = [];
	const s: AdSteps = {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			ran.push(name);
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async (name, ms) => void slept.push([name, ms]),
	};
	return { steps: s, slept, ran };
}

const NOW = Date.parse("2026-11-18T06:30:00Z");

async function setup(platform: "google" | "meta" = "google") {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: AdReadParams[] = [];
	let now = NOW;
	let n = 0;
	const accounts = new AdAccounts(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
		() => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	);
	const { key } = await serviceAccount();
	const credential: AdCredential =
		platform === "google" ? { platform, service_account: key } : { platform, access_token: "EAAB" };
	const account = await accounts.connect(
		{
			platform,
			account_id: platform === "google" ? "1234567890" : "42",
			login_customer_id: null,
			credential:
				platform === "google"
					? { kind: "service_account", hint: key.client_email, cloud_project: "acme-ads" }
					: { kind: "system_user_token", hint: "…EAAB" },
			settings: {
				lookback_days: DEFAULT_LOOKBACK_DAYS,
				backfill_days: 3,
				meta_conversion_actions: DEFAULT_META_CONVERSION_ACTIONS,
				google_daily_operations: DEFAULT_GOOGLE_DAILY_OPERATIONS,
			},
			by: "admin",
		},
		"v1.sealed",
		{
			ok: true,
			account: { name: "Acme", currency: "USD", time_zone: "America/New_York" },
			requests: 1,
			notes: [],
		},
	);
	const deps = (fetcher: AdReadDeps["fetch"]): AdReadDeps => ({
		object: {
			startRun: async (run) => accounts.startRun(run),
			finishRun: async (run, outcome, read) => accounts.finishRun(run, outcome, read ?? null),
			tablesMade: async (kinds) => accounts.tablesMade(kinds),
		},
		credential: async () => credential,
		fetch: fetcher,
		now: () => now,
		wait: async () => {},
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
	});
	const table = (kind: Parameters<typeof adTableName>[1], columns: string, order: string) => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			adTableName("proj-1", kind),
		);
		return root ? duckRows(`SELECT ${columns} FROM ${scanSql(root)} ORDER BY ${order}`) : [];
	};
	return {
		accounts,
		account,
		started,
		deps,
		table,
		setNow: (iso: string) => (now = Date.parse(iso)),
		memory,
	};
}

describe("an account connected with a passing test", () => {
	it("is read at once over its backfill, its runs's id the Workflow's", async () => {
		const { started, accounts, account } = await setup();
		expect(started).toHaveLength(1);
		const run = accounts.state.run(started[0]?.run ?? "");
		expect(run).toMatchObject({
			trigger: "daily",
			from: "2026-11-16",
			to: "2026-11-18",
			status: "running",
			reserved: true,
		});
		expect(account.next_read_at).toBeGreaterThan(NOW);
		expect(accounts.state.operationsUsed("acme-ads", "2026-11-18")).toBe(1 + 11);
	});
});

describe.skipIf(!hasIceberg)("a Google read, into the tables", () => {
	it("writes every table, the rows DuckDB reads; read again, the same rows; a headline gone, gone", async () => {
		const p = await setup();
		const google = fakeGoogle(googleAccountRows({ headlines: 3 }));
		const first = steps();
		await runAdRead(first.steps, p.deps(google.fetch), p.started[0] as AdReadParams);
		expect(first.ran).toEqual([
			"start",
			"account",
			"objects",
			"keywords",
			"search terms",
			"metrics",
			"finish",
		]);
		// Eleven operations, one a query, beside five token requests.
		expect(google.requests.filter((r) => r.url.includes("searchStream"))).toHaveLength(11);
		const run = p.accounts.state.run(p.started[0]?.run ?? "");
		expect(run).toMatchObject({ status: "completed", requests: 11 });
		expect(run?.rows).toMatchObject({
			campaigns: 2,
			groups: 2,
			ads: 1,
			assets: 6,
			keywords: 1,
			search_terms: 2,
			metrics: 3,
		});
		expect(p.accounts.state.account(p.account.id)).toMatchObject({
			status: "active",
			backfilled: true,
			last_read_day: "2026-11-18",
			name: "Acme",
		});
		expect([...p.accounts.state.tablesMade()].sort()).toEqual([
			"ads",
			"assets",
			"campaigns",
			"groups",
			"keywords",
			"metrics",
			"search_terms",
		]);
		// What the account used, set right against what it reserved.
		expect(p.accounts.state.operationsUsed("acme-ads", "2026-11-18")).toBe(1 + 11);

		const headlines = () =>
			p
				.table("assets", "field, position, text", "field, position")
				.filter((r) => r.field === "headline");
		expect(headlines().map((r) => r.text)).toEqual(["Headline 1", "Headline 2", "Headline 3"]);
		const metrics = p.table(
			"metrics",
			"date, level, ad_group_id, cost, day_key",
			"level, ad_group_id",
		);
		expect(metrics).toEqual([
			{
				date: "2026-11-17",
				level: "ad_group",
				ad_group_id: "111",
				cost: 25,
				day_key: "google:1234567890:2026-11-17",
			},
			{
				date: "2026-11-17",
				level: "asset_group",
				ad_group_id: "121",
				cost: 10,
				day_key: "google:1234567890:2026-11-17",
			},
			{
				date: "2026-11-17",
				level: "campaign",
				ad_group_id: null,
				cost: 2.5,
				day_key: "google:1234567890:2026-11-17",
			},
		]);

		// A part's step retried after its commit: nothing committed again.
		const target = p.deps(google.fetch).target();
		const commits = [...p.memory.commits.values()].reduce((a, b) => a + b, 0);
		const retried = await replaceAccountRows(
			target,
			"metrics",
			{ platform: "google", account_id: "1234567890", days: ["2026-11-17"] },
			[{ date: "2026-11-17", level: "ad_group", cost: 999 }],
			`ads:${p.started[0]?.run}:metrics`,
		);
		expect(retried.committed).toBe(false);
		expect([...p.memory.commits.values()].reduce((a, b) => a + b, 0)).toBe(commits);
		// Nor is its committed file written over.
		expect(p.table("metrics", "cost", "cost")).toEqual([{ cost: 2.5 }, { cost: 10 }, { cost: 25 }]);
		// A second read the next day, an ad now with two headlines and the 17th's spend revised.
		p.setNow("2026-11-19T06:30:00Z");
		await p.accounts.startDue();
		const second = p.started[1] as AdReadParams;
		expect(p.accounts.state.run(second.run)).toMatchObject({
			from: "2026-11-13",
			to: "2026-11-19",
		});
		const revised = googleAccountRows({ headlines: 2 });
		for (const row of [...(revised.ad_group ?? []), ...(revised.campaign ?? []).slice(0, 1)])
			(row.metrics as Record<string, unknown>).costMicros = "30000000";
		await runAdRead(steps().steps, p.deps(fakeGoogle(revised).fetch), second);
		expect(headlines().map((r) => r.text)).toEqual(["Headline 1", "Headline 2"]);
		const after = p.table("metrics", "level, cost", "level");
		expect(after.find((r) => r.level === "ad_group")?.cost).toBe(30);
		expect(after).toHaveLength(3);
		// Read once more, as it was: the rows are what one read leaves.
		const third = await p.accounts.syncNow(p.account.id, "admin");
		await runAdRead(steps().steps, p.deps(fakeGoogle(revised).fetch), {
			project: "proj-1",
			account: p.account.id,
			run: (third as { id: string }).id,
		});
		expect(p.table("metrics", "level, cost", "level")).toEqual(after);
		expect(p.table("campaigns", "campaign_id, channel, currency", "campaign_id")).toEqual([
			{ campaign_id: "11", channel: "SEARCH", currency: "USD" },
			{ campaign_id: "12", channel: "PERFORMANCE_MAX", currency: "USD" },
		]);
	});

	it("empties a day that now has no rows, and a removal deletes every row of the account", async () => {
		const p = await setup();
		await runAdRead(
			steps().steps,
			p.deps(fakeGoogle(googleAccountRows()).fetch),
			p.started[0] as AdReadParams,
		);
		expect(p.table("search_terms", "search_term", "search_term")).toHaveLength(2);
		const run = await p.accounts.syncNow(p.account.id, "admin");
		const quiet = googleAccountRows();
		quiet.search_term_view = [];
		quiet.campaign_search_term_view = [];
		await runAdRead(steps().steps, p.deps(fakeGoogle(quiet).fetch), {
			project: "proj-1",
			account: p.account.id,
			run: (run as { id: string }).id,
		});
		expect(p.table("search_terms", "search_term", "search_term")).toEqual([]);

		await p.accounts.remove(p.account.id, "admin");
		const purge = p.started.at(-1) as AdReadParams;
		expect(purge.purge).toBe(true);
		await runAdRead(steps().steps, p.deps(fakeFetch(() => ({ body: {} })).fetch), purge);
		for (const kind of ["campaigns", "groups", "ads", "assets", "keywords", "metrics"] as const) {
			expect(p.table(kind, "platform", "platform"), kind).toEqual([]);
		}
		expect(p.accounts.state.account(p.account.id)).toBeNull();
	});
});

describe.skipIf(!hasIceberg)("an account removed", () => {
	const KINDS = ["campaigns", "groups", "ads", "assets", "keywords", "metrics"] as const;

	it("waits for a read still running, then deletes what it wrote too", async () => {
		const p = await setup();
		const read = p.started[0] as AdReadParams;
		const google = fakeGoogle(googleAccountRows());
		const empty = p.deps(fakeFetch(() => ({ body: {} })).fetch);
		// Removed while its first read runs, past its start: a purge started then runs at once, as
		// it may, before the read's writes.
		let removed = false;
		let purgeNow: AdReadParams | undefined;
		const during: AdReadDeps["fetch"] = async (input, init) => {
			if (!removed) {
				removed = true;
				await p.accounts.remove(p.account.id, "admin");
				purgeNow = p.started.find((one) => one.purge);
				if (purgeNow) await runAdRead(steps().steps, empty, purgeNow);
			}
			return google.fetch(input, init);
		};
		await runAdRead(steps().steps, p.deps(during), read);
		expect(removed).toBe(true);
		const purge = p.started.find((one) => one.purge && one !== purgeNow);
		if (purge) await runAdRead(steps().steps, empty, purge);
		for (const kind of KINDS) expect(p.table(kind, "platform", "platform"), kind).toEqual([]);
		expect(p.accounts.state.account(p.account.id)).toBeNull();
	});

	it("deletes every day it read, its backfill since lowered and its runs let go", async () => {
		const p = await setup();
		await runAdRead(
			steps().steps,
			p.deps(fakeGoogle(googleAccountRows({ day: "2026-11-16" })).fetch),
			p.started[0] as AdReadParams,
		);
		expect(p.table("metrics", "platform", "platform").length).toBeGreaterThan(0);
		p.accounts.update(p.account.id, { settings: { backfill_days: 1 } });
		// Its runs since let go, as the newest 60 alone are kept: the account's own record says.
		(p.accounts.state as unknown as { sql: Sql }).sql.exec("DELETE FROM ad_runs");
		await p.accounts.remove(p.account.id, "admin");
		const purge = p.started.at(-1) as AdReadParams;
		expect(purge.purge).toBe(true);
		await runAdRead(steps().steps, p.deps(fakeFetch(() => ({ body: {} })).fetch), purge);
		for (const kind of KINDS) expect(p.table(kind, "platform", "platform"), kind).toEqual([]);
	});
});

describe("a read refused", () => {
	it("sleeps through a minute's rate limit, as long as it says, and carries on", async () => {
		const p = await setup();
		let limited = 2;
		const google = fakeGoogle(googleAccountRows(), (_request, query) =>
			query.includes("FROM ad_group_criterion") && limited-- > 0
				? googleError(429, "quotaError", "RESOURCE_TEMPORARILY_EXHAUSTED")
				: null,
		);
		const s = steps();
		await runAdRead(
			s.steps,
			{ ...p.deps(google.fetch), target: () => fakeTarget() },
			p.started[0] as AdReadParams,
		);
		expect(s.slept).toEqual([
			["keywords wait 1", 60_000],
			["keywords wait 2", 60_000],
		]);
		expect(s.ran).toContain("keywords #3");
		expect(p.accounts.state.run(p.started[0]?.run ?? "")?.status).toBe("completed");
	});

	it("ends deferred to tomorrow where the day's quota is used, and failed with what to do for a setup problem", async () => {
		const quota = await setup();
		const used = fakeGoogle(googleAccountRows(), (_r, q) =>
			q.includes("FROM campaign ") || q.includes("FROM campaign WHERE")
				? googleError(429, "quotaError", "RESOURCE_EXHAUSTED")
				: null,
		);
		const s = steps();
		await runAdRead(
			s.steps,
			{ ...quota.deps(used.fetch), target: () => fakeTarget() },
			quota.started[0] as AdReadParams,
		);
		expect(s.slept).toEqual([]);
		const deferred = quota.accounts.state.run(quota.started[0]?.run ?? "");
		expect(deferred).toMatchObject({
			status: "deferred",
			error: { code: "daily_quota_exhausted" },
		});
		expect(quota.accounts.state.account(quota.account.id)?.next_read_at).toBe(
			Date.parse("2026-11-19T05:00:00Z") + readMinuteOf(quota.account.id),
		);

		const setupFail = await setup();
		const denied = fakeGoogle({}, () =>
			googleError(403, "authorizationError", "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION"),
		);
		await runAdRead(
			steps().steps,
			{ ...setupFail.deps(denied.fetch), target: () => fakeTarget() },
			setupFail.started[0] as AdReadParams,
		);
		expect(setupFail.accounts.state.run(setupFail.started[0]?.run ?? "")).toMatchObject({
			status: "failed",
			error: { code: "cloud_project_not_approved" },
		});
		expect(setupFail.accounts.state.account(setupFail.account.id)).toMatchObject({
			status: "needs_setup",
			setup: { code: "cloud_project_not_approved" },
		});
		// One failed operation counted, the rest of the reservation given back.
		expect(setupFail.accounts.state.operationsUsed("acme-ads", "2026-11-18")).toBe(1 + 1);
	});
});

describe("a Meta read", () => {
	it("starts one insights job, polls it with the Workflow asleep, and reads its pages", async () => {
		const p = await setup("meta");
		let polls = 0;
		const meta = fakeFetch((request): Answer => {
			const url = new URL(request.url);
			if (request.method === "POST") return { body: { report_run_id: "6000" } };
			if (url.pathname.endsWith("/6000")) {
				polls++;
				return {
					body: {
						async_status: polls < 3 ? "Job Running" : "Job Completed",
						async_percent_completion: polls < 3 ? 40 : 100,
					},
				};
			}
			if (url.pathname.endsWith("/6000/insights"))
				return {
					body: {
						data: [
							{
								date_start: "2026-11-17",
								campaign_id: "c1",
								adset_id: "s1",
								ad_id: "a1",
								spend: "5.5",
								impressions: "100",
								clicks: "4",
								account_currency: "EUR",
								actions: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "1" }],
							},
						],
					},
				};
			if (url.pathname.endsWith("/act_42"))
				return {
					body: {
						name: "Acme EU",
						currency: "EUR",
						timezone_name: "Europe/Berlin",
						account_status: 1,
					},
				};
			return { body: { data: [] } };
		});
		const s = steps();
		await runAdRead(
			s.steps,
			{ ...p.deps(meta.fetch), target: () => fakeTarget() },
			p.started[0] as AdReadParams,
		);
		expect(s.ran.filter((name) => name.startsWith("insights wait"))).toEqual([
			"insights wait",
			"insights wait #2",
			"insights wait #3",
		]);
		expect(s.slept.map(([name]) => name)).toEqual([
			"insights wait 1",
			"insights wait 2",
			"insights wait 3",
		]);
		const posted = meta.requests.find((r) => r.method === "POST");
		const form = new URLSearchParams(posted?.body);
		expect(form.get("level")).toBe("ad");
		expect(form.get("time_increment")).toBe("1");
		expect(JSON.parse(form.get("time_range") ?? "{}")).toEqual({
			since: "2026-11-16",
			until: "2026-11-18",
		});
		const run = p.accounts.state.run(p.started[0]?.run ?? "");
		expect(run).toMatchObject({ status: "completed", rows: { metrics: 1 } });
		// The account, three edges, the job, three polls and a page: nine calls a day.
		expect(run?.requests).toBe(9);
		expect(p.accounts.state.account(p.account.id)).toMatchObject({
			currency: "EUR",
			time_zone: "Europe/Berlin",
		});
	});
});

describe("a Meta read whose account is nearly used up", () => {
	it("keeps the answer that said so: one insights job started, the read paused after it, never started again", async () => {
		const p = await setup("meta");
		const nearly = { "x-fb-ads-insights-throttle": JSON.stringify({ acc_id_util_pct: 95 }) };
		const meta = fakeFetch((request): Answer => {
			const url = new URL(request.url);
			// The job is started, and its answer says the account is at 95%.
			if (request.method === "POST") return { body: { report_run_id: "6000" }, headers: nearly };
			if (url.pathname.endsWith("/6000"))
				return { body: { async_status: "Job Completed", async_percent_completion: 100 } };
			if (url.pathname.endsWith("/6000/insights")) return { body: { data: [] } };
			if (url.pathname.endsWith("/act_42"))
				return { body: { name: "Acme", currency: "EUR", timezone_name: "Europe/Berlin" } };
			return { body: { data: [] } };
		});
		const s = steps();
		await runAdRead(
			s.steps,
			{ ...p.deps(meta.fetch), target: () => fakeTarget() },
			p.started[0] as AdReadParams,
		);
		// One job: the one Meta started is the one polled and read.
		expect(meta.requests.filter((r) => r.method === "POST")).toHaveLength(1);
		expect(s.ran.filter((name) => name.startsWith("insights job"))).toEqual(["insights job"]);
		// The read stops for as long as Meta's block lasts before its next call.
		expect(s.slept).toEqual([
			["insights job pause", META_BLOCK_MS],
			["insights wait 1", 10_000],
		]);
		expect(p.accounts.state.run(p.started[0]?.run ?? "")).toMatchObject({
			status: "completed",
			requests: 7,
		});
	});

	it("makes no further call in the part that heard it, which is tried again after the wait", async () => {
		const p = await setup("meta");
		let campaigns = 0;
		const meta = fakeFetch((request): Answer => {
			const url = new URL(request.url);
			if (request.method === "POST") return { body: { report_run_id: "6000" } };
			if (url.pathname.endsWith("/6000"))
				return { body: { async_status: "Job Completed", async_percent_completion: 100 } };
			if (url.pathname.endsWith("/act_42"))
				return { body: { name: "Acme", currency: "EUR", timezone_name: "Europe/Berlin" } };
			// The first read of the campaigns says the account is at 95%; the next does not.
			if (url.pathname.endsWith("/campaigns") && campaigns++ === 0)
				return {
					body: { data: [] },
					headers: { "x-fb-ads-insights-throttle": JSON.stringify({ acc_id_util_pct: 95 }) },
				};
			return { body: { data: [] } };
		});
		const s = steps();
		await runAdRead(
			s.steps,
			{ ...p.deps(meta.fetch), target: () => fakeTarget() },
			p.started[0] as AdReadParams,
		);
		// The ad sets were not asked for while the account was near its end.
		const asked = meta.requests.map((r) => new URL(r.url).pathname.split("/").at(-1));
		expect(asked.slice(0, 5)).toEqual(["act_42", "campaigns", "campaigns", "adsets", "ads"]);
		expect(s.slept[0]).toEqual(["objects wait 1", META_BLOCK_MS]);
		expect(s.ran).toContain("objects #2");
		const run = p.accounts.state.run(p.started[0]?.run ?? "");
		// The call not made is not counted: eight made.
		expect(run).toMatchObject({ status: "completed", requests: 8 });
	});
});

/** A catalog no test reads back: where only the run's outcome matters. */
function fakeTarget() {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	return {
		catalog: new RestCatalog({
			endpoint: "https://catalog.example/a/b",
			warehouse: "a_b",
			token: "t",
			fetch: memory.fetch,
		}),
		store,
		namespace: "warehouse",
		project: "proj-1",
	};
}

function readMinuteOf(id: string): number {
	let hash = 0;
	for (let i = 0; i < id.length; i++) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) | 0;
	return (Math.abs(hash) % 120) * 60_000;
}
