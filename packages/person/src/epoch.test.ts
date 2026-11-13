/**
 * A project's erasure epoch as a location reads it: from its own copy, from
 * the queue's object once that copy is old, and at once where the erasure
 * was taken; and what stands in for it where no queue keeps one.
 */

import { describe, expect, it, vi } from "vitest";
import {
	EPOCH_FRESH_MS,
	type EpochSource,
	epochMoved,
	erasureEpoch,
	LOCAL_EPOCH_SECONDS,
	NO_CACHE_MS,
} from "./epoch.ts";
import { memoryCache } from "../test/cache.ts";

const T = Date.parse("2026-11-12T12:00:00Z");

/** The queue's object, as far as an epoch goes: what it holds, and how often it was asked. */
function object(start = 0) {
	const epochs = new Map<string, number>();
	let asks = 0;
	const source: EpochSource = {
		epochOf: async (project) => {
			asks++;
			return epochs.get(project) ?? start;
		},
	};
	return {
		source: () => source,
		move: (project: string, to: number) => void epochs.set(project, to),
		asks: () => asks,
	};
}

describe("a location's copy of the epoch", () => {
	it("asks the object once, then reads its copy until that is a minute old", async () => {
		let now = T;
		const queue = object();
		const read = erasureEpoch("shop", { cache: memoryCache(() => now), source: queue.source });
		expect(await read()).toBe("0");
		expect(await read()).toBe("0");
		now += EPOCH_FRESH_MS - 1;
		expect(await read()).toBe("0");
		expect(queue.asks()).toBe(1);
		now += 1;
		expect(await read()).toBe("0");
		expect(queue.asks()).toBe(2);
	});

	it("reads an erasure taken elsewhere once its copy is old, and no sooner", async () => {
		let now = T;
		const queue = object(5);
		const read = erasureEpoch("shop", { cache: memoryCache(() => now), source: queue.source });
		expect(await read()).toBe("5");
		// Another location took an erasure: the object's epoch has moved, this copy has not.
		queue.move("shop", 9);
		now += EPOCH_FRESH_MS - 1_000;
		expect(await read()).toBe("5");
		now += 1_000;
		expect(await read()).toBe("9");
	});

	it("reads one taken here at once, from the copy the erasure replaced, without asking", async () => {
		const now = T;
		const queue = object(5);
		const cache = memoryCache(() => now);
		const read = erasureEpoch("shop", { cache, source: queue.source });
		expect(await read()).toBe("5");
		queue.move("shop", 9);
		await epochMoved(cache, "shop", 9);
		expect(await read()).toBe("9");
		expect(queue.asks()).toBe(1);
	});

	it("keeps each project's apart", async () => {
		const queue = object();
		const cache = memoryCache(() => T);
		queue.move("shop", 7);
		queue.move("blog", 3);
		expect(await erasureEpoch("shop", { cache, source: queue.source })()).toBe("7");
		expect(await erasureEpoch("blog", { cache, source: queue.source })()).toBe("3");
		await epochMoved(cache, "shop", 8);
		expect(await erasureEpoch("shop", { cache, source: queue.source })()).toBe("8");
		expect(await erasureEpoch("blog", { cache, source: queue.source })()).toBe("3");
	});

	it("never puts what the object said before an erasure over the copy the erasure left", async () => {
		const cache = memoryCache(() => T);
		let answer: (epoch: number) => void = () => {};
		const asked = new Promise<number>((resolve) => {
			answer = resolve;
		});
		let asks = 0;
		const read = erasureEpoch("shop", {
			cache,
			source: () => ({
				epochOf: () => {
					asks++;
					return asked;
				},
			}),
		});
		// A question finds no copy and asks the object; the erasure's hiding commits meanwhile.
		const reading = read();
		await vi.waitFor(() => expect(asks).toBe(1));
		await epochMoved(cache, "shop", 9);
		answer(5);
		expect(await reading).toBe("9");
		expect(await read()).toBe("9");
		expect(asks).toBe(1);
	});

	it("is null where the object cannot be asked, and keeps no copy of that", async () => {
		const cache = memoryCache(() => T);
		let down = true;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const read = erasureEpoch("shop", {
			cache,
			source: () => ({
				epochOf: async () => {
					if (down) throw new Error("the object is overloaded");
					return 4;
				},
			}),
		});
		expect(await read()).toBeNull();
		down = false;
		expect(await read()).toBe("4");
		error.mockRestore();
	});

	it("asks the object nothing where the location's cache keeps nothing, as on an address it does not serve", async () => {
		// No answer is kept there either: an epoch would key nothing, at a call to the object a question.
		const queue = object(5);
		const puts: string[] = [];
		const keepsNothing = {
			match: async () => undefined,
			put: async (key: Request) => void puts.push(new URL(key.url).pathname),
			delete: async () => false,
		} as unknown as Cache;
		const clock = vi.spyOn(Date, "now").mockReturnValue(T);
		const read = erasureEpoch("shop", { cache: keepsNothing, source: queue.source });
		expect(await read()).toBeNull();
		expect(await read()).toBeNull();
		expect(await erasureEpoch("blog", { cache: keepsNothing, source: queue.source })()).toBeNull();
		expect(queue.asks()).toBe(0);
		// Tried once, by a mark of its own, not once a question.
		expect(puts).toEqual(["/~trial"]);
		// And again in a while: a cache that failed once may keep by then.
		clock.mockReturnValue(T + NO_CACHE_MS);
		expect(await read()).toBeNull();
		expect(puts).toEqual(["/~trial", "/~trial"]);
		expect(queue.asks()).toBe(0);
		clock.mockRestore();
	});

	it("asks the object each time where the location has no cache", async () => {
		const queue = object(2);
		const read = erasureEpoch("shop", { source: queue.source });
		expect(await read()).toBe("2");
		queue.move("shop", 3);
		expect(await read()).toBe("3");
		expect(queue.asks()).toBe(2);
	});
});

describe("without a queue", () => {
	it("is the location's own mark, the same until an erasure taken here replaces it", async () => {
		const cache = memoryCache(() => T);
		const read = erasureEpoch("shop", { cache });
		const first = await read();
		expect(first).toMatch(/^m-[0-9a-f-]{36}$/);
		expect(await read()).toBe(first);
		await epochMoved(cache, "shop", null);
		const second = await read();
		expect(second).toMatch(/^m-/);
		expect(second).not.toBe(first);
		// Another project's mark is its own.
		expect(await erasureEpoch("blog", { cache })()).not.toBe(second);
	});

	it("makes a mark the cache dropped anew, never the one before", async () => {
		let now = T;
		const cache = memoryCache(() => now);
		const read = erasureEpoch("shop", { cache });
		const first = await read();
		now += LOCAL_EPOCH_SECONDS * 1000;
		const second = await read();
		expect(second).toMatch(/^m-/);
		expect(second).not.toBe(first);
	});

	it("is null where nothing can keep a mark: no cache, or one that keeps nothing", async () => {
		expect(await erasureEpoch("shop")()).toBeNull();
		const keepsNothing = {
			match: async () => undefined,
			put: async () => undefined,
			delete: async () => false,
		} as unknown as Cache;
		expect(await erasureEpoch("shop", { cache: keepsNothing })()).toBeNull();
	});
});

describe("in the Workers cache itself", () => {
	// The fakes above would pass whatever the Cache API did with a made-up address, a text
	// body and a `max-age`: this is workerd's own, as a location keeps the copy.
	it("keeps the object's epoch, reads it back without asking, and reads an erasure taken here at once", async () => {
		const project = `real-${crypto.randomUUID()}`;
		const queue = object(3);
		const read = erasureEpoch(project, { cache: caches.default, source: queue.source });
		expect(await read()).toBe("3");
		expect(await read()).toBe("3");
		expect(queue.asks()).toBe(1);
		queue.move(project, 8);
		expect(await read()).toBe("3");
		await epochMoved(caches.default, project, 8);
		expect(await read()).toBe("8");
		expect(queue.asks()).toBe(1);
		// Another project's copy is its own.
		expect(
			await erasureEpoch(`${project}-other`, { cache: caches.default, source: queue.source })(),
		).toBe("3");
	});

	it("keeps a location's own mark where no queue keeps an epoch, and replaces it", async () => {
		const project = `real-${crypto.randomUUID()}`;
		const read = erasureEpoch(project, { cache: caches.default });
		const first = await read();
		expect(first).toMatch(/^m-[0-9a-f-]{36}$/);
		expect(await read()).toBe(first);
		await epochMoved(caches.default, project, null);
		expect(await read()).not.toBe(first);
	});
});
