/**
 * When an ad account is read, over `node:sqlite`: daily at a minute of its
 * own, the backfill first and the look-back after, never two runs at once
 * nor more than four a day, Google's operations held to the account's share
 * of its Cloud project's, a run silent six hours taken as lost, a test
 * moving it in and out of `needs_setup`, paused accounts left alone.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { AdAccounts, type NewAdAccount } from "./object.ts";
import type { AdTest } from "./read.ts";
import { nextDailyRead, readMinute, RUN_LOST_MS, RUNS_A_DAY, windowFor } from "./state.ts";
import type { AdReadParams } from "./types.ts";

const at = (iso: string) => Date.parse(iso);

function setup(start = "2026-11-18T10:00:00Z") {
	let now = at(start);
	let n = 0;
	const started: AdReadParams[] = [];
	const accounts = new AdAccounts(
		nodeSql(),
		"p",
		{ start: async (params) => void started.push(params) },
		() => now,
		() => `0000-${++n}`,
	);
	return { accounts, started, setNow: (iso: string) => (now = at(iso)) };
}

const google = (operations = 1_440): NewAdAccount => ({
	platform: "google",
	account_id: "1234567890",
	login_customer_id: null,
	credential: {
		kind: "service_account",
		hint: "r@x.iam.gserviceaccount.com",
		cloud_project: "acme",
	},
	settings: {
		lookback_days: 7,
		backfill_days: 30,
		meta_conversion_actions: [],
		google_daily_operations: operations,
	},
	by: "admin",
});

const passed: AdTest = {
	ok: true,
	account: { name: "Acme", currency: "USD", time_zone: "UTC" },
	requests: 1,
	notes: [],
};
const denied: AdTest = {
	ok: false,
	kind: "setup",
	requests: 1,
	problem: { code: "permission_denied", message: "m", fix: "add the service account" },
};

describe("the daily schedule", () => {
	it("reads each account at its own minute between 05:00 and 07:00 UTC", () => {
		const minute = readMinute("ada_1");
		expect(minute).toBeGreaterThanOrEqual(0);
		expect(minute).toBeLessThan(120);
		const before = nextDailyRead("ada_1", at("2026-11-18T04:00:00Z"));
		expect(before).toBe(at("2026-11-18T05:00:00Z") + minute * 60_000);
		expect(nextDailyRead("ada_1", at("2026-11-18T08:00:00Z"))).toBe(before + 86_400_000);
	});

	it("reads the backfill until a read completes, then the look-back, through the day", () => {
		const account = {
			settings: { lookback_days: 7, backfill_days: 30 },
			backfilled: false,
		} as Parameters<typeof windowFor>[0];
		expect(windowFor(account, "2026-11-18")).toEqual({ from: "2026-10-20", to: "2026-11-18" });
		expect(windowFor({ ...account, backfilled: true }, "2026-11-18")).toEqual({
			from: "2026-11-12",
			to: "2026-11-18",
		});
	});

	it("a failed test keeps the account to its daily minute, needing setup; a passing one reads it at once", async () => {
		const { accounts, started } = setup();
		const account = await accounts.connect(google(), "v1.x", denied);
		expect(account).toMatchObject({ status: "needs_setup", setup: { code: "permission_denied" } });
		expect(started).toEqual([]);
		expect(accounts.recordTest(account.id, passed)).toMatchObject({
			status: "active",
			setup: null,
		});
		await accounts.startDue();
		expect(started).toHaveLength(1);
	});

	it("never starts two at once nor more than four a day; a run silent six hours is lost", async () => {
		const { accounts, started, setNow } = setup();
		const account = await accounts.connect(google(), "v1.x", passed);
		expect(started).toHaveLength(1);
		expect(await accounts.syncNow(account.id, "admin")).toMatchObject({ refused: "running" });
		setNow("2026-11-18T16:00:01Z");
		await accounts.startDue();
		expect(accounts.state.run(started[0]?.run ?? "")).toMatchObject({
			status: "failed",
			error: { code: "run_lost" },
		});
		for (let i = 1; i < RUNS_A_DAY; i++) {
			const run = await accounts.syncNow(account.id, "admin");
			expect(run).toMatchObject({ trigger: "manual" });
			await accounts.finishRun(
				(run as { id: string }).id,
				{ status: "completed", rows: {}, requests: 11 },
				null,
			);
		}
		expect(await accounts.syncNow(account.id, "admin")).toMatchObject({ refused: "too_many" });
		expect(RUN_LOST_MS).toBe(6 * 3_600_000);
	});

	it("defers a Google read past the account's share of its Cloud project's operations to tomorrow", async () => {
		const { accounts, started } = setup();
		const account = await accounts.connect(google(20), "v1.x", passed);
		// The test's one, and the first read's eleven: twelve of twenty.
		expect(accounts.state.operationsUsed("acme", "2026-11-18")).toBe(12);
		await accounts.finishRun(
			started[0]?.run ?? "",
			{ status: "completed", rows: {}, requests: 11 },
			null,
		);
		expect(await accounts.syncNow(account.id, "admin")).toMatchObject({ refused: "operations" });
		expect(started).toHaveLength(1);
	});

	it("tries a deferred read again after what the platform said, an hour at least", async () => {
		const { accounts, started } = setup();
		const account = await accounts.connect(google(), "v1.x", passed);
		await accounts.finishRun(
			started[0]?.run ?? "",
			{
				status: "deferred",
				error: { code: "rate_limited", message: "m", fix: "f" },
				retry_after_ms: 300_000,
				rows: {},
				requests: 3,
			},
			null,
		);
		expect(accounts.state.account(account.id)?.next_read_at).toBe(at("2026-11-18T11:00:00Z"));
		// What it used, not what it reserved: one test and three.
		expect(accounts.state.operationsUsed("acme", "2026-11-18")).toBe(4);
	});

	it("leaves a paused account alone, and reads it daily again once resumed", async () => {
		const { accounts, started, setNow } = setup();
		const account = await accounts.connect(google(), "v1.x", denied);
		expect(accounts.update(account.id, { paused: true })).toMatchObject({
			status: "paused",
			next_read_at: null,
		});
		setNow("2026-11-20T10:00:00Z");
		await accounts.startDue();
		expect(started).toEqual([]);
		const resumed = accounts.update(account.id, { paused: false });
		expect(resumed).toMatchObject({
			status: "needs_setup",
			next_read_at: nextDailyRead(account.id, at("2026-11-20T10:00:00Z")),
		});
		// A new credential: a setup problem may be mended.
		expect(accounts.update(account.id, {}, "v1.new")).toMatchObject({
			status: "active",
			setup: null,
		});
		expect(accounts.state.sealed(account.id)).toBe("v1.new");
	});
});
