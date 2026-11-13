// The races a merge across objects can meet after it commits, forced
// deterministically: an object call is intercepted, and a second merge runs to
// completion at exactly the moment that makes the first one's view stale.

import { personIdFor } from "@plovent/ingest";
import {
	type PersonOverride,
	type PersonStep,
	type PersonVersion,
	startOfHour,
} from "@plovent/schema";
import { describe, expect, it, vi } from "vitest";
import {
	ATTACH_CONCURRENCY,
	type CacheEntry,
	type PersonCache,
	PersonLayer,
	type PersonObject,
} from "./layer.ts";
import { MemoryPersonObjects } from "./memory.ts";
import { Allowance, CALLS_FLOOR, MERGE_CALLS } from "./subrequests.ts";

const PROJECT = "races";

function step(merge: PersonStep["merge"] = null, set: Record<string, unknown> = {}): PersonStep {
	return {
		timestamp: 1_700_000_000_000,
		ops: { set, set_once: {}, unset: [], denied: false, force: merge !== null },
		merge,
	};
}

const identify = (other: string) => step({ kind: "identify", other_distinct_id: other });
const dangerously = (other: string) =>
	step({ kind: "merge_dangerously", other_distinct_id: other });
const uuid = (distinctId: string) => personIdFor(PROJECT, distinctId);

/**
 * Memory objects with one trap: `before` runs, once, just before the first call
 * of `method` on the object named `personId`.
 */
function world() {
	const delivered: PersonOverride[] = [];
	const memory = new MemoryPersonObjects({
		overrides: (overrides) => delivered.push(...overrides),
	});
	let trap: { method: keyof PersonObject; personId: string; before: () => Promise<void> } | null =
		null;

	const objects = (projectId: string, personId: string): PersonObject => {
		const object = memory.get(projectId, personId);
		return new Proxy(object, {
			get(target, method: keyof PersonObject) {
				const fn = target[method] as (...args: unknown[]) => Promise<unknown>;
				return async (...args: unknown[]) => {
					if (trap && trap.method === method && trap.personId === personId) {
						const sprung = trap;
						trap = null;
						await sprung.before();
					}
					return fn(...args);
				};
			},
		});
	};

	return {
		objects,
		delivered,
		process: (distinctId: string, ...steps: PersonStep[]) =>
			new PersonLayer({ objects }).process(PROJECT, distinctId, steps),
		homeOf: async (distinctId: string) =>
			memory.describe(await uuid(distinctId)).home?.person_id ?? null,
		describe: async (distinctId: string) => memory.describe(await uuid(distinctId)),
		trap: (method: keyof PersonObject, personId: string, before: () => Promise<void>) => {
			trap = { method, personId, before };
		},
		/** The highest-version override delivered for each distinct id. */
		latestOverrides: () => {
			const latest = new Map<string, PersonOverride>();
			for (const o of delivered) {
				const seen = latest.get(o.distinct_id);
				if (!seen || o.version > seen.version) latest.set(o.distinct_id, o);
			}
			return latest;
		},
	};
}

describe("PersonLayer, when the world changes mid-merge", () => {
	it("follows a survivor that is merged away while ids are still moving to it", async () => {
		const w = world();
		// s's person owns s and s2; t and q each own their own.
		await w.process("s", step());
		await w.process("s2", identify("s"));
		await w.process("t", step());
		await w.process("q", step());
		const q = await uuid("q");

		// Merge s's person into t's. Just before it moves s2, another request
		// merges t's person into q's — which moves every id t's person lists by
		// then, except s2, whose home still names s's person.
		w.trap("move", await uuid("s2"), async () => {
			await w.process("q", dangerously("t"));
		});
		const outcome = await w.process("t", dangerously("s"));

		// The first merge noticed t's person had gone, and followed it.
		expect(outcome.results[0]?.person_id).toBe(q);
		for (const id of ["s", "s2", "t", "q"]) expect(await w.homeOf(id)).toBe(q);
		const latest = w.latestOverrides();
		for (const id of ["s", "s2", "t"]) expect(latest.get(id)?.person_id).toBe(q);
	});

	it("moves an attached id on when its person merges before the event's writes land", async () => {
		const w = world();
		await w.process("anon", step());
		await w.process("q", step());
		const [anon, q] = [await uuid("anon"), await uuid("q")];

		// user is new, so it is attached to anon's person. Just before the
		// identify's own writes land there, anon's person merges into q's.
		w.trap("apply", anon, async () => {
			await w.process("q", identify("anon"));
		});
		const outcome = await w.process("user", identify("anon"));

		expect(outcome.results[0]?.person_id).toBe(q);
		// Not left pointing at the merged-away person.
		expect(await w.homeOf("user")).toBe(q);
		expect(
			w.delivered.filter((o) => o.distinct_id === "user").map((o) => [o.person_id, o.version]),
		).toEqual([
			[anon, 1],
			[q, 2],
		]);
	});

	it("moves the other id on when the event's person merges before its writes land", async () => {
		const w = world();
		await w.process("t", step());
		await w.process("q", step());
		const [t, q] = [await uuid("t"), await uuid("q")];

		// device is new, so it is attached to t's person. Just before the
		// identify's writes land there, t's person merges into q's.
		w.trap("apply", t, async () => {
			await w.process("q", identify("t"));
		});
		await w.process("t", identify("device"));

		expect(await w.homeOf("device")).toBe(q);
		expect(w.latestOverrides().get("device")?.person_id).toBe(q);
	});

	it("repairs a home that a crashed merge left behind, the next time the id is seen", async () => {
		const w = world();
		await w.process("old", step());
		await w.process("old2", identify("old"));
		await w.process("new", step());
		const [old, fresh] = [await uuid("old"), await uuid("new")];

		// The merge commits, then dies before it moves old2.
		w.trap("move", await uuid("old2"), async () => {
			throw new Error("the Worker was evicted");
		});
		await expect(w.process("new", dangerously("old"))).rejects.toThrow("evicted");
		expect(await w.homeOf("old2")).toBe(old);

		// old2's next event arrives where the cache still says old's person.
		const entries = new Map<string, CacheEntry>([
			["old2", { person: { person_id: old, properties: {}, created_at: 0 } }],
		]);
		const cache: PersonCache = {
			get: async (_project, distinctId) => entries.get(distinctId) ?? null,
			set: (_project, distinctId, person) => void entries.set(distinctId, { person }),
			delete: (_project, distinctId) => void entries.delete(distinctId),
		};
		const outcome = await new PersonLayer({ objects: w.objects, cache }).process(PROJECT, "old2", [
			step(null, { plan: "pro" }),
		]);

		expect(outcome.results[0]?.person_id).toBe(fresh);
		expect(await w.homeOf("old2")).toBe(fresh);
		expect(w.latestOverrides().get("old2")?.person_id).toBe(fresh);
	});

	it("follows a stale cache entry through a merge", async () => {
		const w = world();
		await w.process("old", step());
		await w.process("new", step());
		await w.process("new", identify("old"));

		// Another colo still believes old is its own person.
		const entries = new Map<string, CacheEntry>([
			["old", { person: { person_id: await uuid("old"), properties: {}, created_at: 0 } }],
		]);
		const cache: PersonCache = {
			get: async (_project, distinctId) => entries.get(distinctId) ?? null,
			set: (_project, distinctId, person) => void entries.set(distinctId, { person }),
			delete: (_project, distinctId) => void entries.delete(distinctId),
		};
		const outcome = await new PersonLayer({ objects: w.objects, cache }).process(PROJECT, "old", [
			step(null, { plan: "pro" }),
		]);

		expect(outcome.results[0]?.person_id).toBe(await uuid("new"));
		expect(entries.get("old")?.person?.person_id).toBe(await uuid("new"));
	});
});

// The cache's side of last-seen: an event only costs an object call when its
// hour is new to the person.
describe("PersonLayer, many identifies of new ids into one person", () => {
	const anons = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `anon-${from + i}`);
	const identifies = (ids: string[]) =>
		ids.map((id, i) => step({ kind: "identify", other_distinct_id: id }, { n: i }));

	it("attaches them together, each event's writes in order, in far fewer calls", async () => {
		const w = world();
		await w.process("main", step());
		const main = await uuid("main");
		const ids = anons(40);
		const layer = new PersonLayer({ objects: w.objects });
		const outcome = await layer.process(PROJECT, "main", identifies(ids));

		expect(outcome.results.map((r) => r.person_id)).toEqual(ids.map(() => main));
		expect(outcome.results.map((r) => r.properties.n)).toEqual(ids.map((_, i) => i));
		for (const id of ids) expect(await w.homeOf(id)).toBe(main);
		const person = (await w.describe("main")).person;
		expect(person?.is_identified).toBe(true);
		expect(person?.distinct_ids.sort()).toEqual(["main", ...ids].sort());
		for (const id of ids) expect(w.latestOverrides().get(id)?.person_id).toBe(main);
		// A merge alone looks both ids up, attaches and applies: four calls, one after another.
		// Together: the event's id once, each id's lookup and attach, and one apply.
		expect(layer.touches).toBe(1 + 2 * ids.length + 1);
		expect(ATTACH_CONCURRENCY).toBeGreaterThan(1);
	});

	it("changes nothing when the same batch comes again", async () => {
		const w = world();
		await w.process("main", step());
		const ids = anons(12);
		await w.process("main", ...identifies(ids));
		const before = await w.describe("main");
		const overrides = w.delivered.length;
		await w.process("main", ...identifies(ids));
		const after = await w.describe("main");
		expect(after.person?.distinct_ids.sort()).toEqual(before.person?.distinct_ids.sort());
		expect(w.delivered.length).toBe(overrides);
		for (const id of ids) expect(await w.homeOf(id)).toBe(await uuid("main"));
	});

	it("merges an id with a person of its own as one merge, and takes the rest together", async () => {
		const w = world();
		await w.process("main", step());
		await w.process("anon-3", step(null, { from_anon: true }));
		const main = await uuid("main");
		const ids = anons(8);
		const outcome = await w.process("main", ...identifies(ids));

		expect(outcome.results.map((r) => r.person_id)).toEqual(ids.map(() => main));
		expect((await w.describe("anon-3")).person?.merged_into).toBe(main);
		for (const id of ids) expect(await w.homeOf(id)).toBe(main);
		expect((await w.describe("main")).person?.distinct_ids).toEqual(
			expect.arrayContaining([...ids]),
		);
	});

	it("merges an id that got a person between its lookup and its attach", async () => {
		const w = world();
		await w.process("main", step());
		const main = await uuid("main");
		w.trap("attach", await uuid("anon-2"), async () => {
			await w.process("anon-2", step(null, { early: true }));
		});
		const ids = anons(6);
		const outcome = await w.process("main", ...identifies(ids));

		expect(outcome.results.map((r) => r.person_id)).toEqual(ids.map(() => main));
		expect((await w.describe("anon-2")).person?.merged_into).toBe(main);
		for (const id of ids) expect(await w.homeOf(id)).toBe(main);
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(["main", ...ids].sort());
	});

	it("lists the ids it attached on their person where the call stops for room before the write that would", async () => {
		const w = world();
		await w.process("main", step(null, { blob: "x".repeat(100_000) }));
		const main = await uuid("main");
		const ids = anons(4);
		const layer = new PersonLayer({ objects: w.objects });
		// The person is more than the caller has room for: no event's write lands.
		const stopped = await layer.process(PROJECT, "main", identifies(ids), 64_000);
		expect(stopped).toMatchObject({ results: [], over: expect.any(Number) });
		expect((await w.describe("main")).person?.properties_json).not.toContain('"n"');
		// But the ids were attached by then, and an erasure goes by the person's list of them.
		for (const id of ids) expect(await w.homeOf(id)).toBe(main);
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(["main", ...ids].sort());
		// Asked again with room, the events' writes land, the ids listed once.
		const landed = await layer.process(PROJECT, "main", identifies(ids), stopped.over);
		expect(landed.results.map((r) => r.properties.n)).toEqual(ids.map((_, i) => i));
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(["main", ...ids].sort());
	});

	it("lists one id it attached, a merge alone, where the call stops for room", async () => {
		const w = world();
		await w.process("main", step(null, { blob: "x".repeat(100_000) }));
		const main = await uuid("main");
		const layer = new PersonLayer({ objects: w.objects });
		const stopped = await layer.process(PROJECT, "main", [identify("anon-solo")], 64_000);
		expect(stopped).toMatchObject({ results: [], over: expect.any(Number) });
		expect(await w.homeOf("anon-solo")).toBe(main);
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(["anon-solo", "main"]);
		// And the other way round: the event's id attached to the other's person.
		await w.process("known", step(null, { blob: "y".repeat(100_000) }));
		const other = await layer.process(PROJECT, "fresh", [identify("known")], 64_000);
		expect(other).toMatchObject({ results: [], over: expect.any(Number) });
		expect(await w.homeOf("fresh")).toBe(await uuid("known"));
		expect((await w.describe("known")).person?.distinct_ids.sort()).toEqual(["fresh", "known"]);
	});

	it("lists an id on its person when the events come again, where the call that attached it failed before the write that would", async () => {
		const w = world();
		await w.process("main", step());
		const main = await uuid("main");
		const failing = () =>
			w.trap("apply", main, async () => {
				throw new Error("the person's object did not answer");
			});

		// A merge alone: the id's home is written, then the person's object fails.
		failing();
		await expect(w.process("main", identify("anon-solo"))).rejects.toThrow("did not answer");
		expect(await w.homeOf("anon-solo")).toBe(main);
		expect((await w.describe("main")).person?.distinct_ids).toEqual(["main"]);
		// The message is tried again: one person already, and the id listed on them all the same.
		await w.process("main", identify("anon-solo"));
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(["anon-solo", "main"]);

		// And a run of them.
		const ids = anons(5);
		failing();
		await expect(w.process("main", ...identifies(ids))).rejects.toThrow("did not answer");
		for (const id of ids) expect(await w.homeOf(id)).toBe(main);
		const overrides = w.delivered.length;
		const again = await w.process("main", ...identifies(ids));
		expect(again.results.map((r) => r.properties.n)).toEqual(ids.map((_, i) => i));
		expect((await w.describe("main")).person?.distinct_ids.sort()).toEqual(
			["anon-solo", "main", ...ids].sort(),
		);
		// Nothing is attached twice: no override is written for an id that was one person already.
		expect(w.delivered.length).toBe(overrides);
	});

	it("forgets what the cache held of an id it attached, the event's own among them, where the call stops for room", async () => {
		const w = world();
		await w.process("known", step(null, { blob: "y".repeat(100_000) }));
		const entries = new Map<string, CacheEntry>();
		const cache: PersonCache = {
			get: async (_project, distinctId) => entries.get(distinctId) ?? null,
			set: (_project, distinctId, person) => void entries.set(distinctId, { person }),
			delete: (_project, distinctId) => void entries.delete(distinctId),
		};
		const layer = new PersonLayer({ objects: w.objects, cache });
		// Looked up before it had a person: kept as having none.
		expect(await layer.lookup(PROJECT, "fresh")).toBeNull();
		expect(entries.get("fresh")).toEqual({ person: null });
		const stopped = await layer.process(PROJECT, "fresh", [identify("known")], 64_000);
		expect(stopped.over).toBeGreaterThan(64_000);
		// Attached to the other's person by then, so no longer no one.
		expect(entries.has("fresh")).toBe(false);
		expect((await layer.lookup(PROJECT, "fresh"))?.person_id).toBe(await uuid("known"));
	});

	it("moves them on when the person merges away before their writes land", async () => {
		const w = world();
		await w.process("main", step());
		await w.process("q", step());
		const [main, q] = [await uuid("main"), await uuid("q")];
		w.trap("apply", main, async () => {
			await w.process("q", identify("main"));
		});
		const ids = anons(5);
		const outcome = await w.process("main", ...identifies(ids));

		expect(outcome.results.map((r) => r.person_id)).toEqual(ids.map(() => q));
		for (const id of [...ids, "main"]) expect(await w.homeOf(id)).toBe(q);
		for (const id of ids) expect(w.latestOverrides().get(id)?.person_id).toBe(q);
		expect(main).not.toBe(q);
	});
});

describe("PersonLayer's cache, in a project that records last-seen", () => {
	const HOUR = 3_600_000;
	const base = Date.parse("2026-09-17T10:00:00Z");

	function seen(at: number, lastSeen = true): PersonStep {
		return {
			timestamp: at,
			ops: {
				set: {},
				set_once: {},
				unset: [],
				denied: false,
				force: false,
				...(lastSeen ? { last_seen_at: startOfHour(at) } : {}),
			},
			merge: null,
		};
	}

	function setup() {
		const memory = new MemoryPersonObjects();
		const entries = new Map<string, CacheEntry>();
		const cache: PersonCache = {
			get: async (_project, distinctId) => entries.get(distinctId) ?? null,
			set: (_project, distinctId, person) => void entries.set(distinctId, { person }),
			delete: (_project, distinctId) => void entries.delete(distinctId),
		};
		const run = async (step: PersonStep) => {
			const layer = new PersonLayer({ objects: memory.get, cache });
			const outcome = await layer.process(PROJECT, "u", [step]);
			return { cached: outcome.cached, touches: layer.touches };
		};
		return { memory, entries, run };
	}

	it("answers from cache within the hour, and asks the object in the next", async () => {
		const { memory, run } = setup();
		await run(seen(base));

		expect(await run(seen(base + 30 * 60_000))).toEqual({ cached: true, touches: 0 });
		expect(await run(seen(base + HOUR + 60_000))).toEqual({ cached: false, touches: 1 });
		expect(memory.describe(await uuid("u")).person?.last_seen_at).toBe(base + HOUR);
		expect(await run(seen(base + HOUR + 120_000))).toEqual({ cached: true, touches: 0 });
	});

	it("asks the object when the cache does not know the person's last-seen", async () => {
		const { memory, entries, run } = setup();
		await run(seen(base));
		const person = entries.get("u")?.person;
		if (!person) throw new Error("not cached");
		// An entry cached without it, as another colo's might be.
		entries.set("u", { person: { ...person, last_seen_at: undefined } });

		expect(await run(seen(base + 10 * 60_000))).toEqual({ cached: false, touches: 1 });
		// Same hour, so the object wrote nothing — and the cache knows now.
		expect(memory.describe(await uuid("u")).person?.version).toBe(0);
		expect(entries.get("u")?.person?.last_seen_at).toBe(base);
	});

	it("stays on the cache across hours when the project does not record it", async () => {
		const { run } = setup();
		await run(seen(base, false));
		expect(await run(seen(base + 5 * HOUR, false))).toEqual({ cached: true, touches: 0 });
	});
});

describe("PersonLayer, a person's properties held to their cap", () => {
	function setup() {
		const dropped: string[] = [];
		const memory = new MemoryPersonObjects({ dropped: (said) => dropped.push(said.type) });
		const entries = new Map<string, CacheEntry>();
		const cache: PersonCache = {
			get: async (_project, distinctId) => entries.get(distinctId) ?? null,
			set: (_project, distinctId, person) => void entries.set(distinctId, { person }),
			delete: (_project, distinctId) => void entries.delete(distinctId),
		};
		const run = async (...steps: PersonStep[]) => {
			const layer = new PersonLayer({ objects: memory.get, cache });
			const outcome = await layer.process(PROJECT, "u", steps);
			return { ...outcome, touches: layer.touches };
		};
		return { memory, dropped, entries, run };
	}

	it("answers the events a person was the same after with one object, read once: never a copy an event", async () => {
		const { run, entries } = setup();
		// From the object, which answers a snapshot once however many events are stamped with it.
		const made = await run(step(null, { blob: "x".repeat(400_000) }), step(), step(), step());
		const [first, ...rest] = made.results.map((result) => result.properties);
		expect(first).toEqual({ blob: "x".repeat(400_000) });
		for (const properties of rest) expect(properties).toBe(rest[0]);
		// The person as stored, which the cache holds too: one reading of it for both.
		expect(entries.get("u")?.person?.properties).toBe(rest[0]);

		// From the cache, where nothing is worth a write: the cached person itself.
		const again = await run(step(), step(), step(null, { blob: "x".repeat(400_000) }));
		expect(again).toMatchObject({ cached: true, touches: 0 });
		for (const result of again.results) expect(result.properties).toBe(rest[0]);
	});

	it("answers no more from the cache than an object would: past a few megabytes of snapshots, the person as stored", async () => {
		const { run } = setup();
		await run(step(null, { blob: "x".repeat(500_000), $current_url: "/" }));
		// A flood of one visitor's page views: each changes what they show, none is worth a write.
		const viewed = await run(
			...Array.from({ length: 40 }, (_, i) => step(null, { $current_url: `/page/${i}` })),
		);
		expect(viewed).toMatchObject({ cached: true, touches: 0 });
		const shown = viewed.results.map((result) => result.properties);
		// Seven of half a megabyte each within 4 MB, each event's own; the rest share the stored one.
		expect(new Set(shown.slice(0, 7)).size).toBe(7);
		expect(shown.slice(0, 7).map((properties) => properties.$current_url)).toEqual(
			Array.from({ length: 7 }, (_, i) => `/page/${i}`),
		);
		expect(new Set(shown.slice(7)).size).toBe(1);
		expect(shown[7]?.$current_url).toBe("/");
		// A person of a few kilobytes is answered each event's own, however many.
		const small = setup();
		await small.run(step(null, { plan: "pro", $current_url: "/" }));
		const pages = await small.run(
			...Array.from({ length: 500 }, (_, i) => step(null, { $current_url: `/page/${i}` })),
		);
		expect(new Set(pages.results.map((result) => result.properties.$current_url)).size).toBe(500);
	});

	it("says an update refused for size though the cache could have answered, and stamps its event with the person as they were", async () => {
		const { run, dropped, memory } = setup();
		await run(step(null, { plan: "pro", $current_url: "/a" }));
		// A page's URL alone is worth no write, so the cache answers it: unless it is refused.
		const viewed = await run(step(null, { $current_url: "/b" }));
		expect(viewed).toMatchObject({ cached: true, touches: 0 });
		const refused = await run(
			step(null, { $current_url: "x".repeat(600_000) }),
			step(null, { $current_url: "/c" }),
		);
		expect(refused).toMatchObject({ cached: false, touches: 1 });
		expect(dropped).toEqual(["person_properties_size_violation"]);
		// The refused event as the person stood; the next as ever.
		expect(refused.results.map((result) => result.properties)).toEqual([
			{ plan: "pro", $current_url: "/a" },
			{ plan: "pro", $current_url: "/c" },
		]);
		expect(JSON.parse(memory.describe(await uuid("u")).person?.properties_json ?? "{}")).toEqual({
			plan: "pro",
			$current_url: "/a",
		});
	});
});

describe("PersonLayer, in an invocation that counts its subrequests", () => {
	/** Person `a`, and person `b0` holding `ids` ids in all, `b1`… attached by identifies. */
	async function two(ids: number) {
		const memory = new MemoryPersonObjects({});
		const plain = () => new PersonLayer({ objects: memory.get });
		await plain().process(PROJECT, "a", [step(null, { who: "a" })]);
		await plain().process(PROJECT, "b0", [step(null, { who: "b" })]);
		await plain().process(
			PROJECT,
			"b0",
			Array.from({ length: ids - 1 }, (_, i) => identify(`b${i + 1}`)),
		);
		const homeOf = async (distinctId: string) =>
			memory.describe(await uuid(distinctId)).home?.person_id ?? null;
		const a = await homeOf("a");
		const b = await homeOf("b0");
		const homes = async () => Promise.all(Array.from({ length: ids }, (_, i) => homeOf(`b${i}`)));
		return { memory, a, b, homes };
	}

	it("moves every id of a merge it has committed, with what the invocation keeps: none left on the person merged away", async () => {
		const { memory, a, b, homes } = await two(25);
		expect((await homes()).every((home) => home === b)).toBe(true);
		// A merge's worth of calls past what is kept, and no more: fewer than the ids to
		// move. What is kept is well above the floor, as an invocation's is.
		const keep = CALLS_FLOOR + 500;
		const calls = { allowance: new Allowance(keep + MERGE_CALLS), keep };
		const counted = new PersonLayer({ objects: memory.get, calls });
		const outcome = await counted.process(PROJECT, "a", [dangerously("b0")]);
		expect(outcome.later).toBeUndefined();
		expect(outcome.results[0]?.person_id).toBe(a);
		// All twenty-five at the survivor, the moves spent from what was kept.
		expect((await homes()).filter((home) => home !== a)).toEqual([]);
		expect(calls.allowance.left).toBeLessThan(keep);
		expect(keep + MERGE_CALLS - calls.allowance.left).toBe(counted.touches);
	});

	it("leaves a committed merge's last homes only at the invocation's floor, and says whose and how many", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { memory, a, b, homes } = await two(60);
		// Begun with a merge's worth past what is kept; some thirty calls above the floor.
		const keep = CALLS_FLOOR + 6;
		const calls = { allowance: new Allowance(CALLS_FLOOR + 6 + MERGE_CALLS), keep };
		const counted = new PersonLayer({ objects: memory.get, calls });
		const outcome = await counted.process(PROJECT, "a", [dangerously("b0")]);
		// Merged, and answered so: the source's own id and the first of the rest moved.
		expect(outcome.results[0]?.person_id).toBe(a);
		const at = await homes();
		const left = at.filter((home) => home === b).length;
		expect(at[0]).toBe(a);
		expect(left).toBeGreaterThan(0);
		expect(left).toBeLessThan(60);
		// Stopped at the floor, not past it: the call that follows the survivor, and no more.
		expect(calls.allowance.left).toBeGreaterThanOrEqual(CALLS_FLOOR - 1);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[1]).toEqual({ project: PROJECT, source: b, survivor: a, left });
		// Each left is moved when it is next looked up, as any home on a person merged away.
		const plain = new PersonLayer({ objects: memory.get });
		const last = at.lastIndexOf(b);
		expect((await plain.lookup(PROJECT, `b${last}`))?.person_id).toBe(a);
		expect((await homes())[last]).toBe(a);
		warn.mockRestore();
	});

	it("begins no run of attaches without the calls for all of it: a merge at a time, never past what it keeps", async () => {
		const memory = new MemoryPersonObjects({});
		await new PersonLayer({ objects: memory.get }).process(PROJECT, "user", [step(null, { n: 1 })]);
		// Fifty ids with no person, each identified as the user's: a lookup and an attach each.
		const run = Array.from({ length: 50 }, (_, i) => identify(`anon-${i}`));
		const keep = 100;
		const calls = { allowance: new Allowance(keep + MERGE_CALLS + 30), keep };
		const counted = new PersonLayer({ objects: memory.get, calls });
		const outcome = await counted.process(PROJECT, "user", run);
		// Not all fifty: the events come again, and what was attached is the user's and listed.
		expect(outcome).toEqual({ results: [], cached: false, later: true });
		expect(calls.allowance.left).toBeGreaterThanOrEqual(keep);
		const user = await uuid("user");
		const homeOf = async (distinctId: string) =>
			memory.describe(await uuid(distinctId)).home?.person_id ?? null;
		const attached: string[] = [];
		for (let i = 0; i < 50; i++) {
			if ((await homeOf(`anon-${i}`)) === user) attached.push(`anon-${i}`);
		}
		expect(attached.length).toBeGreaterThan(0);
		expect(attached.length).toBeLessThan(50);
		expect(memory.describe(user).person?.distinct_ids).toEqual(expect.arrayContaining(attached));
		// With calls for the run, all fifty at once.
		const enough = { allowance: new Allowance(keep + 2 * 50 + MERGE_CALLS + 10), keep };
		const whole = await new PersonLayer({ objects: memory.get, calls: enough }).process(
			PROJECT,
			"user",
			run,
		);
		expect(whole.results).toHaveLength(50);
		for (let i = 0; i < 50; i++) expect(await homeOf(`anon-${i}`)).toBe(user);
	});
});

describe("MemoryPersonObjects", () => {
	it("delivers each person's latest version after every call, as the alarm would", async () => {
		const sent: PersonVersion[] = [];
		const memory = new MemoryPersonObjects({ persons: (versions) => sent.push(...versions) });
		const layer = new PersonLayer({ objects: memory.get });
		await layer.process(PROJECT, "u", [step(null, { plan: "free" })]);
		await layer.process(PROJECT, "u", [step(null, { plan: "free" })]);
		await layer.process(PROJECT, "u", [step(null, { plan: "pro" })]);

		// The repeat wrote nothing, so sent nothing.
		expect(sent.map((v) => [v.version, JSON.parse(v.properties).plan])).toEqual([
			[0, "free"],
			[1, "pro"],
		]);
		expect(memory.describe(await uuid("u")).pending_person).toBeNull();
	});
});
