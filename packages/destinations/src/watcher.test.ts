/**
 * PostHog's HogWatcher tests
 * (`nodejs/src/cdp/services/monitoring/hog-watcher.service.test.ts` at
 * `6e7cc9f`, MIT), over a map instead of Redis. Its tests of Redis itself
 * (reader fallback, buffering, key creation) have no counterpart here.
 */

import { beforeEach, describe, expect, it } from "vitest";
import type { Timing } from "./types.ts";
import {
	DEFAULT_WATCHER_CONFIG,
	MemoryWatcherStore,
	type StateChange,
	Watcher,
	type WatcherConfig,
	WatcherState,
} from "./watcher.ts";

// PostHog's test config disables automatically, as its non-production default does.
const CONFIG: WatcherConfig = { ...DEFAULT_WATCHER_CONFIG, automaticallyDisableFunctions: true };
const ID = "hog-function-id";

type Result = { functionId: string; finished: boolean; timings: Timing[] };

const createResult = (options: {
	id?: string;
	duration?: number;
	finished?: boolean;
	kind?: Timing["kind"];
}): Result => ({
	functionId: options.id ?? ID,
	finished: options.finished ?? true,
	timings: [{ kind: options.kind ?? "hog", duration_ms: options.duration ?? 0 }],
});

const fill = (count: number, result: Result): Result[] =>
	Array.from({ length: count }, () => result);

describe("Watcher", () => {
	let now: number;
	let store: MemoryWatcherStore;
	let watcher: Watcher;
	let changes: StateChange[];

	const make = (config: WatcherConfig) => new Watcher(store, config, () => now);
	const observe = (results: Result[]) => {
		const changed = watcher.observeResults(results);
		changes.push(...changed);
		return changed;
	};
	const advanceTime = (ms: number) => {
		now += ms;
	};

	beforeEach(() => {
		now = 1720000000000;
		store = new MemoryWatcherStore();
		watcher = make(CONFIG);
		changes = [];
	});

	describe("constructor", () => {
		it("should validate the bounds configuration", () => {
			expect(() =>
				make({
					...CONFIG,
					hogCostTimingLowerMs: 100,
					hogCostTimingUpperMs: 100,
					hogCostTiming: 1,
					asyncCostTimingLowerMs: 100,
					asyncCostTimingUpperMs: 100,
					asyncCostTiming: 1,
				}),
			).toThrow(
				"Lower bound for kind hog of 100ms must be lower than upper bound of 100ms. This is a configuration error.",
			);
		});
	});

	describe("observeResults", () => {
		const cases: [string, { cost: number; state: number }, Result[]][] = [
			[
				"should calculate cost and state for single default result",
				{ cost: 0, state: 1 },
				[createResult({})],
			],
			[
				"should calculate cost and state for multiple default results",
				{ cost: 0, state: 1 },
				[createResult({}), createResult({}), createResult({})],
			],
			[
				"should calculate cost and state for small durations",
				{ cost: 0, state: 1 },
				[
					createResult({ duration: 10 }),
					createResult({ duration: 20 }),
					createResult({ duration: 30 }),
				],
			],
			[
				"should calculate cost and state for medium durations",
				{ cost: 12, state: 1 },
				fill(3, createResult({ duration: 1000, kind: "async_function" })),
			],
			[
				"should calculate cost and state for single large duration",
				{ cost: 20, state: 1 },
				[createResult({ duration: 5000, kind: "async_function" })],
			],
			[
				"should calculate cost and state for single very large duration",
				{ cost: 40, state: 1 },
				[createResult({ duration: 10000, kind: "async_function" })],
			],
			[
				"should calculate cumulative cost and state for multiple large durations",
				{ cost: 141, state: 1 },
				[
					createResult({ duration: 5000, kind: "async_function" }),
					createResult({ duration: 10000, kind: "async_function" }),
					createResult({ duration: 20000, kind: "async_function" }),
				],
			],
		];

		it.each(cases)("%s", (_name, expected, results) => {
			observe(results);
			const result = watcher.persistedState(ID);
			expect(CONFIG.bucketSize - result.tokens).toEqual(expected.cost);
			expect(result.state).toEqual(expected.state);
		});

		it("should calculate costs per individual timing not based on total duration", () => {
			const result = createResult({ id: ID, kind: "async_function" });
			result.timings = [
				{ kind: "async_function", duration_ms: 90 },
				{ kind: "async_function", duration_ms: 90 },
				{ kind: "async_function", duration_ms: 90 },
			];
			observe([result]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(0);
		});

		it("should max out scores", () => {
			observe(fill(10000, createResult({ duration: 25000, kind: "async_function" })));
			// The overdraw drains the bucket; the denied cost moves the state.
			expect(watcher.persistedState(ID)).toEqual({ state: 3, tokens: 0 });

			observe(fill(10000, createResult({ id: "id2", kind: "async_function" })));
			expect(watcher.persistedState("id2")).toEqual({ state: 1, tokens: 10000 });
		});

		it("should refill over time", () => {
			observe(fill(3, createResult({ duration: 10000, kind: "async_function" })));
			expect(watcher.persistedState(ID).tokens).toBe(9880);
			advanceTime(1000);
			expect(watcher.persistedState(ID).tokens).toBe(9890);
			advanceTime(10000);
			expect(watcher.persistedState(ID).tokens).toBe(9990);
		});

		describe("onStateChange", () => {
			it("should trigger state change events", () => {
				watcher.clearLock(ID);
				observe(fill(10, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 1, tokens: 8100 });
				expect(changes).toHaveLength(0);

				watcher.clearLock(ID);
				observe(fill(10, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 2, tokens: 6200 });
				expect(changes).toEqual([
					{ id: ID, state: WatcherState.degraded, previousState: WatcherState.healthy },
				]);

				watcher.clearLock(ID);
				observe(fill(10, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 2, tokens: 4300 });
				expect(changes).toHaveLength(1);

				watcher.clearLock(ID);
				observe(fill(100, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 3, tokens: 0 });
				expect(changes).toHaveLength(2);
				expect(changes.at(-1)).toEqual({
					id: ID,
					state: WatcherState.disabled,
					previousState: WatcherState.degraded,
				});
			});

			it("should not transition to disabled if not enabled", () => {
				watcher = make({ ...CONFIG, automaticallyDisableFunctions: false });
				observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 2, tokens: 0 });
				expect(changes).toEqual([
					{ id: ID, state: WatcherState.degraded, previousState: WatcherState.healthy },
				]);

				observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
				expect(changes).toHaveLength(1);
			});

			it("should not automatically transition out of disabled", () => {
				observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 3, tokens: 0 });
				advanceTime(1000);
				expect(watcher.persistedState(ID)).toEqual({ state: 3, tokens: 10 });

				advanceTime(1000);
				observe([createResult({ duration: 10, kind: "hog" })]);
				expect(watcher.persistedState(ID)).toEqual({ state: 3, tokens: 20 });
				expect(changes).toHaveLength(1);
			});

			it("should not change states if recently changed", () => {
				watcher.setStates([[ID, WatcherState.healthy]]);
				observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID).state).toEqual(WatcherState.healthy);
				// Held for the lock's length.
				expect(store.get(ID)?.lockedUntil).toBe(Math.round(now / 1000) + CONFIG.stateLockTtl);
			});

			it("should not transition to a different state if forcefully set", () => {
				watcher.setStates([[ID, WatcherState.forcefully_degraded]], true);
				watcher.clearLock(ID);
				expect(watcher.persistedState(ID)).toEqual({ state: 11, tokens: 0 });
				observe(fill(1000, createResult({ duration: 1, kind: "hog" })));
				expect(watcher.persistedState(ID)).toEqual({ state: 11, tokens: 0 });
			});

			it("moves again once the lock has passed", () => {
				watcher.setStates([[ID, WatcherState.healthy]]);
				advanceTime(CONFIG.stateLockTtl * 1000);
				observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
				expect(watcher.persistedState(ID).state).toEqual(WatcherState.disabled);
			});
		});
	});

	describe("getPersistedStates", () => {
		it("should return healthy with full bucket for unknown function", () => {
			expect(watcher.persistedState("totally-unknown-function-id")).toEqual({
				state: WatcherState.healthy,
				tokens: 10000,
			});
		});

		it("should not create records on read-only access", () => {
			watcher.persistedState("never-executed-function");
			watcher.persistedState("never-executed-function");
			expect(store.get("never-executed-function")).toBeUndefined();
		});

		it("should cap refill at bucketSize after large time gap", () => {
			observe([createResult({ duration: 10000, kind: "async_function" })]);
			expect(watcher.persistedState(ID).tokens).toBeLessThan(10000);
			advanceTime(1_000_000_000);
			expect(watcher.persistedState(ID).tokens).toEqual(CONFIG.bucketSize);
		});

		it("should handle pool existing without ts", () => {
			store.put(ID, { pool: 5000, ts: null, expiresAt: null, state: null, lockedUntil: null });
			expect(watcher.persistedState(ID).tokens).toEqual(5000);
		});

		it("should handle ts existing without pool", () => {
			store.put(ID, {
				pool: null,
				ts: Math.round(now / 1000),
				expiresAt: null,
				state: null,
				lockedUntil: null,
			});
			expect(watcher.persistedState(ID).tokens).toEqual(CONFIG.bucketSize);
		});

		it("should return consistent results between write and read paths", () => {
			observe(fill(2, createResult({ duration: 5000, kind: "async_function" })));
			const state = watcher.persistedState(ID);
			expect(state.tokens).toBeLessThan(CONFIG.bucketSize);
			expect(state.tokens).toBeGreaterThan(0);
			expect(state.state).toEqual(WatcherState.healthy);
		});

		it("drops an idle bucket after twice its TTL, keeping the state", () => {
			observe(fill(1000, createResult({ duration: 1000, kind: "hog" })));
			advanceTime(CONFIG.ttl * 2 * 1000);
			expect(watcher.persistedState(ID)).toEqual({
				state: WatcherState.disabled,
				tokens: CONFIG.bucketSize,
			});
		});

		it("reads forced states as what they force", () => {
			watcher.setStates([
				["a", WatcherState.forcefully_degraded],
				["b", WatcherState.forcefully_disabled],
			]);
			expect(watcher.effectiveStates(["a", "b", "c"])).toEqual({
				a: { state: WatcherState.degraded, tokens: 10000 },
				b: { state: WatcherState.disabled, tokens: 10000 },
				c: { state: WatcherState.healthy, tokens: 10000 },
			});
			expect(Object.keys(watcher.allStates())).toEqual(["a", "b"]);
		});
	});

	describe("doStateChanges - with resetPool", () => {
		it("should change the state of a hog function", () => {
			expect(watcher.persistedState(ID)).toEqual({ state: WatcherState.healthy, tokens: 10000 });
			const changed = watcher.setStates([[ID, WatcherState.degraded]], true);
			expect(watcher.persistedState(ID)).toEqual({ state: WatcherState.degraded, tokens: 8000 });
			expect(changed).toEqual([
				{ id: ID, state: WatcherState.degraded, previousState: WatcherState.healthy },
			]);
		});

		it("should only trigger state change events if the state actually changed", () => {
			expect(watcher.setStates([[ID, WatcherState.degraded]], true)).toEqual([
				{ id: ID, state: WatcherState.degraded, previousState: WatcherState.healthy },
			]);
			expect(watcher.setStates([[ID, WatcherState.degraded]], true)).toEqual([]);
			expect(watcher.setStates([[ID, WatcherState.disabled]], true)).toEqual([
				{ id: ID, state: WatcherState.disabled, previousState: WatcherState.degraded },
			]);
			expect(watcher.setStates([[ID, WatcherState.disabled]], true)).toEqual([]);
		});
	});

	describe("observeAggregatedResults", () => {
		const fn = (functionId: string, totalDurationMs: number) => ({ functionId, totalDurationMs });

		it("charges no cost when the aggregate duration is below the lower bound", () => {
			watcher.observeAggregatedResults([fn(ID, 50)]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(0);
		});

		it("charges the full cost at the upper bound", () => {
			watcher.observeAggregatedResults([fn(ID, 550)]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(100);
		});

		it("scales cost with total VM time past the upper bound", () => {
			watcher.observeAggregatedResults([fn(ID, 1050)]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(200);
		});

		it("accumulates cost across observations for the same function", () => {
			watcher.observeAggregatedResults([fn(ID, 300), fn(ID, 300)]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(100);
		});

		it("marks a function degraded once its bucket drops to the threshold", () => {
			watcher.observeAggregatedResults([fn(ID, 10050)]);
			expect(watcher.persistedState(ID)).toEqual({ tokens: 8000, state: WatcherState.degraded });
		});

		it("charges each function independently", () => {
			watcher.observeAggregatedResults([fn(ID, 550), fn(`${ID}-other`, 50)]);
			expect(CONFIG.bucketSize - watcher.persistedState(ID).tokens).toEqual(100);
			expect(CONFIG.bucketSize - watcher.persistedState(`${ID}-other`).tokens).toEqual(0);
		});
	});
});
