/**
 * The rollup loop, against a fake engine.
 *
 * The interesting behaviour is all in what the loop does when an answer is
 * not straightforward: a slice that comes back full, a send that fails, a
 * present that has not settled yet. Those are the cases where getting it wrong
 * loses events permanently and silently, so they are what this file is mostly
 * about.
 */

import { MAX_LIMIT, type QueryEngine, type QueryPlan, type QueryResult } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { type RollupRecord, runRollup, toRollupRecord } from "./job.ts";
import { MemoryCursor } from "./memory.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-09-20T12:00:00.000Z");

/** An engine that answers from a function of the slice it is asked for. */
class FakeEngine implements QueryEngine {
	readonly asked: Array<{ from: number; to: number; shard: string | null }> = [];

	private readonly answer: (
		from: number,
		to: number,
		shard: string | null,
	) => Array<Record<string, unknown>>;

	constructor(
		answer: (from: number, to: number, shard: string | null) => Array<Record<string, unknown>>,
	) {
		this.answer = answer;
	}

	async run(plan: QueryPlan): Promise<QueryResult> {
		const range = [...plan.sql.matchAll(/TIMESTAMP '([^']+)'/g)].map((m) =>
			Date.parse(`${(m[1] as string).replace(" ", "T")}Z`),
		);
		const [from, to] = [range[0] as number, range[1] as number];
		// `person_key >= '0a'` — the shard bound, when the plan carries one.
		const shard = /person_key >= '([0-9a-f]+)'/.exec(plan.sql)?.[1] ?? null;
		this.asked.push({ from, to, shard });
		return { rows: this.answer(from, to, shard) };
	}
}

class FakeStream {
	readonly sent: RollupRecord[][] = [];
	failNext = 0;

	async send(records: RollupRecord[]): Promise<void> {
		if (this.failNext > 0) {
			this.failNext--;
			throw new Error("stream refused");
		}
		this.sent.push(records);
	}
}

function row(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
	return {
		project_id: "proj_1",
		day: "2026-09-20 00:00:00",
		person_key: "0123456789abcdef",
		event: "$pageview",
		events: 3,
		first_ts: "2026-09-20 10:00:00",
		last_ts: "2026-09-20 10:30:00",
		arrived: "2026-09-20 10:00:00",
		...overrides,
	};
}

const deps = (engine: QueryEngine, stream: FakeStream, cursor: MemoryCursor, options = {}) => ({
	engine,
	stream,
	cursor,
	now: () => NOW,
	options: { settle_ms: 15 * MINUTE, slice_ms: 5 * MINUTE, max_slices: 4, ...options },
});

describe("runRollup", () => {
	it("walks forward a slice at a time and moves the watermark with it", async () => {
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine(() => [row()]);
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor));

		expect(report.slices).toBe(4);
		expect(report.stopped).toBe("max_slices");
		expect(cursor.advances).toEqual([
			start + 5 * MINUTE,
			start + 10 * MINUTE,
			start + 15 * MINUTE,
			start + 20 * MINUTE,
		]);
		// Consecutive and disjoint, which is what counts each event once: every
		// slice begins exactly where the one before it ended, with no gap and no
		// overlap.
		expect(engine.asked[0]?.from).toBe(start);
		for (const [index, asked] of engine.asked.entries()) {
			expect(asked.to).toBeGreaterThan(asked.from);
			if (index > 0) expect(asked.from).toBe(engine.asked[index - 1]?.to);
		}
		expect(engine.asked.at(-1)?.to).toBe(report.watermark);
	});

	it("stays clear of the present, where partitions are still being written", async () => {
		const engine = new FakeEngine(() => []);
		const cursor = new MemoryCursor(NOW - 20 * MINUTE);
		const report = await runRollup(deps(engine, new FakeStream(), cursor));

		// Settle is 15 minutes, so only the first five may be read.
		expect(report.stopped).toBe("caught_up");
		expect(engine.asked).toHaveLength(1);
		expect(engine.asked[0]?.to).toBe(NOW - 15 * MINUTE);
	});

	it("does nothing at all when it is already caught up", async () => {
		const engine = new FakeEngine(() => [row()]);
		const cursor = new MemoryCursor(NOW - MINUTE);
		const report = await runRollup(deps(engine, new FakeStream(), cursor));

		expect(report).toMatchObject({ slices: 0, rows: 0, stopped: "caught_up" });
		expect(engine.asked).toHaveLength(0);
		expect(cursor.advances).toEqual([]);
	});

	it("narrows a slice that came back full, rather than writing a truncated one", async () => {
		const start = NOW - 60 * MINUTE;
		// Anything wider than 2 minutes overflows; narrower is fine.
		const engine = new FakeEngine((from, to) =>
			to - from > 2 * MINUTE
				? Array.from({ length: MAX_LIMIT }, () => row())
				: [row({ events: 1 })],
		);
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor, { max_slices: 1 }));

		expect(report.narrowed).toBe(2); // 5 min -> 2.5 -> 1.25
		expect(report.slices).toBe(1);
		// The watermark moved by the *narrowed* width, not the width it wanted.
		expect(cursor.advances).toEqual([start + 75_000]);
		expect(stream.sent.flat()).toHaveLength(1);
	});

	it("splits by person_key when the narrowest slice is still too dense", async () => {
		// The case a real deployment hit: 30 seconds of a 3,000 events/s stream
		// rolls up to ~28,000 rows, nearly three times the ceiling, at the
		// narrowest slice the job will cut. Time cannot narrow it further; the
		// key can.
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine((_from, _to, shard) =>
			shard === null
				? Array.from({ length: MAX_LIMIT }, () => row())
				: [row({ person_key: `${shard}00000000000000` })],
		);
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor, { max_slices: 1 }));

		expect(report.stopped).not.toBe("too_dense");
		expect(report.slices).toBe(1);
		// Sixteen shards, each contributing its row.
		expect(stream.sent.flat()).toHaveLength(16);
		const shards = engine.asked.filter((a) => a.shard !== null).map((a) => a.shard);
		expect(shards).toEqual([..."0123456789abcdef"]);
		// And the watermark moved past the whole window, once.
		expect(cursor.advances).toHaveLength(1);
	});

	it("refuses a shard that is itself too dense, rather than splitting again", async () => {
		// Splitting a second time was tried against a real deployment: 256
		// queries made R2 SQL answer `Too many requests`, and since a failed
		// slice does not advance the watermark the next tick repeated all 256.
		// Sixteen is the ceiling, and past it the job says so.
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine((_from, _to, shard) =>
			shard === null || shard.length < 2
				? Array.from({ length: MAX_LIMIT }, () => row())
				: [row({ person_key: `${shard}0000000000000` })],
		);
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);
		const report = await runRollup(deps(engine, stream, cursor, { max_slices: 1 }));

		expect(report.stopped).toBe("too_dense");
		expect(stream.sent).toEqual([]);
		expect(cursor.advances).toEqual([]);
		// Sixteen shards tried at most, never 256.
		expect(engine.asked.filter((a) => a.shard !== null).length).toBeLessThanOrEqual(16);
	});

	it("refuses rather than guess when even the finest split is full", async () => {
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine(() => Array.from({ length: MAX_LIMIT }, () => row()));
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor, { max_slices: 1 }));

		expect(report.stopped).toBe("too_dense");
		expect(stream.sent).toEqual([]);
		expect(cursor.advances).toEqual([]);
	});

	it("stops rather than write a slice it cannot read whole", async () => {
		const start = NOW - 60 * MINUTE;
		// Full at every width, including the narrowest allowed.
		const engine = new FakeEngine(() => Array.from({ length: MAX_LIMIT }, () => row()));
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor, { min_slice_ms: 30_000 }));

		expect(report.stopped).toBe("too_dense");
		// Nothing written, and the watermark did not move: the slice is still
		// there to be retried, rather than silently under-counted or skipped.
		expect(stream.sent).toEqual([]);
		expect(cursor.advances).toEqual([]);
		expect(report.watermark).toBe(start);
	});

	it("leaves the watermark alone when the send fails", async () => {
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine(() => [row()]);
		const stream = new FakeStream();
		stream.failNext = 1;
		const cursor = new MemoryCursor(start);

		await expect(runRollup(deps(engine, stream, cursor))).rejects.toThrow("stream refused");
		// The next run repeats the slice, which is the whole point of not moving.
		expect(cursor.advances).toEqual([]);
		expect(await cursor.read()).toBe(start);
	});

	it("advances past an empty slice without sending anything", async () => {
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine(() => []);
		const stream = new FakeStream();
		const cursor = new MemoryCursor(start);

		const report = await runRollup(deps(engine, stream, cursor, { max_slices: 2 }));

		expect(report.rows).toBe(0);
		expect(stream.sent).toEqual([]);
		// A quiet hour must not stall the watermark, or the job never catches up.
		expect(cursor.advances).toEqual([start + 5 * MINUTE, start + 10 * MINUTE]);
	});

	it("stamps every row with the hour its events arrived in, whichever slice read it", async () => {
		// Two slices of the job's own, one arrival hour: the rows agree on it.
		const start = NOW - 60 * MINUTE;
		const engine = new FakeEngine(() => [row({ arrived: "2026-09-20 10:00:00" })]);
		const stream = new FakeStream();
		await runRollup(deps(engine, stream, new MemoryCursor(start), { max_slices: 2 }));

		expect(stream.sent[0]?.[0]?.slice).toBe("2026-09-20T10:00:00.000Z");
		expect(stream.sent[1]?.[0]?.slice).toBe("2026-09-20T10:00:00.000Z");
	});

	it("counts the events it rolled up, not only the rows", async () => {
		const engine = new FakeEngine(() => [row({ events: 7 }), row({ events: 5 })]);
		const report = await runRollup(
			deps(engine, new FakeStream(), new MemoryCursor(NOW - 60 * MINUTE), { max_slices: 2 }),
		);
		expect(report.rows).toBe(4);
		expect(report.events).toBe(24);
	});

	it("stops when its time budget runs out, leaving the rest for the next tick", async () => {
		let clock = NOW;
		const engine = new FakeEngine(() => {
			clock += 900;
			return [row()];
		});
		const cursor = new MemoryCursor(NOW - 60 * MINUTE);
		const report = await runRollup({
			engine,
			stream: new FakeStream(),
			cursor,
			now: () => clock,
			options: { settle_ms: 15 * MINUTE, slice_ms: 5 * MINUTE, max_slices: 50, budget_ms: 3_000 },
		});

		expect(report.stopped).toBe("budget");
		expect(report.slices).toBeGreaterThan(0);
		expect(report.slices).toBeLessThan(50);
	});
});

describe("toRollupRecord", () => {
	it("turns the engine's timestamps into RFC 3339, whatever shape they arrived in", () => {
		const record = toRollupRecord(
			row({ day: "2026-09-20 00:00:00", first_ts: "2026-09-20 10:00:00" }),
		);
		expect(record.day).toBe("2026-09-20T00:00:00.000Z");
		expect(record.first_ts).toBe("2026-09-20T10:00:00.000Z");
	});

	it("stamps the hour the events arrived in, not the range the job read them in", () => {
		// That hour is what readers and reconciliation place the row by; the
		// watermark's range is an accident of when the job ran.
		const record = toRollupRecord(row({ arrived: "2026-09-20 11:00:00" }));
		expect(record.slice).toBe("2026-09-20T11:00:00.000Z");
	});

	it("takes a timestamp that already says it is UTC", () => {
		expect(toRollupRecord(row({ day: "2026-09-20T00:00:00Z" })).day).toBe(
			"2026-09-20T00:00:00.000Z",
		);
	});

	it("reads a count that came back as a string, as an aggregate may", () => {
		expect(toRollupRecord(row({ events: "42" })).events).toBe(42);
	});

	it("keeps a sampled person's least weight, and none for a person kept whole", () => {
		expect(toRollupRecord(row({ sample_interval: "3" })).sample_interval).toBe(3);
		expect(toRollupRecord(row({ sample_interval: null })).sample_interval).toBeNull();
	});
});
