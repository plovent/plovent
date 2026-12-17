import { env } from "cloudflare:workers";
import type { Tenant } from "@plovent/ingest";
import type { WireEvent } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import {
	type DedupeDO,
	dedupeKey,
	dedupeObjectName,
	dedupeObjectsOf,
	dedupePoolFor,
	keptFor,
	objectDeduplicator,
	SAVED_QUEUE_MS,
} from "./index.ts";
import { MEMORY_MS } from "./object.ts";

let n = 0;
const tenant = () => ({ project_id: `project-${n++}` }) as Tenant;
const uuid = (i: number) => `0193a1b2-c3d4-7e5f-8a9b-${String(i).padStart(12, "0")}`;
const event = (i: number, distinct = "visitor", lib = "web"): WireEvent => ({
	event: "$pageview",
	uuid: uuid(i),
	distinct_id: distinct,
	timestamp: "2026-10-29T10:00:00.000Z",
	properties: { $lib: lib },
});

describe("objectDeduplicator", () => {
	it("drops a page's batch sent again at teardown while the first send is stored", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		const project = tenant();
		const first = await dedupe.claim(project, [event(1), event(2)]);
		expect([...first.copies]).toEqual([]);
		// The page closes: the batch in flight again, with $pageleave.
		const again = dedupe.claim(project, [event(1), event(2), event(3)]);
		await first.settle(new Set());
		expect([...(await again).copies]).toEqual([0, 1]);
	});

	it("stores again what the sink did not take, and only that", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		const project = tenant();
		const first = await dedupe.claim(project, [event(1), event(2)]);
		await first.settle(new Set([1]));
		const retried = await dedupe.claim(project, [event(1), event(2)]);
		expect([...retried.copies]).toEqual([0]);
	});

	it("knows an event sent without a uuid by its name, distinct id and timestamp", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		const project = tenant();
		const bare: WireEvent = { event: "signed_up", distinct_id: "v", timestamp: 1_700_000_000_000 };
		const first = await dedupe.claim(project, [bare]);
		await first.settle(new Set());
		expect([...(await dedupe.claim(project, [bare, { ...bare, timestamp: 1 }])).copies]).toEqual([
			0,
		]);
	});

	it("never takes an event with no uuid and no timestamp for a copy", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		const project = tenant();
		const bare: WireEvent = { event: "signed_up", distinct_id: "v" };
		await (await dedupe.claim(project, [bare])).settle(new Set());
		expect([...(await dedupe.claim(project, [bare])).copies]).toEqual([]);
	});

	it("keeps projects apart", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE);
		await (await dedupe.claim(tenant(), [event(1)])).settle(new Set());
		expect([...(await dedupe.claim(tenant(), [event(1)])).copies]).toEqual([]);
	});

	it("fails open, letting go of what it claimed, where an object does not answer", async () => {
		const settled: string[][] = [];
		let calls = 0;
		const namespace = {
			getByName: () => ({
				claim: async () => {
					if (calls++ === 0) return ["new"];
					throw new Error("overloaded");
				},
				settle: async (_taken: string[], released: string[]) => {
					settled.push(released);
				},
			}),
		} as unknown as DurableObjectNamespace<DedupeDO>;
		const dedupe = objectDeduplicator(namespace);
		await expect(dedupe.claim(tenant(), [event(1, "a"), event(2, "b")])).rejects.toThrow(
			"deduplicator did not answer",
		);
		expect(settled).toEqual([[uuid(1)]]);
	});

	it("fails open where an object answers too late", async () => {
		const namespace = {
			getByName: () => ({ claim: () => new Promise(() => {}), settle: async () => {} }),
		} as unknown as DurableObjectNamespace<DedupeDO>;
		const dedupe = objectDeduplicator(namespace, { answerMs: 20 });
		await expect(dedupe.claim(tenant(), [event(1)])).rejects.toThrow();
	});
});

describe("dedupeKey and DEDUPE_OBJECTS", () => {
	it("remembers a mobile SDK's events for as long as its saved queue may send them again", () => {
		for (const lib of ["posthog-react-native", "posthog-ios", "plovent-react-native"]) {
			expect(keptFor(lib)).toBe(SAVED_QUEUE_MS);
		}
		expect(keptFor("plovent-browser")).toBe(MEMORY_MS);
		expect(keptFor("")).toBe(MEMORY_MS);
	});

	it("takes an event's uuid in lowercase", () => {
		expect(dedupeKey({ uuid: uuid(1).toUpperCase() }, "v")).toBe(uuid(1));
	});

	it("reads DEDUPE_OBJECTS, refusing what it is not", () => {
		expect(dedupeObjectsOf(undefined)).toEqual({ by: "pool", objects: 64 });
		expect(dedupeObjectsOf("visitor")).toEqual({ by: "visitor" });
		expect(dedupeObjectsOf("pool:64")).toEqual({ by: "pool", objects: 64 });
		expect(() => dedupeObjectsOf("id:64")).toThrow("DEDUPE_OBJECTS");
		expect(() => dedupeObjectsOf("shards")).toThrow("DEDUPE_OBJECTS");
	});
});

describe("a pool of objects", () => {
	it("is sized from peak capture requests, each object half busy", () => {
		expect(dedupePoolFor(0)).toBe(8);
		expect(dedupePoolFor(11_200)).toBe(64);
		expect(dedupePoolFor(11_201)).toBe(128);
		expect(dedupePoolFor(55_000)).toBe(512);
		expect(dedupePoolFor(10_000_000)).toBe(4_096);
	});

	it("says what claiming a batch costs before it claims: two calls an object it asks, none for an event it cannot claim", async () => {
		const asked: string[] = [];
		const namespace = {
			getByName: (name: string) => {
				const stub = env.DEDUPE.getByName(name);
				return {
					claim: (...args: Parameters<typeof stub.claim>) => {
						asked.push(`claim ${name}`);
						return stub.claim(...args);
					},
					settle: (...args: Parameters<typeof stub.settle>) => {
						asked.push(`settle ${name}`);
						return stub.settle(...args);
					},
				};
			},
		} as unknown as typeof env.DEDUPE;
		const one = tenant();
		// Forty visitors over a pool of four, and an event with no id or time, never a copy.
		const events = [
			...Array.from({ length: 40 }, (_, i) => event(i, `visitor-${i}`)),
			{ event: "e", distinct_id: "nobody", properties: {} },
		];
		const pooled = objectDeduplicator(namespace, { objects: { by: "pool", objects: 4 } });
		expect(pooled.cost?.(one, events)).toBe(8);
		const claim = await pooled.claim(one, events);
		await claim.settle(new Set());
		expect(asked).toHaveLength(8);
		// A visitor's own object each: two a visitor.
		const own = objectDeduplicator(namespace);
		expect(own.cost?.(one, events)).toBe(80);
		expect(own.cost?.(one, [])).toBe(0);
	});

	it("spreads visitors over the pool, a visitor's events named by the visitor alone", () => {
		const pool = { by: "pool", objects: 8 } as const;
		const all = new Set(
			Array.from({ length: 200 }, (_, i) => dedupeObjectName(pool, "p", `v${i}`)),
		);
		expect(all.size).toBe(8);
	});

	it("catches a copy whose batch reaches the pool before its first, with no wait on each other", async () => {
		const dedupe = objectDeduplicator(env.DEDUPE, { objects: { by: "pool", objects: 4 } });
		const project = tenant();
		const batch = Array.from({ length: 20 }, (_, i) => event(i, "visitor"));
		// The copy first, then its first: each claims the whole batch in one object.
		const copy = await dedupe.claim(project, [...batch, event(99, "visitor")]);
		const first = dedupe.claim(project, batch);
		await copy.settle(new Set());
		expect((await first).copies.size).toBe(20);
	});
});
