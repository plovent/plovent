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
