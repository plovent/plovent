/**
 * The issues objects' calls tried again on a transient fault (`repeat.ts`):
 * a repeatable call on a fresh stub, at most three times; an overloaded
 * object's, another error's, or a call not safe to repeat, never; and a
 * project's issues listed whole through a shard's passing fault.
 */

import { describe, expect, it, vi } from "vitest";
import { again, CALL_ATTEMPTS, isTransient, REPEATABLE_CALLS, repeating } from "./repeat.ts";
import { ISSUE_SHARDS } from "./shards.ts";
import { IssuesDO } from "./store.ts";
import { objectIssueStore } from "./sharded.ts";

const fault = (message: string, flags: { retryable?: boolean; overloaded?: boolean }) =>
	Object.assign(new Error(message), flags);
const reset = () =>
	fault("Internal error in Durable Object storage caused object to be reset.", {
		retryable: true,
	});
const noWait = () => Promise.resolve();

describe("isTransient", () => {
	it("is a retryable fault's, not an overloaded object's or another error's", () => {
		expect(isTransient(reset())).toBe(true);
		expect(isTransient(fault("Network connection lost.", { retryable: true }))).toBe(true);
		expect(isTransient(fault("overloaded", { retryable: true, overloaded: true }))).toBe(false);
		expect(isTransient(new Error("no such issue"))).toBe(false);
		expect(isTransient("retryable")).toBe(false);
		expect(isTransient(null)).toBe(false);
	});
});

describe("again", () => {
	it("asks again through transient faults, waiting longer each time", async () => {
		const waits: number[] = [];
		let calls = 0;
		const answer = await again(
			async () => {
				calls++;
				if (calls < CALL_ATTEMPTS) throw reset();
				return "listed";
			},
			async (ms) => {
				waits.push(ms);
			},
			() => 0.99,
		);
		expect(answer).toBe("listed");
		expect(calls).toBe(CALL_ATTEMPTS);
		expect(waits).toEqual([99, 198]);
	});

	it("says in the log what a recovered call came through, and nothing for a clean one", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			let calls = 0;
			await again(async () => (++calls === 1 ? Promise.reject(reset()) : "listed"), noWait);
			await again(async () => "listed", noWait);
			expect(warn.mock.calls).toEqual([
				[
					"issues call recovered on try 2",
					["Internal error in Durable Object storage caused object to be reset."],
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("throws the last fault once the attempts are spent", async () => {
		let calls = 0;
		await expect(
			again(async () => {
				calls++;
				throw reset();
			}, noWait),
		).rejects.toThrow("caused object to be reset");
		expect(calls).toBe(CALL_ATTEMPTS);
	});

	it("never asks an overloaded object again, nor after another error", async () => {
		for (const error of [
			fault("overloaded", { retryable: true, overloaded: true }),
			new Error("refused"),
		]) {
			let calls = 0;
			await expect(
				again(async () => {
					calls++;
					throw error;
				}, noWait),
			).rejects.toBe(error);
			expect(calls).toBe(1);
		}
	});
});

/** A stub whose first `failures` calls of any method fault, counting opens and calls. */
function fakeStubs(failures: number) {
	const seen = { opens: 0, calls: [] as string[] };
	let left = failures;
	const open = () => {
		const stub = ++seen.opens;
		const call = (name: string) => async (arg?: unknown) => {
			seen.calls.push(`${name}@${stub}`);
			if (left > 0) {
				left--;
				throw reset();
			}
			return { name, arg };
		};
		return { id: `stub-${stub}`, listIssues: call("listIssues"), setStatus: call("setStatus") };
	};
	return { seen, open };
}

describe("repeating", () => {
	it("asks a repeatable call again on a stub opened afresh", async () => {
		const { seen, open } = fakeStubs(1);
		const stub = repeating(open, noWait);
		await expect(stub.listIssues()).resolves.toEqual({ name: "listIssues", arg: undefined });
		expect(seen.calls).toEqual(["listIssues@1", "listIssues@2"]);
	});

	it("leaves a call not safe to repeat, and properties, as the stub has them", async () => {
		const { seen, open } = fakeStubs(1);
		const stub = repeating(open, noWait);
		expect(stub.id).toBe("stub-1");
		await expect(stub.setStatus(["issue"])).rejects.toThrow("reset");
		expect(seen.calls).toEqual(["setStatus@1"]);
		expect(seen.opens).toBe(1);
	});

	it("names only the object's own methods, every one of which the runtime takes", () => {
		for (const name of REPEATABLE_CALLS) {
			expect(typeof IssuesDO.prototype[name]).toBe("function");
		}
		expect(REPEATABLE_CALLS).not.toContain("setStatus");
		expect(REPEATABLE_CALLS).not.toContain("claimDiagnosis");
	});
});

describe("objectIssueStore", () => {
	it("lists a project's issues whole through one shard's passing fault", async () => {
		const opened: string[] = [];
		let faulted = false;
		const namespace = {
			getByName(name: string) {
				opened.push(name);
				return {
					listIssues: async () => {
						if (name.startsWith(`issue-shard:${ISSUE_SHARDS}:7:`) && !faulted) {
							faulted = true;
							throw reset();
						}
						return [];
					},
				};
			},
		};
		const store = objectIssueStore(namespace as never, "project-1");
		await expect(store.listIssues()).resolves.toEqual([]);
		expect(faulted).toBe(true);
		// Every shard once, the faulted one again on a fresh stub.
		expect(opened.length).toBe(ISSUE_SHARDS + 1);
	});
});
