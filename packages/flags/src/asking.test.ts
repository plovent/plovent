/**
 * A point, or a guardrail check, held to the project's UTC day (API.md
 * §5.39, §5.45): admitted by its dry price, or, unpriced, only while the
 * day has room; and charged what Basin reports its asking read, in place of
 * what it was admitted at, so `EXPERIMENT_DAILY_BYTES` holds when the
 * catalog cannot price it.
 */

import { describe, expect, it } from "vitest";
import { admitPoint, askPoint, settlePoint } from "./asking.ts";
import { MemoryFlagStore } from "./store.ts";

const NOW = Date.parse("2026-10-16T12:00:00Z");
const DAY = "2026-10-16";
const LIMIT = 1_000;

/** Steps run once each, as a Workflow's are, each name kept. */
function steps() {
	const ran: string[] = [];
	return {
		ran,
		do: async <T>(name: string, _config: unknown, run: () => Promise<T>) => {
			ran.push(name);
			return run();
		},
	};
}

const spent = async (store: MemoryFlagStore) =>
	(await store.experiments({ op: "point_settle", day: DAY, bytes: 0 })).spent;

describe("a point held to the project's day", () => {
	it("is admitted at its price, and charged what it read instead", async () => {
		const store = new MemoryFlagStore();
		const kit = { price: async () => 600, dailyBytes: LIMIT };
		const admitted = await admitPoint(store, kit, {}, false, () => NOW);
		expect(admitted).toEqual({ admitted: true, bytes: 600, day: DAY });
		expect(await spent(store)).toBe(600);
		const asked = await askPoint({ ask: async (_q, read) => read?.(150) }, {});
		expect(asked.read).toBe(150);
		const run = steps();
		await settlePoint(run, store, "settle a", admitted, asked.read);
		expect(run.ran).toEqual(["settle a"]);
		expect(await spent(store)).toBe(150);
	});

	it("is admitted unpriced only while the day has room, never as nothing", async () => {
		const store = new MemoryFlagStore();
		const unpriced = { price: async () => null, dailyBytes: LIMIT };
		const first = await admitPoint(store, unpriced, {}, false, () => NOW);
		expect(first).toEqual({ admitted: true, bytes: 0, day: DAY });
		// What it read is what the day is charged: the catalog's silence does not make it free.
		await settlePoint(steps(), store, "settle", first, 1_200);
		expect(await spent(store)).toBe(1_200);
		const second = await admitPoint(store, unpriced, {}, false, () => NOW);
		expect(second).toMatchObject({
			admitted: false,
			detail: expect.stringMatching(/could not be priced/),
		});
		// A priced one over what is left is refused as before.
		expect(
			await admitPoint(store, { price: async () => 10, dailyBytes: LIMIT }, {}, false, () => NOW),
		).toMatchObject({ admitted: false });
	});

	it("counts every read of an asking, and what a refused one read", async () => {
		const asked = await askPoint(
			{
				ask: async (_q, read) => {
					read?.(100);
					read?.(40);
					throw Object.assign(new Error("refused"), {
						status: 422,
						body: { code: "over_budget", detail: "too much" },
					});
				},
			},
			{},
		);
		expect(asked).toEqual({ refused: { code: "over_budget", detail: "too much" }, read: 140 });
		// One another try may answer is thrown, for the step to try again.
		await expect(
			askPoint(
				{ ask: async () => Promise.reject(Object.assign(new Error("busy"), { status: 503 })) },
				{},
			),
		).rejects.toThrow("busy");
	});

	it("charges a backfill's day nothing, its token's hour having paid", async () => {
		const store = new MemoryFlagStore();
		const admitted = await admitPoint(
			store,
			{ price: async () => 600, dailyBytes: LIMIT },
			{},
			true,
			() => NOW,
		);
		expect(admitted).toEqual({ admitted: true, bytes: 0, day: null });
		const run = steps();
		await settlePoint(run, store, "settle", admitted, 999);
		expect(run.ran).toEqual([]);
		expect(await spent(store)).toBe(0);
	});

	it("settles nothing where an instance begun before days were kept replays its admission", async () => {
		const run = steps();
		const old = { admitted: true, bytes: 10 } as unknown as Parameters<typeof settlePoint>[3];
		await settlePoint(run, new MemoryFlagStore(), "settle", old, 500);
		expect(run.ran).toEqual([]);
	});

	it("never lowers a day below what it had", async () => {
		const store = new MemoryFlagStore();
		const admitted = await admitPoint(
			store,
			{ price: async () => 100, dailyBytes: LIMIT },
			{},
			false,
			() => NOW,
		);
		await settlePoint(steps(), store, "settle", { ...admitted, bytes: 500 }, 0);
		expect(await spent(store)).toBe(0);
	});
});
