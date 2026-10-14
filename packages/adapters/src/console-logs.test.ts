/**
 * Console lines to their stream: as RFC 3339, and a request's worth cut into
 * sends well inside the stream's 5 MB.
 */

import type { ConsoleLogRow } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { type ConsoleLogRecord, PipelinesConsoleLogSink } from "./console-logs.ts";

const line = (message: string): ConsoleLogRow => ({
	project_id: "p1",
	session_id: "s1",
	distinct_id: "d1",
	person_id: "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6",
	timestamp: Date.parse("2026-10-01T21:32:37.034Z"),
	level: "info",
	message,
	block_key: "recordings/30d/p1/s1/k",
	retention_period_days: 30,
});

function stream() {
	const sends: ConsoleLogRecord[][] = [];
	return { sends, send: async (records: ConsoleLogRecord[]) => void sends.push(records) };
}

describe("PipelinesConsoleLogSink", () => {
	it("sends each line with its time as RFC 3339", async () => {
		const to = stream();
		await new PipelinesConsoleLogSink(to).emit([line('"a log line"')]);
		expect(to.sends).toEqual([
			[{ ...line('"a log line"'), timestamp: "2026-10-01T21:32:37.034Z" }],
		]);
	});

	it("cuts many long lines into sends of 4 MB at most, in order", async () => {
		const to = stream();
		// 300 lines of 30,000 characters: 9 MB.
		const rows = Array.from({ length: 300 }, (_, i) => line(`${i} ${"x".repeat(30_000)}`));
		await new PipelinesConsoleLogSink(to).emit(rows);
		expect(to.sends.length).toBe(3);
		for (const send of to.sends) {
			expect(new TextEncoder().encode(JSON.stringify(send)).length).toBeLessThanOrEqual(4_000_000);
		}
		expect(to.sends.flat().map((record) => record.message.split(" ")[0])).toEqual(
			rows.map((_, i) => String(i)),
		);
	});

	it("sends nothing for no lines", async () => {
		const to = stream();
		await new PipelinesConsoleLogSink(to).emit([]);
		expect(to.sends).toEqual([]);
	});
});
