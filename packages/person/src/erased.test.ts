/** The erased ids' marks as an isolate holds them, read from a stand-in for the queue's object. */

import { describe, expect, it } from "vitest";
import { ERASED_FRESH_MS, ErasedGate, erasedKey } from "./erased.ts";
import type { ErasedMark, ErasedPage } from "./queue.ts";

const NOW = Date.parse("2026-11-02T12:00:00Z");
const tenant = { project_id: "p1", enabled: true, quota: null };

/** The object's marks, paged two at a time; counts its reads. */
function source(marks: ErasedMark[]) {
	const reads: number[] = [];
	return {
		reads,
		marks,
		down: false,
		erasedAfter(seq: number, now: number): Promise<ErasedPage> {
			reads.push(seq);
			if (this.down) return Promise.reject(new Error("down"));
			const past = this.marks.filter((mark) => mark.seq > seq && mark.until > now).slice(0, 2);
			return Promise.resolve({
				marks: past,
				next: past.length === 2 ? (past[1]?.seq ?? null) : null,
			});
		},
	};
}

const mark = async (seq: number, id: string, erasedAt = NOW, until = NOW + 1_000_000) => ({
	seq,
	key: await erasedKey("p1", id),
	erased_at: erasedAt,
	until,
});

describe("ErasedGate", () => {
	it("says which ids are erased, and when, reading every page once", async () => {
		const held = source([await mark(1, "a"), await mark(2, "b", NOW - 5), await mark(3, "c")]);
		const gate = new ErasedGate(
			() => held,
			() => NOW,
		);
		const erased = await gate.erasedAt(tenant, ["a", "b", "x"]);
		expect(Object.fromEntries(erased)).toEqual({ a: NOW, b: NOW - 5 });
		expect(held.reads).toEqual([0, 2]);
		// Another project's same id is not theirs.
		expect((await gate.erasedAt({ ...tenant, project_id: "p2" }, ["a"])).size).toBe(0);
	});

	it("reads again only once its marks are a while old, and then only what is new", async () => {
		let now = NOW;
		const held = source([await mark(1, "a")]);
		const gate = new ErasedGate(
			() => held,
			() => now,
		);
		await gate.erasedAt(tenant, ["a"]);
		held.marks.push(await mark(2, "b"));
		now += ERASED_FRESH_MS - 1;
		expect((await gate.erasedAt(tenant, ["b"])).size).toBe(0);
		now += 1;
		expect([...(await gate.erasedAt(tenant, ["a", "b"])).keys()].sort()).toEqual(["a", "b"]);
		expect(held.reads).toEqual([0, 1]);
	});

	it("forgets a mark once it has lapsed", async () => {
		let now = NOW;
		const held = source([await mark(1, "a", NOW, NOW + ERASED_FRESH_MS)]);
		const gate = new ErasedGate(
			() => held,
			() => now,
		);
		expect((await gate.erasedAt(tenant, ["a"])).size).toBe(1);
		now += ERASED_FRESH_MS;
		expect((await gate.erasedAt(tenant, ["a"])).size).toBe(0);
	});

	it("throws where the marks can't be read, never answering from stale ones", async () => {
		let now = NOW;
		const held = source([await mark(1, "a")]);
		const gate = new ErasedGate(
			() => held,
			() => now,
		);
		await gate.erasedAt(tenant, ["a"]);
		held.down = true;
		now += ERASED_FRESH_MS;
		await expect(gate.erasedAt(tenant, ["a"])).rejects.toThrow("down");
		held.down = false;
		expect((await gate.erasedAt(tenant, ["a"])).size).toBe(1);
	});
});

describe("ErasedGate, asked by one invocation after another", () => {
	/** An answer, or a failure where it took longer than a read that settles does. */
	const soon = <T>(answer: Promise<T>): Promise<T> =>
		Promise.race([
			answer,
			new Promise<T>((_resolve, reject) =>
				setTimeout(() => reject(new Error("waited on a read that never settles")), 250),
			),
		]);

	it("shares one read among an invocation's callers, a batch's messages asking at once", async () => {
		const held = source([await mark(1, "a"), await mark(2, "b"), await mark(3, "c")]);
		const gate = new ErasedGate(
			() => held,
			() => NOW,
		);
		const asked = gate.forInvocation();
		const answers = await Promise.all(
			["a", "b", "c", "x"].map((id) => asked.erasedAt(tenant, [id])),
		);
		expect(answers.map((erased) => erased.size)).toEqual([1, 1, 1, 0]);
		// Every page once, for all four.
		expect(held.reads).toEqual([0, 2]);
		// And the marks are the isolate's: the next invocation reads none while they are fresh.
		expect((await gate.forInvocation().erasedAt(tenant, ["b"])).size).toBe(1);
		expect(held.reads).toEqual([0, 2]);
	});

	it("fails every caller of the invocation whose read failed, and reads again for the next", async () => {
		const held = source([await mark(1, "a")]);
		held.down = true;
		const gate = new ErasedGate(
			() => held,
			() => NOW,
		);
		const asked = gate.forInvocation();
		const answers = await Promise.allSettled(["a", "b"].map((id) => asked.erasedAt(tenant, [id])));
		expect(answers.map((answer) => answer.status)).toEqual(["rejected", "rejected"]);
		expect(held.reads).toEqual([0]);
		held.down = false;
		expect((await gate.forInvocation().erasedAt(tenant, ["a"])).size).toBe(1);
	});

	it("never waits on a read another invocation began: one cancelled before its read settled holds no batch after it", async () => {
		const held = source([await mark(1, "a")]);
		// The first read is a cancelled invocation's: its promise never settles.
		let cancelled = true;
		const read = held.erasedAfter.bind(held);
		held.erasedAfter = (seq, now) => {
			if (!cancelled) return read(seq, now);
			cancelled = false;
			held.reads.push(seq);
			return new Promise<ErasedPage>(() => {});
		};
		const gate = new ErasedGate(
			() => held,
			() => NOW,
		);
		void gate.forInvocation().erasedAt(tenant, ["a"]);
		// The next invocation in the isolate, and one after it, each read for themselves.
		expect((await soon(gate.forInvocation().erasedAt(tenant, ["a"]))).size).toBe(1);
		expect(held.reads).toEqual([0, 0]);
		expect((await soon(gate.forInvocation().erasedAt(tenant, ["a", "x"]))).size).toBe(1);
		expect(held.reads).toEqual([0, 0]);
	});

	it("waits on no other caller's read asked as it is, either", async () => {
		const held = source([await mark(1, "a")]);
		let cancelled = true;
		const read = held.erasedAfter.bind(held);
		held.erasedAfter = (seq, now) => {
			if (!cancelled) return read(seq, now);
			cancelled = false;
			return new Promise<ErasedPage>(() => {});
		};
		const gate = new ErasedGate(
			() => held,
			() => NOW,
		);
		void gate.erasedAt(tenant, ["a"]);
		expect((await soon(gate.erasedAt(tenant, ["a"]))).size).toBe(1);
	});

	it("keeps the newest of two invocations' reads that ended out of order", async () => {
		let now = NOW;
		const held = source([await mark(1, "a")]);
		const waiting: Array<() => void> = [];
		const read = held.erasedAfter.bind(held);
		// Each read's first page is made when asked and answered only when let go; any after it at once.
		held.erasedAfter = (seq, at) => {
			const page = read(seq, at);
			return seq === 0
				? new Promise<ErasedPage>((resolve) => waiting.push(() => resolve(page)))
				: page;
		};
		const gate = new ErasedGate(
			() => held,
			() => now,
		);
		const first = gate.forInvocation().erasedAt(tenant, ["a"]);
		now += 500;
		held.marks.push(await mark(2, "b"));
		const second = gate.forInvocation().erasedAt(tenant, ["b"]);
		// The later one ends first, with the newer mark; then the earlier, which read only the first.
		waiting[1]?.();
		expect((await second).size).toBe(1);
		waiting[0]?.();
		expect((await first).size).toBe(1);
		expect(held.reads).toEqual([0, 0, 2]);
		// Fresh as of the later read, and past its mark: a while on, only what is newer is read.
		held.erasedAfter = read;
		now = NOW + 500 + ERASED_FRESH_MS - 1;
		expect((await gate.erasedAt(tenant, ["b"])).size).toBe(1);
		expect(held.reads).toEqual([0, 0, 2]);
		now += 1;
		await gate.erasedAt(tenant, ["a"]);
		expect(held.reads).toEqual([0, 0, 2, 2]);
	});
});
