/**
 * Each project's daily quota as isolates hold it (API.md §3.10): what a batch
 * stored counted, added to the project's object at most every `FLUSH_MS`,
 * and a tenant over its quota once the object's day and what is not added
 * yet reach it; and the hourly budget of source map fetches (§5.22).
 */

import type { Tenant, TenantResolver } from "@plovent/ingest";
import { describe, expect, it, vi } from "vitest";
import {
	FLOOR_BUDGET,
	PRICING,
	USD_PER_MILLION_EVENTS,
	USD_PER_MILLION_RECORDING_BLOCKS,
} from "@plovent/schema";
import {
	budgetMarks,
	budgetOf,
	budgetUse,
	DAILY_SHARES,
	DailyQuotas,
	dailyQuotaFor,
	DEFAULT_DAILY_EVENT_QUOTA,
	DEFAULT_MONTHLY_BUDGET,
	sampleFor,
	FLUSH_MS,
	hourOf,
	QUOTA_BYTES_PER_EVENT,
	MemoryUsageStore,
	sourceMapBudget,
	utcDay,
} from "./usage.ts";

const DAY = Date.UTC(2026, 9, 16, 12);

function setup(tenant: Partial<Tenant> = {}, quota?: number | null) {
	let now = DAY;
	const store = new MemoryUsageStore();
	const quotas = new DailyQuotas({
		store: () => store,
		now: () => now,
		...(quota === undefined ? {} : { quota }),
	});
	const pending: Promise<unknown>[] = [];
	const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
	const resolver: TenantResolver = {
		byToken: async (token) =>
			token === "phc_p" ? { project_id: "p", enabled: true, quota: null, ...tenant } : null,
	};
	return {
		store,
		tenants: quotas.tenants(resolver, waitUntil),
		meter: quotas.meter(waitUntil),
		quotas,
		settle: async () => {
			while (pending.length > 0) await Promise.all(pending.splice(0));
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const stored = (events: number) => ({ events, bytes_in: 0, do_touches: 0 });

describe("DailyQuotas", () => {
	it("gives a project its budget's quota, and one without a budget a million a day, unless it says", async () => {
		const { tenants, settle } = setup();
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: {
				events_remaining: dailyQuotaFor(DEFAULT_MONTHLY_BUDGET),
				over_limit: false,
			},
		});
		await settle();
		expect(await tenants.byToken("phc_nobody")).toBeNull();
		const none = setup({ monthly_budget: null });
		expect(await none.tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: DEFAULT_DAILY_EVENT_QUOTA, over_limit: false },
		});
	});

	it("takes a budget's quota as three times its daily share of events", () => {
		expect(DAILY_SHARES).toBe(3);
		expect(dailyQuotaFor(100)).toBe(Math.round((10 / USD_PER_MILLION_EVENTS) * 1e6));
		expect(dailyQuotaFor(100)).toBeGreaterThan(4_600_000);
		expect(Math.abs(dailyQuotaFor(300) - dailyQuotaFor(100) * 3)).toBeLessThanOrEqual(2);
		expect(dailyQuotaFor(null)).toBe(DEFAULT_DAILY_EVENT_QUOTA);
		// Never under the floor: a budget set low samples, and never refuses a site's real traffic.
		for (const budget of [21, 10, 1]) expect(dailyQuotaFor(budget)).toBe(DEFAULT_DAILY_EVENT_QUOTA);
		expect(dailyQuotaFor(22)).toBeGreaterThan(DEFAULT_DAILY_EVENT_QUOTA);
		expect(dailyQuotaFor(FLOOR_BUDGET)).toBe(DEFAULT_DAILY_EVENT_QUOTA);
	});

	it("takes the quota from the budget the hourly check held the day to, over what is configured", async () => {
		const { store, tenants, settle } = setup({ monthly_budget: 100 });
		await store.sample(utcDay(DAY), 1, 300);
		await tenants.byToken("phc_p");
		await settle();
		expect((await tenants.byToken("phc_p"))?.quota?.events_remaining).toBe(dailyQuotaFor(300));
		// Held to none: the default, as a project without one.
		const none = setup({ monthly_budget: 100 });
		await none.store.sample(utcDay(DAY), 1, null);
		await none.tenants.byToken("phc_p");
		await none.settle();
		expect((await none.tenants.byToken("phc_p"))?.quota?.events_remaining).toBe(
			DEFAULT_DAILY_EVENT_QUOTA,
		);
	});

	it("adds what a batch stored to the project's object, at most every FLUSH_MS", async () => {
		const { store, meter, settle, advance } = setup({ daily_event_quota: 100 });
		meter.record("p", stored(10));
		await settle();
		meter.record("p", stored(5));
		meter.record("p", stored(5));
		await settle();
		expect(store.calls).toEqual([`addEvents ${utcDay(DAY)} 10`]);
		advance(FLUSH_MS);
		meter.record("p", stored(1));
		await settle();
		expect(store.calls).toEqual([`addEvents ${utcDay(DAY)} 10`, `addEvents ${utcDay(DAY)} 11`]);
		expect(store.days.get(utcDay(DAY))).toBe(21);
	});

	it("answers a project over its quota once the object's day and what is not added yet reach it", async () => {
		const { tenants, meter, settle } = setup({ daily_event_quota: 100 });
		meter.record("p", stored(60));
		await settle();
		// Not added yet: counted here.
		meter.record("p", stored(30));
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: 10, over_limit: false },
		});
		meter.record("p", stored(10));
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: 0, over_limit: true },
		});
	});

	it("asks the object a project's day where this isolate has not heard it, and admits meanwhile", async () => {
		const { store, tenants, settle } = setup({ daily_event_quota: 100 });
		store.days.set(utcDay(DAY), 100);
		// The first answer admits: the isolate has heard nothing yet.
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(false);
		await settle();
		expect(store.calls).toEqual([`day ${utcDay(DAY)}`]);
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
		await settle();
		// Asked once, not again.
		expect(store.calls).toHaveLength(1);
	});

	it("asks again every FLUSH_MS where nothing it added has told it: an isolate that only queues batches hears the quota spent", async () => {
		const { store, tenants, settle, advance } = setup({ daily_event_quota: 100 });
		const asked = async () => {
			const tenant = await tenants.byToken("phc_p");
			await settle();
			return tenant?.quota;
		};
		// Capture behind the queue: this isolate stores nothing, so it never adds. Another one stores.
		store.days.set(utcDay(DAY), 40);
		await asked();
		expect(await asked()).toEqual({ events_remaining: 60, over_limit: false });
		store.days.set(utcDay(DAY), 100);
		// Not yet: a request each, asked no more than an add would be.
		advance(FLUSH_MS - 1);
		expect((await asked())?.over_limit).toBe(false);
		expect(store.calls).toEqual([`day ${utcDay(DAY)}`]);
		// Then heard, off the response path, and the batch after it refused.
		advance(1);
		expect((await asked())?.over_limit).toBe(false);
		expect(store.calls).toEqual([`day ${utcDay(DAY)}`, `day ${utcDay(DAY)}`]);
		expect(await asked()).toEqual({ events_remaining: 0, over_limit: true });
		expect(store.calls).toHaveLength(2);
	});

	it("asks nothing where its own adds tell it the day, and never takes the total back", async () => {
		const { store, tenants, meter, settle, advance } = setup({ daily_event_quota: 100 });
		await tenants.byToken("phc_p");
		await settle();
		for (let i = 0; i < 3; i++) {
			advance(FLUSH_MS);
			meter.record("p", stored(10));
			await settle();
			await tenants.byToken("phc_p");
			await settle();
		}
		// One read, the first; each add after it said the day.
		expect(store.calls.filter((call) => call.startsWith("day "))).toHaveLength(1);
		expect((await tenants.byToken("phc_p"))?.quota?.events_remaining).toBe(70);
		// An answer older than what was heard since takes nothing back.
		store.days.set(utcDay(DAY), 5);
		advance(FLUSH_MS);
		await tenants.byToken("phc_p");
		await settle();
		expect((await tenants.byToken("phc_p"))?.quota?.events_remaining).toBe(70);
	});

	it("holds a day's rows to 8 KB for each event of its quota: over that, over its quota, though its events are few", async () => {
		expect(QUOTA_BYTES_PER_EVENT).toBe(8_000);
		const { store, tenants, meter, settle, advance } = setup({ daily_event_quota: 100 });
		const rows = (events: number, row_bytes: number) => ({ ...stored(events), row_bytes });
		const quota = async () => {
			const tenant = await tenants.byToken("phc_p");
			await settle();
			return tenant?.quota;
		};
		// A hundred events' worth of bytes is 800 KB. Ten events of 79,999 bytes each: a byte under.
		meter.record("p", rows(10, 799_999));
		await settle();
		expect(await quota()).toEqual({ events_remaining: 90, over_limit: false });
		expect(store.calls).toContain(`addEvents ${utcDay(DAY)} 10 bytes 799999`);
		// One byte more, counted here and not yet added: over, with eleven of its hundred events taken.
		meter.record("p", rows(1, 1));
		expect(await quota()).toEqual({ events_remaining: 0, over_limit: true });
		advance(FLUSH_MS);
		meter.record("p", rows(1, 10));
		await settle();
		expect(store.rows.get(utcDay(DAY))).toBe(800_010);
		expect(await quota()).toEqual({ events_remaining: 0, over_limit: true });
		// The next day begins again.
		advance(24 * 3_600_000);
		expect((await quota())?.over_limit).toBe(false);
	});

	it("hears the day's bytes another isolate added, as it hears its events", async () => {
		const { store, tenants, settle, advance } = setup({ daily_event_quota: 100 });
		store.days.set(utcDay(DAY), 5);
		store.rows.set(utcDay(DAY), 900_000);
		await tenants.byToken("phc_p");
		await settle();
		expect((await tenants.byToken("phc_p"))?.quota).toEqual({
			events_remaining: 0,
			over_limit: true,
		});
		// A site's day is nowhere near it: a hundred events of 4 KB each are half its bytes.
		const site = setup({ daily_event_quota: 100 });
		site.meter.record("p", { ...stored(99), row_bytes: 99 * 4_000 });
		await site.settle();
		expect((await site.tenants.byToken("phc_p"))?.quota).toEqual({
			events_remaining: 1,
			over_limit: false,
		});
		advance(0);
	});

	it("begins again when the UTC day turns", async () => {
		const { tenants, meter, settle, advance } = setup({ daily_event_quota: 10 });
		meter.record("p", stored(10));
		await settle();
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
		advance(24 * 3_600_000);
		await settle();
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: 10, over_limit: false },
		});
	});

	it("holds no quota for a project that says none, but asks its day, for the visitors it keeps", async () => {
		const { tenants, settle, store } = setup({ daily_event_quota: null });
		expect((await tenants.byToken("phc_p"))?.quota).toBeNull();
		await settle();
		expect(store.calls).toEqual([`day ${utcDay(DAY)}`]);
		// The deployment's none, for every project that says nothing.
		const off = setup({}, null);
		expect((await off.tenants.byToken("phc_p"))?.quota).toBeNull();
	});

	it("counts again what a failed add did not add", async () => {
		const { store, meter, settle, advance } = setup({ daily_event_quota: 100 });
		const add = store.addEvents.bind(store);
		let failing = true;
		store.addEvents = async (day, events) => {
			if (failing) throw new Error("object unreachable");
			return add(day, events);
		};
		meter.record("p", stored(7));
		await settle();
		failing = false;
		advance(FLUSH_MS);
		meter.record("p", stored(3));
		await settle();
		expect(store.days.get(utcDay(DAY))).toBe(10);
	});

	it("counts two isolates' batches in the one object, each hearing the other's", async () => {
		const store = new MemoryUsageStore();
		let now = DAY;
		const isolate = () => {
			const quotas = new DailyQuotas({ store: () => store, now: () => now, quota: 100 });
			const pending: Promise<unknown>[] = [];
			const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
			return {
				meter: quotas.meter(waitUntil),
				tenants: quotas.tenants(
					{ byToken: async () => ({ project_id: "p", enabled: true, quota: null }) },
					waitUntil,
				),
				settle: () => Promise.all(pending.splice(0)),
			};
		};
		const [a, b] = [isolate(), isolate()];
		a.meter.record("p", stored(70));
		await a.settle();
		b.meter.record("p", stored(30));
		await b.settle();
		expect((await b.tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
		now += FLUSH_MS;
		a.meter.record("p", stored(1));
		await a.settle();
		expect((await a.tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
	});

	it("says a project's day so far", async () => {
		const { quotas, meter, settle } = setup({ daily_event_quota: 100 });
		meter.record("p", stored(4));
		await settle();
		meter.record("p", stored(2));
		expect(await quotas.today("p")).toBe(6);
	});

	it("says a project's rows' bytes so far: its object's, and what this isolate has not added yet", async () => {
		const { quotas, meter, settle } = setup({ daily_event_quota: 100 });
		expect(await quotas.bytesToday("p")).toBe(0);
		meter.record("p", { ...stored(4), row_bytes: 12_000 });
		await settle();
		meter.record("p", { ...stored(2), row_bytes: 500 });
		expect(await quotas.bytesToday("p")).toBe(12_500);
	});
});

describe("sourceMapBudget", () => {
	const HOUR = hourOf(DAY);

	it("takes a fetch from the hour while its fetches and bytes last, with the bytes left", async () => {
		const store = new MemoryUsageStore();
		const budget = sourceMapBudget(store, "p1", { fetches: 2, bytes: 1_000, now: () => DAY });
		expect(await budget.take()).toBe(1_000);
		await budget.spent(400);
		expect(await budget.take()).toBe(600);
		expect(await budget.take()).toBeNull();
		expect(store.hours.get(HOUR)).toEqual({ fetches: 2, bytes: 400 });
	});

	it("refuses once the hour's bytes are spent, and asks no more until the hour ends", async () => {
		const store = new MemoryUsageStore();
		let now = DAY;
		const budget = sourceMapBudget(store, "p2", { fetches: 10, bytes: 100, now: () => now });
		expect(await budget.take()).toBe(100);
		await budget.spent(150);
		expect(await budget.take()).toBeNull();
		const asked = store.calls.length;
		expect(await budget.take()).toBeNull();
		expect(store.calls).toHaveLength(asked);
		now = HOUR + 3_600_000;
		expect(await budget.take()).toBe(100);
	});
});

describe("a project's month against its budget", () => {
	const million = (usd: number) => (usd / USD_PER_MILLION_EVENTS) * 1e6;

	it("is its own, the deployment's, or the default's, null for none", () => {
		expect(budgetOf({})).toBe(DEFAULT_MONTHLY_BUDGET);
		expect(budgetOf({}, 20)).toBe(20);
		expect(budgetOf({}, null)).toBeNull();
		expect(budgetOf({ monthly_budget: 200 }, 20)).toBe(200);
		expect(budgetOf({ monthly_budget: null })).toBeNull();
	});

	it("costs its events at the model's price, and projects the month at its last whole days' pace", async () => {
		const store = new MemoryUsageStore();
		// The 10th of a 30-day month at noon: nine whole days, a million events each.
		for (let day = 1; day <= 9; day++) store.days.set(`2026-11-0${day}`, 1e6);
		store.days.set("2026-11-10", 500_000);
		const now = Date.UTC(2026, 10, 10, 12);
		const use = await budgetUse(store, "p", 50, now);
		expect(use).toMatchObject({ project: "p", budget: 50, month: "2026-11", events: 9_500_000 });
		expect(use.spent).toBeCloseTo(9.5 * USD_PER_MILLION_EVENTS, 6);
		// 20.5 days left at a million a day.
		expect(use.projected).toBeCloseTo(30 * USD_PER_MILLION_EVENTS, 6);
		expect(store.calls).toEqual(["spending 2026-11 2026-11-03"]);
	});

	it("takes the pace from the days kept, the month so far without any, and has none on its first day", async () => {
		const fresh = new MemoryUsageStore();
		fresh.days.set("2026-11-01", 2e6);
		expect((await budgetUse(fresh, "p", 50, Date.UTC(2026, 10, 1, 12))).projected).toBeNull();
		// A day kept from yesterday only: its pace.
		fresh.days.set("2026-11-02", 1e6);
		const second = await budgetUse(fresh, "p", 50, Date.UTC(2026, 10, 2, 12));
		expect(second.projected).toBeCloseTo((3e6 + 28.5 * 2e6) * (USD_PER_MILLION_EVENTS / 1e6), 6);
	});

	it("reaches 50, 80 and 100%, and says when the month is on pace to pass it before", () => {
		const use = (spent: number, projected: number | null) => ({
			project: "p",
			budget: 50,
			month: "2026-11",
			events: million(spent),
			spent,
			projected,
		});
		expect(budgetMarks(use(10, 20))).toEqual({ reached: null, projected: false });
		expect(budgetMarks(use(10, 60))).toEqual({ reached: null, projected: true });
		expect(budgetMarks(use(25, 49))).toEqual({ reached: 50, projected: false });
		expect(budgetMarks(use(41, 70))).toEqual({ reached: 80, projected: true });
		expect(budgetMarks(use(50, 70))).toEqual({ reached: 100, projected: false });
		expect(budgetMarks(use(10, null))).toEqual({ reached: null, projected: false });
	});

	it("counts recordings' blocks and bytes kept, and AI evaluations, beside events", async () => {
		const store = new MemoryUsageStore();
		for (let day = 1; day <= 9; day++) store.days.set(`2026-11-0${day}`, 1e6);
		// A million blocks, 10 GB kept a month, $3 of Workers AI, by the 10th's noon.
		await store.addEvents("2026-11-10", 0, { blocks: 1e6, byte_months: 10e9, ai_usd: 3 });
		const now = Date.UTC(2026, 10, 10, 12);
		const use = await budgetUse(store, "p", 100, now);
		const recordings = USD_PER_MILLION_RECORDING_BLOCKS + 10 * PRICING.r2.storageGbMonth.value;
		expect(use.costs.events).toBeCloseTo(9 * USD_PER_MILLION_EVENTS, 6);
		expect(use.costs.recordings).toBeCloseTo(recordings, 6);
		expect(use.costs.evaluations).toBe(3);
		expect(use.spent).toBeCloseTo(9 * USD_PER_MILLION_EVENTS + recordings + 3, 6);
		// Events at their last days' pace, 20.5 days of a million more; the rest at the month's: 9.5 days so far, 30 in all.
		expect(use.projected).toBeCloseTo(
			29.5 * USD_PER_MILLION_EVENTS + ((recordings + 3) * 30) / 9.5,
			6,
		);
	});
});

describe("the meter's spend besides events", () => {
	it("is added to the project's object with its events, and kept to send again where adding fails", async () => {
		const { store, meter, settle, advance } = setup();
		meter.record("p", {
			events: 0,
			bytes_in: 0,
			do_touches: 0,
			recording_blocks: 2,
			recording_byte_months: 500,
		});
		await settle();
		expect(store.calls).toEqual([
			`addEvents ${utcDay(DAY)} 0 {"blocks":2,"byte_months":500,"ai_usd":0}`,
		]);
		const failing = store.addEvents.bind(store);
		store.addEvents = async () => {
			throw new Error("the object is down");
		};
		vi.spyOn(console, "error").mockImplementation(() => {});
		advance(FLUSH_MS);
		meter.record("p", { events: 3, bytes_in: 0, do_touches: 0, ai_usd: 0.25 });
		await settle();
		store.addEvents = failing;
		advance(FLUSH_MS);
		meter.record("p", { events: 1, bytes_in: 0, do_touches: 0, recording_blocks: 1 });
		await settle();
		expect(store.calls.at(-1)).toBe(
			`addEvents ${utcDay(DAY)} 4 {"blocks":1,"byte_months":0,"ai_usd":0.25}`,
		);
		// Nothing to count, nothing sent.
		advance(FLUSH_MS);
		meter.record("p", { events: 0, bytes_in: 10, do_touches: 1 });
		await settle();
		expect(store.calls).toHaveLength(2);
	});
});

describe("a month past its budget", () => {
	it("keeps every visitor below it, one in 2 at it, twice fewer each further tenth, to one in 64", () => {
		const at = (share: number) => sampleFor({ budget: 100, spent: share * 100 });
		expect([0, 0.99, 1, 1.05, 1.1, 1.25, 1.39, 1.4, 1.5, 3].map(at)).toEqual([
			1, 1, 2, 2, 4, 8, 16, 32, 64, 64,
		]);
		expect(sampleFor({ budget: 0, spent: 5 })).toBe(1);
	});

	it("is said to the isolate with its day, and only rises through it", async () => {
		const { store, tenants, meter, settle, advance } = setup({ daily_event_quota: null });
		expect(await store.sample(utcDay(DAY), 4)).toBe(4);
		expect(await store.sample(utcDay(DAY), 2)).toBe(4);
		expect((await tenants.byToken("phc_p"))?.sample).toBeUndefined();
		await settle();
		expect((await tenants.byToken("phc_p"))?.sample).toBe(4);
		// Heard again with the next add.
		await store.sample(utcDay(DAY), 16);
		advance(FLUSH_MS);
		meter.record("p", stored(1));
		await settle();
		expect((await tenants.byToken("phc_p"))?.sample).toBe(16);
		// A new day keeps every visitor until it is said otherwise.
		advance(24 * 3_600_000);
		expect((await tenants.byToken("phc_p"))?.sample).toBeUndefined();
	});
});

describe("a day's quota, its visitors sampled", () => {
	it("holds the events taken, those dropped as their visitors were sampled out among them", async () => {
		const { store, tenants, meter, settle } = setup({ daily_event_quota: 100 });
		meter.record("p", { ...stored(10), sampled_out: 90 });
		await settle();
		expect(store.calls).toEqual([
			`addEvents ${utcDay(DAY)} 10 {"blocks":0,"byte_months":0,"ai_usd":0} dropped 90`,
		]);
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: 0, over_limit: true },
		});
		// The budget spends what was stored, not what was dropped.
		const month = await store.spending(utcDay(DAY).slice(0, 7), utcDay(DAY));
		expect(month.events).toBe(10);
		expect(month.days).toEqual([{ day: utcDay(DAY), events: 10 }]);
	});

	it("counts what an isolate dropped and has not added yet", async () => {
		const { tenants, meter, settle, advance } = setup({ daily_event_quota: 100 });
		meter.record("p", stored(1));
		await settle();
		advance(1);
		meter.record("p", { ...stored(0), sampled_out: 99 });
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
	});
});

describe("what capture left out as bots', in the day's quota and the audit", () => {
	const sample = (verdict: "dropped" | "marked" | "refused", reason: string, at = DAY) => ({
		at,
		verdict,
		reasons: [reason],
		event: "$pageview",
		lib: "web",
		user_agent: "Googlebot/2.1",
		host: "example.com",
		country: "US",
		asn: 15169,
		as_organization: "Google",
		cloudflare_score: null,
	});

	it("holds the events left out to the quota, as those sampled out are, and not those marked or refused", async () => {
		const { store, tenants, meter, settle } = setup({ daily_event_quota: 100 });
		meter.record("p", {
			...stored(10),
			bots: {
				counts: [
					{ verdict: "dropped", reason: "ua_bot", events: 40 },
					{ verdict: "marked", reason: "datacenter", events: 3 },
					{ verdict: "refused", reason: "rate_client", events: 500 },
				],
				samples: [sample("dropped", "ua_bot")],
			},
		});
		await settle();
		expect(store.calls).toEqual([
			`addEvents ${utcDay(DAY)} 10 {"blocks":0,"byte_months":0,"ai_usd":0} bots dropped:ua_bot:40,marked:datacenter:3,refused:rate_client:500`,
		]);
		expect(await store.events(utcDay(DAY))).toBe(50);
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: 50, over_limit: false },
		});
		// The budget spends what was stored, not what was left out.
		expect((await store.spending(utcDay(DAY).slice(0, 7), utcDay(DAY))).events).toBe(10);
	});

	it("counts what an isolate left out and has not added yet", async () => {
		const { tenants, meter, settle, advance, quotas } = setup({ daily_event_quota: 100 });
		meter.record("p", stored(1));
		await settle();
		advance(1);
		meter.record("p", {
			...stored(0),
			bots: { counts: [{ verdict: "dropped", reason: "ua_bot", events: 99 }], samples: [] },
		});
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
		expect(await quotas.today("p")).toBe(100);
	});

	it("adds an isolate's tallies together, its newest samples kept, in one call", async () => {
		const { store, meter, settle, advance } = setup();
		meter.record("p", stored(1));
		await settle();
		advance(1);
		for (let i = 0; i < 30; i++) {
			meter.record("p", {
				...stored(0),
				bots: {
					counts: [{ verdict: "dropped", reason: "ua_bot", events: 2 }],
					samples: [sample("dropped", "ua_bot", DAY + i)],
				},
			});
		}
		advance(FLUSH_MS);
		meter.record("p", {
			...stored(0),
			bots: {
				counts: [{ verdict: "marked", reason: "ua_impossible", events: 1 }],
				samples: [sample("marked", "ua_impossible", DAY + 100)],
			},
		});
		await settle();
		expect(store.calls.slice(1)).toEqual([
			`addEvents ${utcDay(DAY)} 0 {"blocks":0,"byte_months":0,"ai_usd":0} bots dropped:ua_bot:60,marked:ua_impossible:1`,
		]);
		const audit = await store.bots(utcDay(DAY));
		expect(audit.days).toEqual([
			{ day: utcDay(DAY), verdict: "dropped", reason: "ua_bot", events: 60 },
			{ day: utcDay(DAY), verdict: "marked", reason: "ua_impossible", events: 1 },
		]);
		// The newest 5 of each kind held, newest first, so a flood of one leaves room for the rest.
		expect(audit.samples.map((s) => `${s.reasons[0]} ${s.at - DAY}`)).toEqual([
			"ua_impossible 100",
			...Array.from({ length: 5 }, (_, i) => `ua_bot ${29 - i}`),
		]);
	});

	it("adds an isolate's counts by bot and network together, past the day's first 50 as the rest", async () => {
		const { store, meter, settle, advance } = setup();
		meter.record("p", stored(1));
		await settle();
		advance(1);
		for (let i = 0; i < 60; i++) {
			meter.record("p", {
				...stored(0),
				bots: {
					counts: [{ verdict: "dropped", reason: "ua_bot", events: 2 }],
					names: [{ verdict: "dropped", name: `Bot${i}`, reason: "ua_bot", events: 2 }],
					networks: [
						{ verdict: "dropped", asn: 1000 + i, as_organization: `Host ${i}`, events: 1 },
						{ verdict: "dropped", asn: null, as_organization: null, events: 1 },
					],
					samples: [],
				},
			});
		}
		advance(FLUSH_MS);
		meter.record("p", {
			...stored(0),
			bots: {
				counts: [{ verdict: "dropped", reason: "ua_bot", events: 3 }],
				names: [{ verdict: "dropped", name: "Bot0", reason: "ua_bot", events: 3 }],
				networks: [{ verdict: "dropped", asn: 1000, as_organization: "Host 0", events: 3 }],
				samples: [],
			},
		});
		await settle();
		const audit = await store.bots(utcDay(DAY));
		const names = audit.names;
		expect(names).toHaveLength(51);
		expect(names[0]).toEqual({
			day: utcDay(DAY),
			verdict: "dropped",
			name: null,
			reason: "ua_bot",
			events: 20,
		});
		expect(names.find((row) => row.name === "Bot0")?.events).toBe(5);
		expect(names.some((row) => row.name === "Bot50")).toBe(false);
		const networks = audit.networks;
		expect(networks.find((row) => row.other)?.events).toBe(10);
		expect(networks.find((row) => row.asn === null && !row.other)?.events).toBe(60);
		expect(networks.find((row) => row.asn === 1000)).toMatchObject({
			as_organization: "Host 0",
			events: 4,
		});
		expect(networks.filter((row) => row.asn !== null)).toHaveLength(50);
		// Every event once, as by reason.
		expect(names.reduce((sum, row) => sum + row.events, 0)).toBe(123);
		expect(networks.reduce((sum, row) => sum + row.events, 0)).toBe(123);
	});

	it("counts a tally again with the next where the object failed to take it", async () => {
		const { store, meter, settle, advance } = setup();
		const add = store.addEvents.bind(store);
		let fail = true;
		store.addEvents = async (...args) => {
			if (fail) throw new Error("object unavailable");
			return add(...args);
		};
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		meter.record("p", {
			...stored(0),
			bots: { counts: [{ verdict: "dropped", reason: "ua_bot", events: 5 }], samples: [] },
		});
		await settle();
		fail = false;
		advance(FLUSH_MS);
		meter.record("p", {
			...stored(0),
			bots: { counts: [{ verdict: "dropped", reason: "ua_bot", events: 1 }], samples: [] },
		});
		await settle();
		error.mockRestore();
		expect((await store.bots(utcDay(DAY))).days).toEqual([
			{ day: utcDay(DAY), verdict: "dropped", reason: "ua_bot", events: 6 },
		]);
	});
});

describe("each experiment arm's day of recordings (API.md §5.8)", () => {
	const entry = (arm: string, session: number) => `hero\u0000${arm}\u0000s${session}`;
	const recorded = (arms: string[]) => ({
		events: 0,
		bytes_in: 0,
		do_touches: 0,
		recording_blocks: arms.length,
		recording_arms: arms,
	});

	it("adds the sessions to their arms' day, and says the arms that have theirs on each tenant", async () => {
		const { store, tenants, meter, settle, advance } = setup();
		meter.record(
			"p",
			recorded([...Array.from({ length: 20 }, (_, i) => entry("b", i)), entry("control", 0)]),
		);
		await settle();
		expect(store.calls).toContain(`addArms ${utcDay(DAY)} 21`);
		expect((await tenants.byToken("phc_p"))?.recording_arms_full).toEqual(["hero\u0000b"]);
		// An arm known full is sent no more; another's sessions still are.
		advance(FLUSH_MS);
		meter.record("p", recorded([entry("b", 99), entry("control", 1)]));
		await settle();
		expect(store.calls.at(-1)).toBe(`addArms ${utcDay(DAY)} 1`);
	});

	it("hears the full arms from the object where it adds none, and none on a day without", async () => {
		const { store, tenants, settle } = setup();
		await store.addArms(
			utcDay(DAY),
			Array.from({ length: 20 }, (_, i) => entry("b", i)),
			20,
		);
		await tenants.byToken("phc_p");
		await settle();
		expect((await tenants.byToken("phc_p"))?.recording_arms_full).toEqual(["hero\u0000b"]);
		const other = setup();
		expect((await other.tenants.byToken("phc_p"))?.recording_arms_full).toBeUndefined();
	});

	it("keeps an add that failed to send again", async () => {
		const { store, meter, settle, advance } = setup();
		const adding = store.addArms.bind(store);
		store.addArms = async () => {
			throw new Error("the object is down");
		};
		vi.spyOn(console, "error").mockImplementation(() => {});
		meter.record("p", recorded([entry("b", 0)]));
		await settle();
		store.addArms = adding;
		advance(FLUSH_MS);
		meter.record("p", recorded([entry("b", 1)]));
		await settle();
		expect([...(store.arms.get(utcDay(DAY))?.get("hero\u0000b") ?? [])].sort()).toEqual([
			"s0",
			"s1",
		]);
	});
});
