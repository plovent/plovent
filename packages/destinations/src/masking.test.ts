/**
 * PostHog's HogMasker tests
 * (`nodejs/src/cdp/services/monitoring/hog-masker.service.test.ts` at
 * `6e7cc9f`, MIT), for functions, over a map instead of Redis. Its hog
 * flow cases have no counterpart until plovent has flows.
 */

import { compileHog } from "@plovent/hog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOG_MASK_EXAMPLES } from "./examples.fixture.ts";
import {
	allowedExecutions,
	filterByMasking,
	type MaskStore,
	maskTtl,
	MemoryMaskStore,
} from "./masking.ts";
import type { Masking } from "./types.ts";

type Fn = { id: string; masking: Masking | null };
type Item = { fn: Fn; globals: Record<string, unknown> };

let nextId = 0;
const createHogFunction = (masking: Masking | null = null): Fn => ({
	id: `fn-${++nextId}`,
	masking,
});

const createGlobals = (
	globals: { event?: Record<string, unknown>; person?: Record<string, unknown> } = {},
) => ({
	project: { id: 1, name: "test", url: "http://localhost:8000/projects/1" },
	event: {
		uuid: "uuid",
		event: "test",
		distinct_id: "distinct_id",
		properties: { $lib_version: "1.2.3" },
		elements_chain: "",
		timestamp: new Date().toISOString(),
		url: "http://localhost:8000/events/1",
		...globals.event,
	},
	person: {
		id: "uuid",
		name: "test",
		url: "http://localhost:8000/persons/1",
		properties: { email: "test@posthog.com" },
		...globals.person,
	},
});

const invocation = (fn: Fn, globals = createGlobals()): Item => ({ fn, globals });

describe("masking", () => {
	let now: number;
	let store: MemoryMaskStore;

	const filter = (items: Item[]) =>
		filterByMasking(
			items,
			(item) => ({ functionId: item.fn.id, masking: item.fn.masking, globals: item.globals }),
			store,
			now,
		);

	const advanceTime = (ms: number) => {
		now += ms;
		vi.setSystemTime(now);
	};

	beforeEach(() => {
		now = 1720000000000;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(now);
		store = new MemoryMaskStore();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should return all functions without masks", () => {
		const res = filter([invocation(createHogFunction())]);
		expect(res.notMasked).toHaveLength(1);
		expect(res.masked).toEqual([]);
	});

	it("should only allow one invocation call when masked for one function", () => {
		const fn = createHogFunction(HOG_MASK_EXAMPLES.all.masking);
		const invocations = ["1", "2", "3"].map((uuid) =>
			invocation(fn, createGlobals({ event: { uuid } })),
		);
		const res = filter(invocations);
		expect(res.notMasked).toEqual([invocations[0]]);
		expect(res.masked).toEqual([invocations[1], invocations[2]]);

		const res2 = filter(invocations);
		expect(res2.notMasked).toHaveLength(0);
		expect(res2.masked).toHaveLength(3);
	});

	it("allow multiple functions for the same globals", () => {
		const masked1 = createHogFunction(HOG_MASK_EXAMPLES.all.masking);
		const masked2 = createHogFunction(HOG_MASK_EXAMPLES.all.masking);
		const unmasked = createHogFunction();
		const globals = createGlobals();
		const invocations = [
			invocation(masked1, globals),
			invocation(masked2, globals),
			invocation(unmasked, globals),
		];

		const res = filter(invocations);
		expect(res.notMasked).toHaveLength(3);
		expect(res.masked).toHaveLength(0);

		const res2 = filter(invocations);
		expect(res2.notMasked.map((item) => item.fn)).toEqual([unmasked]);
		expect(res2.masked.map((item) => item.fn)).toEqual([masked1, masked2]);
	});

	describe("ttl", () => {
		let hogFunctionPerson: Fn;
		let hogFunctionAll: Fn;
		let hogFunctionPersonAndEvent: Fn;

		beforeEach(() => {
			hogFunctionPerson = createHogFunction({ ...HOG_MASK_EXAMPLES.person.masking, ttl: 1 });
			hogFunctionPersonAndEvent = createHogFunction({
				...HOG_MASK_EXAMPLES.personAndEvent.masking,
				ttl: 1,
			});
			hogFunctionAll = createHogFunction({ ...HOG_MASK_EXAMPLES.all.masking, ttl: 1 });
		});

		it("should re-allow after the ttl expires", () => {
			const invocations = [invocation(hogFunctionAll)];
			expect(filter(invocations).notMasked).toHaveLength(1);
			expect(filter(invocations).notMasked).toHaveLength(0);
			expect(filter(invocations).notMasked).toHaveLength(0);
			advanceTime(1000);
			expect(filter(invocations).notMasked).toHaveLength(1);
			expect(filter(invocations).notMasked).toHaveLength(0);
		});

		it("should mask with custom hog hash", () => {
			const globals1 = createGlobals({ person: { id: "1" }, event: { event: "$pageview" } });
			const globals2 = createGlobals({ person: { id: "2" }, event: { event: "$autocapture" } });
			const globals3 = createGlobals({ person: { id: "2" }, event: { event: "$pageview" } });
			const invocations = [
				invocation(hogFunctionPerson, globals1),
				invocation(hogFunctionAll, globals1),
				invocation(hogFunctionPersonAndEvent, globals1),
				invocation(hogFunctionPerson, globals2),
				invocation(hogFunctionAll, globals2),
				invocation(hogFunctionPersonAndEvent, globals2),
				invocation(hogFunctionPersonAndEvent, globals3),
			];
			const res = filter(invocations);
			expect(res.masked.length).toEqual(1);
			expect(res.notMasked.length).toEqual(6);
			const res2 = filter(invocations);
			expect(res2.masked.length).toEqual(7);
			expect(res2.notMasked.length).toEqual(0);
		});

		it("should mask until threshold passed", () => {
			hogFunctionAll.masking = { ...(hogFunctionAll.masking as Masking), threshold: 5 };
			const item = invocation(hogFunctionAll);
			const runs = Array.from({ length: 11 }, () => filter([item]).notMasked.length);
			// The first, then every fifth after it.
			expect(runs).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
		});

		it("should mask threshold based in a batch", () => {
			hogFunctionAll.masking = { ...(hogFunctionAll.masking as Masking), threshold: 5, ttl: 10 };
			expect(
				filter(Array.from({ length: 10 }, () => invocation(hogFunctionAll))).notMasked,
			).toHaveLength(2);
			expect(filter([invocation(hogFunctionAll)]).notMasked).toHaveLength(1);
		});

		describe("calendar day masking", () => {
			it.each([
				{
					name: "per person per day",
					example: HOG_MASK_EXAMPLES.personPerDay,
					globals: [{ person: { id: "1" } }, { person: { id: "2" } }],
				},
				{
					name: "per person per event name per day",
					example: HOG_MASK_EXAMPLES.personPerEventPerDay,
					globals: [
						{ person: { id: "1" }, event: { event: "$pageview" } },
						{ person: { id: "1" }, event: { event: "$autocapture" } },
					],
				},
			])("should deduplicate $name on the same calendar day", ({ example, globals }) => {
				const fn = createHogFunction(example.masking);
				const invocations = globals.map((g) => invocation(fn, createGlobals(g)));
				const res1 = filter(invocations);
				expect(res1.notMasked).toHaveLength(invocations.length);
				expect(res1.masked).toHaveLength(0);
				const res2 = filter(invocations);
				expect(res2.notMasked).toHaveLength(0);
				expect(res2.masked).toHaveLength(invocations.length);
			});

			it("should allow events on different calendar days", () => {
				const item = invocation(
					createHogFunction(HOG_MASK_EXAMPLES.personPerDay.masking),
					createGlobals({ person: { id: "1" } }),
				);
				expect(filter([item]).notMasked).toHaveLength(1);
				expect(filter([item]).notMasked).toHaveLength(0);
				advanceTime(24 * 60 * 60 * 1000);
				expect(filter([item]).notMasked).toHaveLength(1);
			});
		});

		describe("ttl constraints", () => {
			const counterTtl = (fn: Fn): number => {
				const counters = [...store.counters].filter(([key]) => key.startsWith(`${fn.id}/`));
				expect(counters).toHaveLength(1);
				return ((counters[0]?.[1].expiresAt as number) - now) / 1000;
			};

			it("should default to 1 day when ttl is null", () => {
				const fn = createHogFunction({ ...HOG_MASK_EXAMPLES.all.masking, ttl: null });
				filter([invocation(fn)]);
				expect(counterTtl(fn)).toBe(60 * 60 * 24);
			});

			it("should cap at 1 day max", () => {
				const fn = createHogFunction({ ...HOG_MASK_EXAMPLES.all.masking, ttl: 60 * 60 * 24 * 365 });
				filter([invocation(fn)]);
				expect(counterTtl(fn)).toBe(60 * 60 * 24);
			});

			it("keeps at least a second", () => {
				expect(maskTtl({ ttl: 0 })).toBe(1);
			});
		});

		it("release() undoes exactly the claims a call made, so a replay is not masked", () => {
			const first = filter([invocation(hogFunctionAll), invocation(hogFunctionAll)]);
			expect(first.notMasked).toHaveLength(1);
			first.release();
			expect(filter([invocation(hogFunctionAll)]).notMasked).toHaveLength(1);
			expect(filter([invocation(hogFunctionAll)]).masked).toHaveLength(1);
		});
	});

	it("does not mask where the hash comes out empty or fails", () => {
		const masking = (source: string): Masking => ({
			ttl: 60,
			threshold: null,
			hash: source,
			bytecode: compileHog(source),
		});
		const empty = createHogFunction(masking("return person.properties.missing"));
		const throws = createHogFunction(masking("return nope()"));
		const items = [invocation(empty), invocation(empty), invocation(throws), invocation(throws)];
		expect(filter(items).notMasked).toHaveLength(4);
	});

	it("masks everything where the store fails", () => {
		const failing: MaskStore = {
			increment: () => {
				throw new Error("down");
			},
			release: () => undefined,
		};
		const fn = createHogFunction(HOG_MASK_EXAMPLES.all.masking);
		const res = filterByMasking(
			[invocation(fn)],
			(item) => ({ functionId: item.fn.id, masking: item.fn.masking, globals: item.globals }),
			failing,
			now,
		);
		expect(res.masked).toHaveLength(1);
	});

	it("counts the crossing of each threshold", () => {
		expect(allowedExecutions(1, 1, null)).toBe(1);
		expect(allowedExecutions(2, 1, null)).toBe(0);
		expect(allowedExecutions(3, 3, null)).toBe(1);
		expect(allowedExecutions(10, 10, 5)).toBe(2);
		expect(allowedExecutions(11, 1, 5)).toBe(1);
	});
});
