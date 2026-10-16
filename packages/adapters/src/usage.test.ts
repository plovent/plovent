/**
 * Each project's daily quota as isolates hold it (API.md §3.10): what a batch
 * stored counted, added to the project's object at most every `FLUSH_MS`,
 * and a tenant over its quota once the object's day and what is not added
 * yet reach it; and the hourly budget of source map fetches (§5.22).
 */

import type { Tenant, TenantResolver } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import {
	DailyQuotas,
	DEFAULT_DAILY_EVENT_QUOTA,
	FLUSH_MS,
	hourOf,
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
	it("gives every project the default quota, a million a day, unless it says", async () => {
		const { tenants, settle } = setup();
		expect(await tenants.byToken("phc_p")).toMatchObject({
			quota: { events_remaining: DEFAULT_DAILY_EVENT_QUOTA, over_limit: false },
		});
		await settle();
		expect(await tenants.byToken("phc_nobody")).toBeNull();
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
		expect(store.calls).toEqual([`events ${utcDay(DAY)}`]);
		expect((await tenants.byToken("phc_p"))?.quota?.over_limit).toBe(true);
		await settle();
		// Asked once, not again.
		expect(store.calls).toHaveLength(1);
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

	it("holds no quota for a project that says none, and counts nothing for it", async () => {
		const { tenants, settle, store } = setup({ daily_event_quota: null });
		expect((await tenants.byToken("phc_p"))?.quota).toBeNull();
		await settle();
		expect(store.calls).toEqual([]);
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
