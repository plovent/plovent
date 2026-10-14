/**
 * The destinations object's lists within a Durable Object's SQL limits,
 * over the stand-in that holds `node:sqlite` to them: a function's logs and
 * metrics filtered by lists of any length, each bound as one JSON array, and
 * a log search past SQLite's 50-byte LIKE pattern found as written.
 */

import { describe, expect, it } from "vitest";
import { MAX_LOG_LENGTH, sanitizeLogMessage } from "./logs.ts";
import { DestinationsState } from "./object.ts";
import { nodeSql } from "./sql.fixture.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const HOUR = 3_600_000;

/** 150 values, the first one written: past the 100 a statement binds. */
const many = (first: string) => [first, ...Array.from({ length: 149 }, (_, i) => `${first}-${i}`)];

const LONG = `fetch https://hooks.example.com/${"a".repeat(40)} answered 503`;

describe("the destinations object, past a statement's 100 values", () => {
	it("filters a function's logs by 150 levels, and searches past a LIKE pattern", () => {
		const state = new DestinationsState(nodeSql(), () => NOW);
		state.report({
			results: [],
			logs: [
				{ functionId: "fn", instanceId: "i-1", timestamp: NOW, level: "error", message: LONG },
				{ functionId: "fn", instanceId: "i-1", timestamp: NOW + 1, level: "info", message: "ok" },
			],
			metrics: [],
		});
		const query = { limit: 100, after: NOW - 1 };
		expect(state.logs("fn", { ...query, levels: many("ERROR") }).map((line) => line.level)).toEqual(
			["ERROR"],
		);
		expect(state.logs("fn", { ...query, search: LONG.toUpperCase() })).toHaveLength(1);
	});

	it("keeps a log line made any way no longer than one `sanitizeLogMessage` leaves", () => {
		const state = new DestinationsState(nodeSql(), () => NOW);
		// 3 MB, which one row refuses whole: a line queued by a path that did not cut it.
		const message = `Error executing function: ${"q".repeat(3_000_000)}`;
		state.report({
			results: [],
			logs: [{ functionId: "fn", instanceId: "i-1", timestamp: NOW, level: "error", message }],
			metrics: [],
		});
		const [line] = state.logs("fn", { limit: 10, after: NOW - 1 });
		expect(line?.message).toBe(sanitizeLogMessage([message]));
		expect(line?.message).toHaveLength(MAX_LOG_LENGTH + "... (truncated)".length);
	});

	it("breaks a function's metrics down by 150 names and 150 kinds", () => {
		const state = new DestinationsState(nodeSql(), () => NOW);
		state.report({
			results: [],
			logs: [],
			metrics: [
				{ functionId: "fn", kind: "success", name: "succeeded", count: 3, timestamp: NOW },
				{ functionId: "fn", kind: "failure", name: "failed", count: 1, timestamp: NOW },
			],
		});
		const hour = Math.floor(NOW / HOUR) * HOUR;
		expect(state.metrics("fn", { breakdownBy: "name", names: many("succeeded") })).toEqual([
			{ hour, breakdown: "succeeded", count: 3 },
		]);
		expect(state.metrics("fn", { breakdownBy: "kind", kinds: many("failure") })).toEqual([
			{ hour, breakdown: "failure", count: 1 },
		]);
	});
});
