// A person's properties within PostHog's 512 KB (`PERSON_PROPERTIES_MAX_BYTES`),
// on the real object in workerd: an event's write that would take them past it
// is refused whole and the person kept as they were, as PostHog rejects one,
// and one who held more before there was a cap keeps it, shrinks, and takes no
// growth. A tally's row is held to a Durable Object's 2 MB (`SQL_LIMITS`): a
// local workerd takes rows to 2,200,000 bytes, Cloudflare promises 2,000,000.
// An erasure, though, is never dropped: a person with more ids and hours than
// a row holds is erased end to end. And each object's SQL here is held to
// Cloudflare's limits, which a local workerd alone is not.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { RestCatalog } from "@plovent/iceberg";
import { emptyTable, MemoryCatalog, MemoryStore } from "@plovent/iceberg/testing";
import { PERSON_PROPERTIES_MAX_BYTES, personIdFor } from "@plovent/ingest";
import type { QueryEngine } from "@plovent/query";
import {
	EVENTS_TABLE,
	inParts,
	type PersonOps,
	type PersonStep,
	RECORDINGS_TABLE,
	rowBytes,
	SQL_LIMITS,
} from "@plovent/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonDO } from "./do.ts";
import { SNAPSHOTS_MAX_CHARS } from "./core.ts";
import { personCell, poolName } from "./pool.ts";
import {
	erasureStatus,
	FORGET_INLINE,
	handleErasure,
	REHIDE_AFTER_MS,
	rehideTick,
	requestErasure,
	WIPE_INLINE,
} from "./erase.ts";
import { eraseRecordings, hideFromTables, STATEMENT_BYTES } from "./hide.ts";
import { type ErasureDO, IN_FLIGHT_MS, WIPE_PAGE } from "./queue.ts";
import { type Allowance, CACHE_CALLS, SUBREQUESTS } from "./subrequests.ts";
import type { CountedErasureDO } from "../test/worker.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `limits${runs}x${Math.floor(Math.random() * 1e9)}`;
});

async function objectFor(distinctId: string) {
	const id = await personIdFor(project, distinctId);
	return {
		id,
		stub: personCell(env.PERSON, project, id),
		pool: env.PERSON.getByName(poolName(project, id)),
	};
}

function step(set: Record<string, unknown>, unset: string[] = []): PersonStep {
	const ops: PersonOps = { set, set_once: {}, unset, denied: false, force: false };
	return { timestamp: 1_700_000_000_000, ops, merge: null };
}

/** An event setting these, as the steps `ensure` takes. */
const setting = (set: Record<string, unknown>) => JSON.stringify([step(set)]);

const propertiesOf = (result: { kind: string; person?: { properties_json: string } }) =>
	JSON.parse(result.person?.properties_json ?? "null") as Record<string, string> | null;

/** What a call's events were stamped with, whole: one an event. */
const stampedOf = (result: { kind: string; snapshots_json?: string[] }) =>
	(result.snapshots_json ?? []).map((json) => Object.keys(JSON.parse(json) as object));

describe("a person's properties, held to PostHog's 512 KB", () => {
	/** `{"a":"…"}`, as many bytes as kept: its eight of JSON and the rest of `x`. */
	const holding = (bytes: number) => ({ a: "x".repeat(bytes - 8) });

	it("takes a person to the cap exactly, and refuses a byte past it", async () => {
		expect(PERSON_PROPERTIES_MAX_BYTES).toBe(512 * 1024);
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		const full = await stub.apply(setting(holding(PERSON_PROPERTIES_MAX_BYTES - 13)), false, "[]");
		const kept = full.kind === "person" ? full.person.properties_json : "";
		expect(new TextEncoder().encode(kept).length).toBe(PERSON_PROPERTIES_MAX_BYTES);
		// One character more of a value: past it, refused, and nothing of the person changed.
		const over = await stub.apply(setting({ plan: "pro!" }), false, "[]");
		expect(over.kind === "person" && over.person.properties_json).toBe(kept);
		expect(over.kind === "person" && over.person.version).toBe(1);
		// The same size, another value: taken.
		const same = await stub.apply(setting({ plan: "max" }), false, "[]");
		expect(propertiesOf(same)?.plan).toBe("max");
		// Counted as kept, in UTF-8: two characters for three, and six bytes for three.
		const wide = await stub.apply(setting({ plan: "\u20ac\u20ac" }), false, "[]");
		expect(propertiesOf(wide)?.plan).toBe("max");
		const narrow = await stub.apply(setting({ plan: "\u20ac" }), false, "[]");
		expect(propertiesOf(narrow)?.plan).toBe("\u20ac");
	});

	it("refuses an update past it whole, stamps its event with the person as they were, and takes the next that fits", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting(holding(300_000)), false, "[]");
		// 600 KB together. The event's identification, which is no property, lands.
		const over = await stub.ensure(
			project,
			"visitor",
			setting({ b: "y".repeat(300_000) }),
			true,
			"[]",
		);
		expect(Object.keys(propertiesOf(over) ?? {})).toEqual(["a"]);
		expect(stampedOf(over)).toEqual([["a"]]);
		expect(over.kind === "person" && over.person.is_identified).toBe(true);
		const far = await stub.ensure(
			project,
			"visitor",
			setting({ c: "z".repeat(1_800_000) }),
			false,
			"[]",
		);
		expect(Object.keys(propertiesOf(far) ?? {})).toEqual(["a"]);
		expect(stampedOf(far)).toEqual([["a"]]);
		const fits = await stub.ensure(project, "visitor", setting({ d: "small" }), false, "[]");
		expect(propertiesOf(fits)).toMatchObject({ d: "small" });
		expect(stampedOf(fits)).toEqual([["a", "d"]]);
		const stored = await stub.describe();
		expect(stored.person?.version).toBe(2);
	});

	it("refuses each event past it by itself, among a call's others", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		const steps = [
			step({ first: 1 }),
			step({ blob: "x".repeat(600_000) }),
			step({ last: 1 }),
			// Unset in the same event as it is set past the cap: refused together.
			step({ blob: "x".repeat(600_000) }, ["plan"]),
		];
		const applied = await stub.apply(JSON.stringify(steps), false, "[]");
		expect(Object.keys(propertiesOf(applied) ?? {})).toEqual(["plan", "first", "last"]);
		// Each stamped with the person after it, the refused ones as the event before left them.
		expect(stampedOf(applied)).toEqual([
			["plan", "first"],
			["plan", "first"],
			["plan", "first", "last"],
			["plan", "first", "last"],
		]);
	});

	it("makes a person whose first event's properties are past it without them", async () => {
		const { stub } = await objectFor("visitor");
		const made = await stub.ensure(
			project,
			"visitor",
			JSON.stringify([step({ a: "x".repeat(600_000) }), step({ plan: "pro" })]),
			false,
			"[]",
		);
		expect(made).toMatchObject({ kind: "person", created: true });
		expect(propertiesOf(made)).toEqual({ plan: "pro" });
		expect(stampedOf(made)).toEqual([[], ["plan"]]);
		expect(await stub.lookup("visitor")).toMatchObject({ kind: "person" });
	});

	it("lets a person who held more before the cap keep it, shrink, and take no growth", async () => {
		const { stub, pool, id } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		// As a person written before there was a cap: 1.5 MB, which a row took.
		const before = JSON.stringify({ old: "x".repeat(1_000_000), older: "y".repeat(500_000) });
		await runInDurableObject(pool, (_object, state) => {
			state.storage.sql.exec("UPDATE person SET properties = ? WHERE cell = ?", before, id);
		});
		const grown = await stub.apply(setting({ more: "z" }), false, "[]");
		expect(grown.kind === "person" && grown.person.properties_json).toBe(before);
		expect(stampedOf(grown)).toEqual([["old", "older"]]);
		// No larger than they were: a value replaced by one as long, or shorter.
		const replaced = await stub.apply(setting({ older: "z".repeat(500_000) }), false, "[]");
		expect(propertiesOf(replaced)?.older?.[0]).toBe("z");
		const shorter = await stub.apply(setting({ older: "short" }), false, "[]");
		expect(propertiesOf(shorter)?.older).toBe("short");
		// Shrunk, they are held to what they hold now: 1 MB, and nothing back on top of it.
		const back = await stub.apply(setting({ older: "y".repeat(500_000) }), false, "[]");
		expect(propertiesOf(back)?.older).toBe("short");
		// An `$unset` takes them under the cap, and from there they grow to it as anyone.
		const unset = await stub.apply(JSON.stringify([step({}, ["old"])]), false, "[]");
		expect(Object.keys(propertiesOf(unset) ?? {})).toEqual(["older"]);
		const again = await stub.apply(setting({ more: "z".repeat(400_000) }), false, "[]");
		expect(Object.keys(propertiesOf(again) ?? {})).toEqual(["older", "more"]);
		const past = await stub.apply(setting({ still: "z".repeat(200_000) }), false, "[]");
		expect(Object.keys(propertiesOf(past) ?? {})).toEqual(["older", "more"]);
	});

	it("keeps a merge's survivor's properties where the two would pass it, and merges the rest", async () => {
		const { stub } = await objectFor("survivor");
		await stub.ensure(project, "survivor", setting(holding(300_000)), false, "[]");
		const source = {
			person_id: await personIdFor(project, "merged"),
			properties_json: JSON.stringify({ b: "y".repeat(300_000) }),
			is_identified: false,
			created_at: 1,
			last_seen_at: null,
			version: 3,
			distinct_ids: ["merged"],
		};
		const absorbed = await stub.absorb(
			JSON.stringify(source),
			JSON.stringify(step({ plan: "pro" })),
		);
		expect(absorbed.kind).toBe("person");
		// The survivor's own, with what the merging event set; the source's left behind.
		expect(Object.keys(propertiesOf(absorbed as never) ?? {})).toEqual(["a", "plan"]);
		expect(
			Object.keys(JSON.parse((absorbed as { snapshot_json: string }).snapshot_json) as object),
		).toEqual(["a", "plan"]);
		const stored = await stub.describe();
		expect(stored.person?.distinct_ids.sort()).toEqual(["merged", "survivor"]);
		// The merge itself landed: identified, the older of the two, a version past both.
		expect(stored.person).toMatchObject({ is_identified: true, created_at: 1, version: 4 });
		// Two that fit together are one.
		const small = {
			...source,
			person_id: await personIdFor(project, "small"),
			distinct_ids: ["s"],
		};
		const joined = await stub.absorb(
			JSON.stringify({ ...small, properties_json: JSON.stringify({ c: "z" }) }),
			JSON.stringify(step({})),
		);
		expect(Object.keys(propertiesOf(joined as never) ?? {})).toEqual(["c", "a", "plan"]);
	});
});

describe("what a call's events are stamped with, as it answers them", () => {
	const setting = (...sets: Record<string, unknown>[]) => JSON.stringify(sets.map((s) => step(s)));

	it("answers a person no event changed once, in the person themselves, however many events", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ blob: "x".repeat(500_000) }), false, "[]");
		const events = Array.from({ length: 100 }, () => ({}));
		const answered = await stub.apply(setting(...events), false, "[]", true);
		// No snapshot at all: each event's is the person as stored, which the answer holds once.
		expect(answered).toMatchObject({ kind: "person", snapshots_json: [] });
		expect(answered.kind === "person" && answered.snapshot_of).toEqual(events.map(() => -1));
		// Asked whole, as a caller from before does: one an event, each the person's.
		const whole = await stub.apply(setting({}, {}), false, "[]");
		expect(whole.kind === "person" && whole.snapshot_of).toBeUndefined();
		expect(whole.kind === "person" && whole.snapshots_json).toEqual([
			whole.kind === "person" && whole.person.properties_json,
			whole.kind === "person" && whole.person.properties_json,
		]);
	});

	it("answers each different snapshot once, and the events it is each one's", async () => {
		const { stub } = await objectFor("visitor");
		const made = await stub.ensure(
			project,
			"visitor",
			setting({ plan: "free" }, {}, { plan: "pro" }, {}, {}),
			false,
			"[]",
			true,
		);
		// The first event's, and the next's, the person as made; the last three's, as left.
		expect(made.kind === "person" && made.snapshots_json.map((json) => JSON.parse(json))).toEqual([
			{ plan: "free" },
			{ plan: "free" },
		]);
		expect(made.kind === "person" && made.snapshot_of).toEqual([0, 1, -1, -1, -1]);
		// What is stamped and never written, a page's URL once they have one, is a snapshot of its own.
		await stub.apply(setting({ $current_url: "/" }), false, "[]", true);
		const viewed = await stub.apply(
			setting({ $current_url: "/a" }, {}, { $current_url: "/b" }),
			false,
			"[]",
			true,
		);
		expect(viewed.kind === "person" && viewed.person.version).toBe(1);
		expect(viewed.kind === "person" && JSON.parse(viewed.person.properties_json)).toEqual({
			plan: "pro",
			$current_url: "/",
		});
		expect(viewed.kind === "person" && viewed.snapshot_of).toEqual([0, 0, 1]);
		expect(
			viewed.kind === "person" &&
				viewed.snapshots_json.map(
					(json) => (JSON.parse(json) as { $current_url: string }).$current_url,
				),
		).toEqual(["/a", "/b"]);
	});

	it("answers no more than a few megabytes of them: past it, an event is stamped with the person as the call left them", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ blob: "x".repeat(500_000) }), false, "[]");
		// Each event changes what the person shows: 40 snapshots of half a megabyte each, 20 MB whole.
		const pages = Array.from({ length: 40 }, (_, i) => ({ $current_url: `/page/${i}`, n: i }));
		const answered = await stub.apply(setting(...pages), false, "[]", true);
		if (answered.kind !== "person") throw new Error("no person");
		const answeredChars = answered.snapshots_json.reduce((sum, json) => sum + json.length, 0);
		expect(answeredChars).toBeLessThanOrEqual(SNAPSHOTS_MAX_CHARS);
		expect(answered.snapshots_json).toHaveLength(7);
		expect(answered.snapshot_of).toEqual([
			...Array.from({ length: 7 }, (_, i) => i),
			...Array.from({ length: 33 }, () => -1),
		]);
		// Every event's write landed: the person holds the last.
		expect(propertiesOf(answered)).toMatchObject({ n: 39, $current_url: "/page/39" });
	});
});

describe("a person's tallies", () => {
	// Each event dated an hour ahead waits in its tally until its time comes.
	const at = Date.now() + 3_600_000;
	const ahead = (count: number) => Array.from({ length: count }, () => ({ at, day: 20_000 }));
	const delta = (key: string, count: number) =>
		JSON.stringify([{ key, since: 1, counts: { ahead: ahead(count) } }]);
	/** The row a new tally of `count` events ahead makes, as the object writes it. */
	const rowOf = (key: string, count: number) =>
		rowBytes(key, JSON.stringify([{ ahead: ahead(count), since: 1 }]));

	it("keeps a tally up to what one row holds, and drops a count, a seed or a merge past it", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		// Events to fill the row but for a few bytes, each the same size, and a key to fill those to
		// the byte.
		const each = rowOf("k", 2) - rowOf("k", 1);
		const count = 1 + Math.floor((SQL_LIMITS.rowBytes - rowOf("k", 1)) / each);
		const key = "k".repeat(SQL_LIMITS.rowBytes - rowOf("", count));
		expect(rowOf(key, count)).toBe(SQL_LIMITS.rowBytes);
		await stub.observeTallies(delta(`${key}k`, count));
		await stub.observeTallies(delta(key, count));
		const tallies = async () => (await stub.describe()).person?.tallies ?? {};
		expect(Object.keys(await tallies())).toEqual([key]);
		const kept = JSON.stringify(await tallies());

		// One more event ahead would pass it: dropped, the tally as it was.
		await stub.observeTallies(delta(key, 1));
		expect(JSON.stringify(await tallies())).toBe(kept);
		// So is a seed's, and a merged person's tally joined to it.
		await stub.seedTally(key, 1, JSON.stringify({ n: 1 }), "seeded-person");
		expect(JSON.stringify(await tallies())).toBe(kept);
		const source = {
			person_id: await personIdFor(project, "merged"),
			properties_json: "{}",
			is_identified: false,
			created_at: 1,
			last_seen_at: null,
			version: 0,
			distinct_ids: ["merged"],
			tallies: { [key]: [{ since: 1, n: 1, seeded: ["merged-person"] }] },
		};
		const absorbed = await stub.absorb(JSON.stringify(source), JSON.stringify(step({})));
		expect(absorbed.kind).toBe("person");
		expect(JSON.stringify(await tallies())).toBe(kept);
		// Another tally, small, is kept beside it.
		await stub.observeTallies(delta("small", 1));
		expect(Object.keys(await tallies()).sort()).toEqual([key, "small"]);
	});
});

describe("an erasure past what one row holds", () => {
	const SECRET = "erasure_secret_token";
	const NOW = Date.parse("2026-10-07T12:00:00Z");
	const HOUR = 3_600_000;
	const IDS = 60_000;
	const HOURS = 120_000;
	const BUCKET = "s3://tables/__r2_data_catalog/ns";
	/** Hours their events arrived in, from 2013 on: 120,000 of them reach 2026. */
	const hours = (n: number, from = 0) =>
		Array.from({ length: n }, (_, i) => Date.parse("2013-01-01T00:00:00Z") + (from + i) * HOUR);
	const day = (date: string) => `${date}T00:00:00.000000Z`;

	/**
	 * Every subrequest an invocation makes, by kind: calls to person objects
	 * and to the queue, Basin SQL's statements, the catalog's requests, R2's
	 * reads, writes and deletes, Cache API calls, and the count table's.
	 */
	class Invocation {
		readonly calls: Record<string, number> = {};
		/** The longest statement sent to Basin SQL, in bytes. */
		longest = 0;
		count(kind: string, n = 1): void {
			this.calls[kind] = (this.calls[kind] ?? 0) + n;
		}
		get subrequests(): number {
			return Object.values(this.calls).reduce((a, b) => a + b, 0);
		}
	}

	/**
	 * A deployment for one person of 60,000 ids, every subrequest counted to
	 * the invocation it is made in: their person objects, the queue (its
	 * alarm's wipes counted by `CountedErasureDO`), this colo's cache, and
	 * Basin SQL, the catalog and R2 as the hiding and recordings reach them,
	 * each answering as a person found in a few days would.
	 */
	async function deployment() {
		const user = "user";
		const { id: survivor, stub, pool } = await objectFor(user);
		await stub.ensure(project, user, setting({ plan: "pro" }), true, "[]");
		const visitors = Array.from({ length: IDS - 1 }, (_, i) => `visitor-${i}`);
		await runInDurableObject(pool, (_object, state) => {
			for (const part of inParts(visitors))
				state.storage.sql.exec(
					`INSERT INTO person_distinct_id (cell, distinct_id) SELECT ?, value FROM json_each(?)`,
					survivor,
					JSON.stringify(part),
				);
		});

		let now = new Invocation();
		const counted = <T extends object>(kind: string, target: T): T =>
			new Proxy(target, {
				get(object, name) {
					const value = Reflect.get(object, name) as unknown;
					if (typeof value !== "function" || typeof name !== "string" || name === "then")
						return value;
					// Called by name: a stub's methods are RPC, and know no `apply`.
					return (...args: unknown[]) => {
						now.count(kind);
						return (object as Record<string, (...a: unknown[]) => unknown>)[name]?.(...args);
					};
				},
			});
		// Each visitor's own cell would hold a home pointing to the survivor;
		// stood in for, as made for real they would be 60,000 cells' rows.
		const PERSON = {
			getByName: (name: string) =>
				counted(
					"person",
					name === poolName(project, survivor)
						? env.PERSON.getByName(name)
						: { erase: async () => ({ home: null, person: null, pending_overrides: [] }) },
				),
		} as unknown as DurableObjectNamespace<PersonDO>;
		const queueName = `erasures-${project}`;
		const queue = env.COUNTED_ERASURE_QUEUE.getByName(queueName);
		const ERASURE_QUEUE = {
			idFromName: () => env.COUNTED_ERASURE_QUEUE.idFromName(queueName),
			get: (id: DurableObjectId) => counted("queue", env.COUNTED_ERASURE_QUEUE.get(id)),
		} as unknown as DurableObjectNamespace<ErasureDO>;
		const cache = counted("cache", {
			delete: async () => true,
			match: async () => undefined,
			put: async () => undefined,
		}) as unknown as Cache;

		// Basin SQL: the person's events in three days, their other rows in one,
		// two blocks of a recording; every statement measured.
		const engine: QueryEngine = {
			run: async (plan) => {
				now.count("basin");
				now.longest = Math.max(now.longest, new TextEncoder().encode(plan.sql).length);
				if (plan.sql.includes(`FROM plovent.${RECORDINGS_TABLE} WHERE person_id IN`)) {
					if (!plan.sql.includes(`'${survivor}'`) || plan.sql.includes("block_key >"))
						return { rows: [] };
					return {
						rows: ["a", "b"].map((key) => ({
							block_key: `recordings/30d/${project}/s/${key}`,
							first: day("2026-09-21"),
							last: day("2026-09-21"),
							n: 1,
						})),
					};
				}
				const tables = [...plan.sql.matchAll(/FROM plovent\.(\w+)/g)].map((m) => m[1] as string);
				return {
					rows: tables.flatMap((t) =>
						(t === EVENTS_TABLE ? ["2026-09-20", "2026-09-21", "2026-09-22"] : ["2026-09-21"]).map(
							(date) => ({ t, day: day(date), n: 2 }),
						),
					),
				};
			},
		};
		const column = (name: string, id: number) => ({ id, name, type: "string" as const });
		const files = new MemoryStore();
		const memory = new MemoryCatalog(
			{
				events: emptyTable(`${BUCKET}/events`, [column("person_id", 8)]),
				person_event_daily: emptyTable(`${BUCKET}/rollup`, [column("person_key", 4)]),
				person_overrides: emptyTable(`${BUCKET}/overrides`, [
					column("from_person_id", 4),
					column("person_id", 5),
				]),
				persons: emptyTable(`${BUCKET}/persons`, [column("id", 3)]),
				person_distinct_ids: emptyTable(`${BUCKET}/distinct-ids`, [column("person_id", 3)]),
				person_event_first: emptyTable(`${BUCKET}/firsts`, [column("person_id", 8)]),
				person_event_revenue: emptyTable(`${BUCKET}/revenue`, [column("person_id", 8)]),
				session_replay_events: emptyTable(`${BUCKET}/recordings`, [
					column("session_id", 1),
					column("person_id", 4),
				]),
				console_logs: emptyTable(`${BUCKET}/console`, [
					column("session_id", 2),
					column("person_id", 4),
				]),
			},
			files,
		);
		const store = counted("r2", files);
		const catalog = new RestCatalog({
			endpoint: "https://catalog.example/a/b",
			warehouse: "a_b",
			token: "t",
			fetch: (input, init) => {
				now.count("catalog");
				return memory.fetch(input, init);
			},
		});
		const deps = { engine, catalog, store };

		const hid: number[] = [];
		const arrivals: number[] = [];
		const recounted: number[] = [];
		let found = 0;
		const options = {
			cache,
			hide: (ids: string[], allowance?: Allowance) => {
				hid.push(ids.length);
				return hideFromTables(ids, deps, allowance);
			},
			recordings: (ids: string[], allowance?: Allowance) =>
				eraseRecordings(
					ids,
					{
						...deps,
						deleteBlocks: async (keys: string[]) => {
							now.count("r2", Math.ceil(keys.length / 1_000));
						},
					},
					allowance,
				),
			// At the erasure every hour they arrived in; at the second hiding, a
			// few that landed since.
			arrivals: async (keys: string[]) => {
				now.count("basin");
				arrivals.push(keys.length);
				return found++ === 0 ? hours(HOURS) : hours(3, HOURS);
			},
			recount: async (counting: number[]) => {
				now.count("counts");
				recounted.push(...counting);
			},
		};
		const routeEnv = { PERSON, PROJECT_ID: project, ERASURE_TOKEN: SECRET, ERASURE_QUEUE };
		return {
			stub,
			queue,
			routeEnv,
			options,
			hid,
			arrivals,
			recounted,
			/** Starts counting a new invocation, and hands back the one before. */
			invocation(): Invocation {
				const was = now;
				now = new Invocation();
				return was;
			},
		};
	}

	it("records, wipes in pages, hides, and hands to the daily job a person of 60,000 ids and 120,000 hours, no invocation past its subrequests", async () => {
		const d = await deployment();
		const wiping = async () => (await erasureStatus(d.routeEnv, NOW))?.wiping;

		// The route: recorded first, a thousand objects wiped, and hidden.
		d.invocation();
		const erased = await requestErasure(d.routeEnv, "user", { now: () => NOW, ...d.options });
		const route = d.invocation();
		const personIds = erased.person_ids as string[];
		expect([(erased.distinct_ids as string[]).length, personIds.length]).toEqual([IDS, IDS]);
		// Their lists were once one row of the queue's: twice what one holds.
		const row = rowBytes(JSON.stringify(personIds), JSON.stringify(hours(HOURS)));
		expect(row).toBeGreaterThan(2 * SQL_LIMITS.rowBytes);
		expect(erased).toMatchObject({ objects_erased: 1, objects_left: IDS - WIPE_INLINE });
		expect((await d.stub.describe()).person).toBeNull();
		// The cache: their ids forgotten, and this location's copy of the erasure epoch replaced.
		expect(route.calls).toMatchObject({ person: 3 + WIPE_INLINE, cache: FORGET_INLINE + 1 });
		expect(route.subrequests).toBeLessThan(SUBREQUESTS / 4);
		expect(route.calls.cache).toBeLessThanOrEqual(CACHE_CALLS);
		// Basin SQL asked in statements a budget's size, the tables hidden whole.
		expect(route.longest).toBeLessThanOrEqual(STATEMENT_BYTES);
		expect(d.arrivals.reduce((a, b) => a + b, 0)).toBe(IDS);
		expect(d.hid).toEqual([IDS]);
		expect(erased.hidden).toMatchObject({
			events: { partitions: 3, delete_files: 3 },
			person_overrides: { partitions: 1, delete_files: 2 },
		});

		// Listed by `GET /v0/erasures`, with how far its wipes have got.
		const id = erased.request_id as string;
		expect(await erasureStatus(d.routeEnv, NOW)).toEqual({
			pending: 1,
			claimed: 0,
			oldest_pending_at: NOW,
			recent: [],
			wiping: [{ id, requested_at: NOW, objects: IDS, wiped: WIPE_INLINE }],
		});

		// The rest, a page an alarm, each its own invocation.
		await runDurableObjectAlarm(d.queue);
		await vi.waitFor(async () => expect(await wiping()).toEqual([]), {
			timeout: 120_000,
			interval: 50,
		});
		const { alarms, wipes } = await runInDurableObject(d.queue, (object) => {
			const counting = object as unknown as CountedErasureDO;
			return { alarms: [...counting.alarms], wipes: counting.wipes.size };
		});
		expect(alarms).toEqual(Array((IDS - WIPE_INLINE) / WIPE_PAGE).fill(WIPE_PAGE));
		expect(Math.max(...alarms)).toBeLessThan(SUBREQUESTS / 4);
		expect(wipes).toBe(IDS - WIPE_INLINE);

		// Hidden again, from the hourly cron: their ids at once, its statements paged.
		d.invocation();
		expect(await rehideTick(d.routeEnv, d.options.hide, NOW + REHIDE_AFTER_MS, d.options)).toBe(1);
		const cron = d.invocation();
		expect(d.hid).toEqual([IDS, IDS]);
		expect(cron.subrequests).toBeLessThan(SUBREQUESTS / 4);
		expect(cron.longest).toBeLessThanOrEqual(STATEMENT_BYTES);

		// Handed to the daily job once wiped: claimed, then its ids a page at a time.
		const post = async (path: string, body: unknown) => {
			const response = await handleErasure(
				new Request(`https://example.com/_plovent/erase${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}` },
					body: JSON.stringify(body),
				}),
				d.routeEnv,
				{ now: () => NOW + IN_FLIGHT_MS, ...d.options },
			);
			return JSON.parse((await response?.text()) ?? "") as Record<string, unknown>;
		};
		const claim = await post("/claim", {});
		// What the batch deletes for it arrived by then: the request and the in-flight wait (`arrivedBy`).
		expect(claim.requests).toEqual([
			{ id, requested_at: NOW, arrived_by: NOW + IN_FLIGHT_MS, person_ids: IDS },
		]);
		const handed: string[] = [];
		let after: unknown = null;
		do {
			const page = await post("/ids", { batch: claim.batch, after });
			handed.push(...(page.person_ids as string[]));
			after = page.next;
		} while (after);
		expect(handed).toEqual(personIds);

		// Reported done: every hour counted again, the landed ones with them,
		// before the queue forgets them.
		d.recounted.length = 0;
		d.invocation();
		expect(await post("/done", { ids: [id], report: { people: IDS } })).toEqual({ completed: 1 });
		expect(d.invocation().subrequests).toBeLessThan(SUBREQUESTS / 4);
		expect(d.recounted.sort((a, b) => a - b)).toEqual(hours(HOURS + 3));
		expect(await erasureStatus(d.routeEnv, NOW + IN_FLIGHT_MS)).toMatchObject({
			pending: 0,
			recent: [{ id, report: { people: IDS } }],
		});
		await runInDurableObject(d.queue, (_object, state) => {
			const left = state.storage.sql
				.exec(
					"SELECT (SELECT count(*) FROM erasure_ids) AS ids, (SELECT count(*) FROM erasure_hours) AS hours",
				)
				.one();
			expect(left).toEqual({ ids: 0, hours: 0 });
		});
	}, 180_000);
});

describe("the suite's SQL", () => {
	const call = (n: number) =>
		`SELECT json_array(${Array.from({ length: n }, (_, i) => i).join(", ")}) AS a`;

	/** As a local workerd runs a statement, and as the object does. */
	function heldBoth(workerd: SqlStorage, held: SqlStorage) {
		// A local workerd calls a function with 127 arguments and binds 2,200,000 bytes.
		expect(workerd.exec(call(33)).toArray()).toHaveLength(1);
		expect(workerd.exec("SELECT length(?) AS n", "x".repeat(2_000_001)).toArray()).toEqual([
			{ n: 2_000_001 },
		]);
		// Cloudflare, and the object, 32 and 2,000,000.
		expect(held.exec(call(32)).toArray()).toHaveLength(1);
		expect(() => held.exec(call(33))).toThrow(
			"too many arguments on function json_array at offset 7: SQLITE_ERROR",
		);
		expect(() => held.exec("SELECT length(?) AS n", "x".repeat(2_000_001))).toThrow(
			"string or blob too big: SQLITE_TOOBIG",
		);
	}

	it("is held to Cloudflare's limits in each object, where a local workerd is not", async () => {
		expect(env.SQL_LIMITS_STRICT).toBe("true");
		const { pool } = await objectFor("visitor");
		await runInDurableObject(pool, (object, state) =>
			heldBoth(state.storage.sql, (object as unknown as { sql: SqlStorage }).sql),
		);
		await runInDurableObject(env.ERASURE_QUEUE.getByName(project), (object, state) =>
			heldBoth(state.storage.sql, (object as unknown as { sql: SqlStorage }).sql),
		);
	});
});
