import { describe, expect, it } from "vitest";
import { DestinationsState, RETENTION_MS } from "./object.ts";
import { nodeSql } from "./sql.fixture.ts";
import { WatcherState } from "./watcher.ts";

const NOW = Date.UTC(2026, 9, 2, 12, 30);

function tables(now = () => NOW) {
	return new DestinationsState(nodeSql(), now);
}

describe("the destinations object", () => {
	it("counts each mask for its window from its first count", () => {
		const state = tables();
		const mask = { functionId: "f", hash: "h", ttl: 60, increment: 2 };
		expect(state.admit({ states: [], masks: [mask] }, NOW).counts).toEqual([2]);
		expect(
			state.admit({ states: [], masks: [mask, { ...mask, hash: "other" }] }, NOW + 1000).counts,
		).toEqual([4, 2]);
		// The window does not slide: it ends 60 s after the first count.
		expect(state.admit({ states: [], masks: [mask] }, NOW + 60_000).counts).toEqual([2]);
	});

	it("counts a mask's invocation once, and answers it the same when its batch is delivered again", () => {
		const state = tables();
		const mask = { functionId: "f", hash: "h", ttl: 60, increment: 2, threshold: null };
		const first = { ...mask, invocations: ["a", "b"] };
		expect(state.admit({ states: [], masks: [first] }, NOW)).toMatchObject({
			counts: [2],
			allowed: [[true, false]],
		});
		// Delivered again, one more with them: the two counted are answered as they were.
		const again = { ...mask, increment: 3, invocations: ["a", "b", "c"] };
		expect(state.admit({ states: [], masks: [again] }, NOW + 1000)).toMatchObject({
			counts: [3],
			allowed: [[true, false, false]],
		});
		// With a threshold, as many of a batch as cross it, its first ones: the same again.
		const every = { functionId: "g", hash: "h", ttl: 60, increment: 5, threshold: 2 };
		const batch = { ...every, invocations: ["a", "b", "c", "d", "e"] };
		expect(state.admit({ states: [], masks: [batch] }, NOW).allowed).toEqual([
			[true, true, true, false, false],
		]);
		expect(state.admit({ states: [], masks: [batch] }, NOW + 1000)).toMatchObject({
			counts: [5],
			allowed: [[true, true, true, false, false]],
		});
		// Past its window a counter starts again, and what it answered is forgotten with it.
		expect(
			state.admit(
				{ states: [], masks: [{ ...first, increment: 1, invocations: ["b"] }] },
				NOW + 60_000,
			),
		).toMatchObject({ counts: [1], allowed: [[true]] });
		// A mask that names no invocations is counted as it always was.
		expect(state.admit({ states: [], masks: [{ ...mask, hash: "plain" }] }, NOW)).toMatchObject({
			counts: [2],
			allowed: [[]],
		});
	});

	it("reads states as effective, healthy where nothing is kept", () => {
		const state = tables();
		state.setStatus("forced", WatcherState.forcefully_disabled);
		expect(state.admit({ states: ["forced", "new"], masks: [] }, NOW).states).toEqual({
			forced: { state: WatcherState.disabled, tokens: 10_000 },
			new: { state: WatcherState.healthy, tokens: 10_000 },
		});
		// The status endpoint shows what was set.
		expect(state.statuses(["forced"]).forced?.state).toBe(WatcherState.forcefully_disabled);
	});

	it("spends runs' costs and moves states", () => {
		const state = tables();
		const slow = {
			functionId: "f",
			finished: true,
			timings: [{ kind: "hog" as const, duration_ms: 1000 }],
		};
		expect(
			state.report({ results: Array.from({ length: 10 }, () => slow), logs: [], metrics: [] }),
		).toEqual([]);
		expect(state.statuses(["f"]).f).toEqual({ state: WatcherState.healthy, tokens: 8100 });
		expect(
			state.report({ results: Array.from({ length: 10 }, () => slow), logs: [], metrics: [] }),
		).toEqual([{ id: "f", state: WatcherState.degraded, previousState: WatcherState.healthy }]);
	});

	it("keeps logs, newest first, filtered as PostHog filters them", () => {
		const state = tables();
		const log = (
			timestamp: number,
			level: "debug" | "info" | "warn" | "error",
			message: string,
			instanceId = "i1",
		) => ({
			functionId: "f",
			instanceId,
			timestamp,
			level,
			message,
		});
		state.report({
			results: [],
			logs: [
				log(NOW - 3000, "info", "Executing function"),
				log(NOW - 2000, "warn", "Fetch failed: 500 Server error", "i2"),
				log(NOW - 1000, "debug", "Function completed in 12ms."),
				log(NOW - 1000, "error", "Same millisecond, logged after"),
				{ ...log(NOW, "info", "another function's"), functionId: "g" },
			],
			metrics: [],
		});
		const all = state.logs("f", { limit: 50, after: NOW - 7 * 86_400_000 });
		expect(all.map((entry) => entry.message)).toEqual([
			"Same millisecond, logged after",
			"Function completed in 12ms.",
			"Fetch failed: 500 Server error",
			"Executing function",
		]);
		expect(all[0]).toEqual({
			log_source_id: "f",
			instance_id: "i1",
			timestamp: new Date(NOW - 1000).toISOString(),
			level: "ERROR",
			message: "Same millisecond, logged after",
		});
		const after = NOW - 7 * 86_400_000;
		expect(
			state.logs("f", { limit: 50, after, levels: ["warn", "ERROR"] }).map((e) => e.level),
		).toEqual(["ERROR", "WARN"]);
		expect(
			state.logs("f", { limit: 50, after, search: "FETCH" }).map((e) => e.instance_id),
		).toEqual(["i2"]);
		expect(state.logs("f", { limit: 50, after, instanceId: "i2" })).toHaveLength(1);
		expect(state.logs("f", { limit: 2, after })).toHaveLength(2);
		expect(state.logs("f", { limit: 50, after: NOW - 2000 })).toHaveLength(2);
		expect(state.logs("f", { limit: 50, after, before: NOW - 2000 })).toHaveLength(1);
	});

	it("adds metrics up by hour, broken down by kind or by name", () => {
		const state = tables();
		const hour = Math.floor(NOW / 3_600_000) * 3_600_000;
		state.report({
			results: [],
			logs: [],
			metrics: [
				{ functionId: "f", kind: "success", name: "succeeded", count: 2, timestamp: NOW },
				{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: NOW + 60_000 },
				{ functionId: "f", kind: "failure", name: "failed", count: 1, timestamp: NOW - 3_600_000 },
				{ functionId: "f", kind: "other", name: "filtered", count: 0, timestamp: NOW },
				{ functionId: "g", kind: "success", name: "succeeded", count: 9, timestamp: NOW },
			],
		});
		expect(state.metrics("f", { breakdownBy: "kind" })).toEqual([
			{ hour: hour - 3_600_000, breakdown: "failure", count: 1 },
			{ hour, breakdown: "success", count: 3 },
		]);
		expect(state.metrics("f", { breakdownBy: "name", kinds: ["success"] })).toEqual([
			{ hour, breakdown: "succeeded", count: 3 },
		]);
		expect(state.metrics("f", { breakdownBy: "kind", after: NOW })).toEqual([
			{ hour, breakdown: "success", count: 3 },
		]);
	});

	it("drops logs and metrics after 90 days, and masks past their window", () => {
		let now = NOW;
		const state = tables(() => now);
		state.report({
			results: [],
			logs: [{ functionId: "f", instanceId: "i", timestamp: NOW, level: "info", message: "old" }],
			metrics: [{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: NOW }],
		});
		state.admit(
			{ states: [], masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 1 }] },
			NOW,
		);
		now = NOW + RETENTION_MS + 3_600_000;
		state.prune(now);
		expect(state.logs("f", { limit: 50, after: 0 })).toEqual([]);
		expect(state.metrics("f", { breakdownBy: "kind" })).toEqual([]);
		expect(
			state.admit(
				{ states: [], masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 1 }] },
				now,
			).counts,
		).toEqual([1]);
	});
});
