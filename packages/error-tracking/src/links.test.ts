import { describe, expect, it } from "vitest";
import { LinkGathering } from "./links.ts";
import type { LinkItem } from "./process.ts";
import { exceptionProcessor } from "./processor.ts";
import { type IssueStore, memoryIssueStore } from "./store.ts";

const NOW = Date.UTC(2026, 9, 30, 12);

const item = (fingerprint: string): LinkItem => ({
	fingerprint,
	newIssueId: crypto.randomUUID(),
	name: "TypeError",
	description: fingerprint,
	firstSeen: NOW,
});

/** A memory store that counts its link calls and the items each carried. */
function counted(store: IssueStore = memoryIssueStore()) {
	const calls: number[] = [];
	const counting: IssueStore = {
		...store,
		link: (items, now) => {
			calls.push(items.length);
			return store.link(items, now);
		},
	};
	return { store: counting, calls };
}

describe("a batch's links", () => {
	it("go to the issue store in one call, each caller given its own outcomes", async () => {
		const { store, calls } = counted();
		const gathering = new LinkGathering(5);
		const [first, second] = await Promise.all([
			gathering.link("p", store, [item("a"), item("b")], NOW),
			gathering.link("p", store, [item("a")], NOW + 1),
		]);
		expect(calls).toEqual([3]);
		expect(first).toHaveLength(2);
		expect(second).toHaveLength(1);
		// The same fingerprint in two requests is one issue, made once.
		expect(second?.[0]?.issueId).toBe(first?.[0]?.issueId);
		expect([first?.[0]?.created, second?.[0]?.created].filter(Boolean)).toHaveLength(1);
		expect(first?.[1]?.issueId).not.toBe(first?.[0]?.issueId);
	});

	it("go in a call a project", async () => {
		const one = counted();
		const two = counted();
		const gathering = new LinkGathering(5);
		await Promise.all([
			gathering.link("p", one.store, [item("a")], NOW),
			gathering.link("q", two.store, [item("a")], NOW),
		]);
		expect(one.calls).toEqual([1]);
		expect(two.calls).toEqual([1]);
	});

	it("go at once when a call is full, the rest in the next", async () => {
		const { store, calls } = counted();
		const gathering = new LinkGathering(5, 3);
		await Promise.all([
			gathering.link("p", store, [item("a"), item("b")], NOW),
			gathering.link("p", store, [item("c"), item("d")], NOW),
			gathering.link("p", store, [item("e")], NOW),
		]);
		expect(calls).toEqual([4, 1]);
	});

	it("fail together where their call fails", async () => {
		const store: IssueStore = {
			...memoryIssueStore(),
			link: () => Promise.reject(new Error("object unreachable")),
		};
		const gathering = new LinkGathering(5);
		const results = await Promise.allSettled([
			gathering.link("p", store, [item("a")], NOW),
			gathering.link("p", store, [item("b")], NOW),
		]);
		expect(results.map((one) => one.status)).toEqual(["rejected", "rejected"]);
	});
});

describe("the exception processor", () => {
	const exception = (value: string) => ({
		uuid: crypto.randomUUID(),
		timestamp: NOW,
		properties: {
			$exception_list: [{ type: "TypeError", value, mechanism: { handled: false } }],
		},
	});

	it("links a consumer batch's requests in one call, and a request without one alone", async () => {
		const { store, calls } = counted();
		const processor = exceptionProcessor({ issues: () => store, now: () => NOW });
		const batch = {};
		await Promise.all([
			processor.process("p", [exception("x is undefined")], { origin: null, batch }),
			processor.process("p", [exception("y is undefined")], { origin: null, batch }),
		]);
		expect(calls).toEqual([2]);
		await Promise.all([
			processor.process("p", [exception("x is undefined")], { origin: null }),
			processor.process("p", [exception("y is undefined")], { origin: null }),
		]);
		expect(calls).toEqual([2, 1, 1]);
	});

	it("reads a project's rules once for a batch whose messages start together", async () => {
		const memory = memoryIssueStore();
		let reads = 0;
		const store: IssueStore = {
			...memory,
			rules: () => {
				reads++;
				return memory.rules();
			},
		};
		const processor = exceptionProcessor({ issues: () => store, now: () => NOW });
		const batch = {};
		await Promise.all(
			["a", "b", "c"].map((value) =>
				processor.process("p", [exception(`${value} is undefined`)], { origin: null, batch }),
			),
		);
		expect(reads).toBe(1);
	});
});
