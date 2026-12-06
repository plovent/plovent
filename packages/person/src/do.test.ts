// A cell on its own: what each call does to one person id's state in its
// pool, and what a pool does for many. How cells combine into PostHog's
// semantics is posthog-person-state.test.ts.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { personIdFor } from "@plovent/ingest";
import { type PersonOps, type PersonStep, personKeyFor } from "@plovent/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CellStorage, PoolTables } from "./cell.ts";
import type { Description } from "./core.ts";
import {
	type DistinctIdRecord,
	type OverrideRecord,
	type PersonDO,
	type PersonStream,
	type PersonVersionRecord,
} from "./do.ts";
import { PersonLayer } from "./layer.ts";
import { MemoryPersonObjects } from "./memory.ts";
import { __usePoolSlots, personCell, poolName, poolSlots, slotOf } from "./pool.ts";
import {
	observeTallies,
	personByDistinctId,
	personById,
	seedTally,
	setCohortMembership,
} from "./people.ts";
import {
	__clearLocalCache,
	DOPersonResolver,
	localCacheSize,
	MAX_LOCAL_CHARS,
	MAX_LOCAL_ENTRY_CHARS,
} from "./resolver.ts";
import {
	Allowance,
	CACHE_CALLS,
	CALLS_KEPT,
	MERGE_CALLS,
	PERSON_CACHE_CALLS,
	SUBREQUESTS,
} from "./subrequests.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `do${runs}x${Math.floor(Math.random() * 1e9)}`;
});

/** A distinct id's cell, and the pool it is in, for what only the pool shows. */
async function objectFor(distinctId: string) {
	const id = await personIdFor(project, distinctId);
	return {
		id,
		stub: personCell(env.PERSON, project, id),
		pool: env.PERSON.getByName(poolName(project, id)),
	};
}

function ops(partial: Partial<PersonOps> = {}): PersonOps {
	return { set: {}, set_once: {}, unset: [], denied: false, force: false, ...partial };
}

function step(partial: Partial<PersonStep> = {}): PersonStep {
	return { timestamp: 1_700_000_000_000, ops: ops(), merge: null, ...partial };
}

const steps = (...list: PersonStep[]) => JSON.stringify(list);

type Stub = ReturnType<typeof env.PERSON.getByName>;

/** Binds a persons stream for this one pool, as `PERSONS` would be in production. */
async function withPersonsStream(stub: Stub): Promise<PersonVersionRecord[]> {
	const sent: PersonVersionRecord[] = [];
	const stream: PersonStream = { send: async (records) => void sent.push(...records) };
	await runInDurableObject(stub, (object) => {
		// A fresh env for this instance only; the shared one stays unbound.
		Object.assign(object as object, { env: { PERSONS: stream } });
	});
	return sent;
}

const alarmOf = (stub: Stub) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

describe("PersonDO", () => {
	it("creates a person on first sight, under its own name, and finds it after", async () => {
		const { id, stub } = await objectFor("visitor");
		const created = await stub.ensure(project, "visitor", steps(step()), false, "[]");
		expect(created).toMatchObject({ kind: "person", created: true, person: { person_id: id } });

		const again = await stub.ensure(project, "visitor", steps(step()), false, "[]");
		expect(again).toMatchObject({ kind: "person", created: false, person: { person_id: id } });
		expect(await stub.lookup("visitor")).toMatchObject({ kind: "person", home_version: 0 });
	});

	it("records when a person was created, and nothing it was not sent", async () => {
		const { stub } = await objectFor("visitor");
		const created = await stub.ensure(
			project,
			"visitor",
			steps(step({ timestamp: 42 })),
			false,
			"[]",
		);
		expect(created.kind === "person" && created.person.created_at).toBe(42);
		expect(created.kind === "person" && JSON.parse(created.person.properties_json)).toEqual({});
	});

	it("returns a snapshot per event, each as of that event", async () => {
		const { stub } = await objectFor("visitor");
		const result = await stub.ensure(
			project,
			"visitor",
			steps(
				step({ ops: ops({ set: { plan: "free" } }) }),
				step({ ops: ops({ set: { plan: "pro" } }) }),
			),
			false,
			"[]",
		);
		expect(
			result.kind === "person" && result.snapshots_json.map((s) => JSON.parse(s).plan),
		).toEqual(["free", "pro"]);
	});

	// PostHog's batch-level filtering, at the object.
	it("does not write a change to a filtered property alone, but stamps the event with it", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { $current_url: "/a" } }) })),
			false,
			"[]",
		);

		const next = await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { $current_url: "/b" } }) })),
			false,
			"[]",
		);
		expect(next.kind === "person" && next.person.version).toBe(0);
		expect(next.kind === "person" && JSON.parse(next.person.properties_json).$current_url).toBe(
			"/a",
		);
		expect(next.kind === "person" && JSON.parse(next.snapshots_json[0] ?? "{}").$current_url).toBe(
			"/b",
		);
	});

	it("keeps no storage for a visitor it was only asked about", async () => {
		const { stub, pool } = await objectFor("stranger");
		expect(await stub.lookup("stranger")).toEqual({ kind: "none" });
		expect(await stub.read()).toEqual({ kind: "missing" });

		const tables = await runInDurableObject(pool, (_instance, state) =>
			state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		);
		expect(tables).toEqual([]);
	});

	it("attaches an id with no person, and refuses one that has a person", async () => {
		const { stub } = await objectFor("anon");
		expect(await stub.attach(project, "anon", "some-person")).toEqual({
			attached: true,
			version: 1,
		});
		expect(await stub.attach(project, "anon", "another-person")).toEqual({ attached: false });
		expect(await stub.lookup("anon")).toEqual({
			kind: "elsewhere",
			person_id: "some-person",
			home_version: 1,
		});
	});

	it("refuses to merge away an identified person unless forced", async () => {
		const { stub } = await objectFor("alice");
		await stub.ensure(project, "alice", steps(step()), true, "[]");

		expect(await stub.mergeAway("bob-person", false)).toEqual({ kind: "refused" });
		const forced = await stub.mergeAway("bob-person", true);
		expect(forced).toMatchObject({
			kind: "merged",
			moved_home: { distinct_id: "alice", version: 1 },
		});
		expect(await stub.mergeAway("carol-person", true)).toEqual({
			kind: "already",
			merged_into: "bob-person",
		});
		// Its own distinct id moved in the same write.
		expect(await stub.lookup("alice")).toEqual({
			kind: "elsewhere",
			person_id: "bob-person",
			home_version: 1,
		});
	});

	it("absorbs a merged person once, however often the merge is retried", async () => {
		const { stub } = await objectFor("target");
		await stub.ensure(project, "target", steps(step({ timestamp: 200 })), false, "[]");
		const source = JSON.stringify({
			person_id: "source-person",
			properties_json: JSON.stringify({ from: "source", shared: "source" }),
			is_identified: false,
			created_at: 100,
			version: 3,
			distinct_ids: ["source"],
		});

		const first = await stub.absorb(source, JSON.stringify(step()));
		const second = await stub.absorb(source, JSON.stringify(step()));
		expect(first).toMatchObject({
			kind: "person",
			person: { created_at: 100, version: 4, is_identified: true },
		});
		expect(second).toMatchObject({ kind: "person", person: { version: 4 } });

		const description = await stub.describe();
		expect(description.person?.distinct_ids).toEqual(["source", "target"]);
		expect(JSON.parse(description.person?.properties_json ?? "{}")).toMatchObject({
			from: "source",
		});
	});

	it("keeps the static cohorts a person was added to, and takes one out", async () => {
		const { stub } = await objectFor("member");
		await stub.ensure(project, "member", steps(step()), false, "[]");
		expect(await stub.cohortMembership(7, true)).toEqual({ kind: "person", static_cohorts: [7] });
		await stub.cohortMembership(5, true);
		await stub.cohortMembership(5, true);
		expect((await stub.describe()).person?.static_cohorts).toEqual([5, 7]);

		expect(await stub.cohortMembership(7, false)).toEqual({ kind: "person", static_cohorts: [5] });
		// Membership is not the person's version: the persons table has no cohorts.
		expect((await stub.describe()).person?.version).toBe(0);
	});

	it("adds nobody to a cohort where there is no person, and keeps no storage for trying", async () => {
		const { stub } = await objectFor("nobody");
		expect(await stub.cohortMembership(1, true)).toEqual({ kind: "missing" });
		const description = await stub.describe();
		expect(description.home).toBeNull();
		expect(description.person).toBeNull();
	});

	it("carries static cohorts to the survivor of a merge, and points later changes there", async () => {
		const { id: targetId, stub: target } = await objectFor("user");
		await target.ensure(project, "user", steps(step()), true, "[]");
		const { id: sourceId, stub: source } = await objectFor("anon");
		await source.ensure(project, "anon", steps(step()), false, "[]");
		await source.cohortMembership(3, true);
		await target.cohortMembership(4, true);

		const away = await source.mergeAway(targetId, false);
		if (away.kind !== "merged") throw new Error(`expected a merge, got ${away.kind}`);
		expect(away.source.static_cohorts).toEqual([3]);
		await target.absorb(JSON.stringify(away.source), JSON.stringify(step()));
		expect((await target.describe()).person?.static_cohorts).toEqual([3, 4]);

		expect(await source.cohortMembership(9, true)).toEqual({
			kind: "merged",
			merged_into: targetId,
		});
		// Asked by the merged-away id, the survivor is changed.
		expect(await setCohortMembership(env.PERSON, sourceId, 9, true, project)).toBe(targetId);
		expect((await personById(env.PERSON, sourceId, project))?.static_cohorts).toEqual([3, 4, 9]);
		expect(await setCohortMembership(env.PERSON, sourceId, 3, false, project)).toBe(targetId);
		expect((await personById(env.PERSON, targetId, project))?.static_cohorts).toEqual([4, 9]);
		expect(await setCohortMembership(env.PERSON, "not-a-person-id", 3, true, project)).toBeNull();
		// Asked as their project, they are found; as another, there is no such person.
		expect((await personById(env.PERSON, sourceId, project))?.id).toBe(targetId);
		expect(await personById(env.PERSON, sourceId, "another-project")).toBeNull();
		expect(await setCohortMembership(env.PERSON, sourceId, 5, true, "another-project")).toBeNull();
		expect(await setCohortMembership(env.PERSON, sourceId, 5, true, project)).toBe(targetId);
		expect((await personById(env.PERSON, targetId, project))?.static_cohorts).toEqual([4, 5, 9]);
	});

	it("forgets a person's static cohorts when it is erased", async () => {
		const { stub } = await objectFor("erased");
		await stub.ensure(project, "erased", steps(step()), false, "[]");
		await stub.cohortMembership(2, true);
		await stub.erase();
		await stub.ensure(project, "erased", steps(step()), false, "[]");
		expect((await stub.describe()).person?.static_cohorts).toEqual([]);
	});

	it("counts a person's tallies live and from their seed, each once, into each incarnation", async () => {
		const { id, stub } = await objectFor("counted");
		await stub.ensure(project, "counted", steps(step()), false, "[]");
		const today = Math.floor(Date.now() / 86_400_000);
		const live = (...deltas: [number, object][]) =>
			stub.observeTallies(
				JSON.stringify(deltas.map(([since, counts]) => ({ key: "k", since, counts }))),
			);
		const tallies = async () => (await stub.describe()).person?.tallies;
		expect(await live([100, { last: 5, days: { [today]: 1 } }])).toEqual({ kind: "person" });
		await live([100, { last: 7, days: { [today]: 2 } }]);
		const counts = JSON.stringify({ last: 3, days: { [today - 1]: 4, [today]: 1 } });
		expect(await stub.seedTally("k", 100, counts, id)).toEqual({ kind: "person" });
		// A retried seed folds nothing more.
		await stub.seedTally("k", 100, counts, id);
		expect(await tallies()).toEqual({
			k: [{ since: 100, last: 7, days: { [today - 1]: 4, [today]: 4 }, seeded: [id] }],
		});
		// Made again, the tally counts in both incarnations at once, each its own delta.
		await live([200, { n: 1 }], [100, { n: 1 }]);
		expect((await tallies())?.k?.map((state) => [state.since, state.n])).toEqual([
			[200, 1],
			[100, 1],
		]);
		// A third drops the oldest, and counts older than both kept change nothing.
		await live([300, { n: 1 }]);
		await live([100, { last: 99 }]);
		expect((await tallies())?.k?.map((state) => state.since)).toEqual([300, 200]);
		// Days past the horizon are dropped as they are written.
		await live([300, { days: { [today - 500]: 1, [today]: 1 } }]);
		expect((await tallies())?.k?.[0]?.days).toEqual({ [today]: 1 });
		// Tallies are not the person's version: the persons table has none.
		expect((await stub.describe()).person?.version).toBe(0);
	});

	it("keeps no tally where there is no person, and no storage for trying", async () => {
		const { stub } = await objectFor("nobody");
		expect(
			await stub.observeTallies(JSON.stringify([{ key: "k", since: 1, counts: { n: 1 } }])),
		).toEqual({ kind: "missing" });
		expect(await stub.seedTally("k", 1, "{}", "x")).toEqual({ kind: "missing" });
		const description = await stub.describe();
		expect(description.home).toBeNull();
		expect(description.person).toBeNull();
	});

	it("carries tallies to the survivor of a merge, and counts later events there", async () => {
		const { id: targetId, stub: target } = await objectFor("user");
		await target.ensure(project, "user", steps(step()), true, "[]");
		const { id: sourceId, stub: source } = await objectFor("anon");
		await source.ensure(project, "anon", steps(step()), false, "[]");
		const today = Math.floor(Date.now() / 86_400_000);
		await source.observeTallies(
			JSON.stringify([
				{ key: "a", since: 1, counts: { first: 10, last: 20, days: { [today]: 2 } } },
				{ key: "b", since: 1, counts: { n: 1 } },
			]),
		);
		await target.seedTally(
			"a",
			1,
			JSON.stringify({ first: 5, last: 15, days: { [today]: 3 } }),
			targetId,
		);

		const away = await source.mergeAway(targetId, false);
		if (away.kind !== "merged") throw new Error(`expected a merge, got ${away.kind}`);
		expect(Object.keys(away.source.tallies ?? {})).toEqual(["a", "b"]);
		await target.absorb(JSON.stringify(away.source), JSON.stringify(step()));
		// Absorbed again, as a retried merge would be: nothing is counted twice.
		await target.absorb(JSON.stringify(away.source), JSON.stringify(step()));
		expect((await target.describe()).person?.tallies).toEqual({
			a: [{ since: 1, first: 5, last: 20, days: { [today]: 5 }, seeded: [targetId] }],
			b: [{ since: 1, n: 1 }],
		});

		// Later counts, and a seed worked out for the source before the merge, land on the survivor, once.
		expect(
			await observeTallies(env.PERSON, project, sourceId, [
				{ key: "b", since: 1, counts: { n: 2 } },
			]),
		).toBe(true);
		const seed = { days: { [today - 1]: 1 } };
		expect(await seedTally(env.PERSON, project, sourceId, "a", 1, seed)).toBe(true);
		expect(await seedTally(env.PERSON, project, sourceId, "a", 1, seed)).toBe(true);
		expect((await personById(env.PERSON, sourceId, project))?.tallies).toEqual({
			a: [
				{
					since: 1,
					first: 5,
					last: 20,
					days: { [today - 1]: 1, [today]: 5 },
					seeded: [targetId, sourceId],
				},
			],
			b: [{ since: 1, n: 3 }],
		});
		expect(await seedTally(env.PERSON, project, "not-a-person-id", "a", 1, {})).toBe(false);
	});

	it("forgets a person's tallies when it is erased", async () => {
		const { stub } = await objectFor("erased");
		await stub.ensure(project, "erased", steps(step()), false, "[]");
		await stub.observeTallies(JSON.stringify([{ key: "k", since: 1, counts: { n: 1 } }]));
		await stub.erase();
		await stub.ensure(project, "erased", steps(step()), false, "[]");
		expect((await stub.describe()).person?.tallies).toEqual({});
	});

	it("only moves an id that still belongs to the person that merged away", async () => {
		const { stub } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");

		expect(await stub.move("anon", "someone-else", "third-person")).toEqual({
			changed: false,
			version: 1,
		});
		expect(await stub.move("anon", "first-person", "third-person")).toEqual({
			changed: true,
			version: 2,
		});
	});

	it("writes an override in the same write as every mapping change, and only then", async () => {
		const { stub } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");
		await stub.move("anon", "someone-else", "third-person");
		await stub.move("anon", "first-person", "third-person");

		const { pending_overrides } = await stub.describe();
		expect(pending_overrides).toMatchObject([
			{ project_id: project, distinct_id: "anon", person_id: "first-person", version: 1 },
			{ project_id: project, distinct_id: "anon", person_id: "third-person", version: 2 },
		]);
	});

	it("delivers its outbox, and keeps it when the stream refuses", async () => {
		const { id, stub, pool } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");

		const refused = await runInDurableObject(pool, async (object, state) => {
			const instance = object as unknown as PersonDO;
			await instance.deliver({
				overrides: {
					send: async () => {
						throw new Error("stream unavailable");
					},
				},
			});
			return {
				pending: instance.describe(id).pending_overrides.length,
				alarm: await state.storage.getAlarm(),
			};
		});
		// Kept, with a retry scheduled.
		expect(refused.pending).toBe(1);
		expect(refused.alarm).not.toBeNull();

		const sent: OverrideRecord[] = [];
		await runInDurableObject(pool, async (object, state) => {
			const instance = object as unknown as PersonDO;
			await instance.deliver({
				overrides: { send: async (records) => void sent.push(...records) },
			});
			await state.storage.deleteAlarm();
		});
		expect(sent).toMatchObject([{ distinct_id: "anon", person_id: "first-person", version: 1 }]);
		expect(typeof sent[0]?.created_at).toBe("string");
		expect((await stub.describe()).pending_overrides).toEqual([]);
	});

	it("keeps the person's latest version pending for the persons table", async () => {
		const { id, stub } = await objectFor("visitor");
		await stub.ensure(
			project,
			"visitor",
			steps(
				step({
					timestamp: Date.parse("2026-09-17T11:42:00Z"),
					ops: ops({ set: { plan: "free" } }),
				}),
			),
			false,
			"[]",
		);
		expect((await stub.describe()).pending_person).toMatchObject({
			project_id: project,
			id,
			created_at: Date.parse("2026-09-17T11:42:00Z"),
			is_identified: false,
			is_deleted: false,
			version: 0,
			last_seen_at: Date.parse("2026-09-17T11:00:00Z"),
		});

		// Written again before delivery: only the latest is pending.
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "pro" } }) })),
			false,
			"[]",
		);
		const pending = (await stub.describe()).pending_person;
		expect(pending?.version).toBe(1);
		expect(JSON.parse(pending?.properties ?? "{}").plan).toBe("pro");
	});

	it("retires a merged-away person with PostHog's tombstone", async () => {
		const { id, stub } = await objectFor("alice");
		await stub.ensure(project, "alice", steps(step({ ops: ops({ set: { a: 1 } }) })), false, "[]");
		await stub.mergeAway("bob-person", false);

		expect((await stub.describe()).pending_person).toMatchObject({
			id,
			properties: "{}",
			is_deleted: true,
			version: 1,
		});
		// The properties themselves stay, for a merge that stopped short.
		expect(JSON.parse((await stub.describe()).person?.properties_json ?? "{}")).toMatchObject({
			a: 1,
		});
	});

	it("gathers a burst of writes into one alarm, and sends the person once, as it ended up", async () => {
		const { stub, pool } = await objectFor("visitor");
		const sent = await withPersonsStream(pool);

		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		const alarm = await alarmOf(pool);
		expect(alarm).not.toBeNull();

		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "pro" } }) })),
			false,
			"[]",
		);
		// A second write leaves the alarm where it was, rather than pushing
		// delivery back.
		expect(await alarmOf(pool)).toBe(alarm);

		expect(await runDurableObjectAlarm(pool)).toBe(true);
		expect(sent.map((r) => [r.version, JSON.parse(r.properties).plan])).toEqual([[1, "pro"]]);
		expect(typeof sent[0]?.created_at).toBe("string");
		// Nothing left, so nothing scheduled.
		expect((await stub.describe()).pending_person).toBeNull();
		expect(await alarmOf(pool)).toBeNull();
	});

	it("sets no alarm for a call that leaves nothing to deliver", async () => {
		const { stub, pool } = await objectFor("visitor");
		const sent = await withPersonsStream(pool);
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		await runDurableObjectAlarm(pool);
		expect(sent).toHaveLength(1);

		// The same value again: not a write, so nothing is pending.
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		expect(await alarmOf(pool)).toBeNull();
	});

	it("sends a write that lands while it is sending in the send after", async () => {
		const { id, stub, pool } = await objectFor("visitor");
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);

		const after = await runInDurableObject(pool, async (object) => {
			const instance = object as unknown as PersonDO;
			const sent: number[] = [];
			await instance.deliver({
				persons: {
					send: async (records) => {
						sent.push(...records.map((r) => r.version));
						// Another request's write, while this one waits on the stream.
						await instance.apply(
							id,
							steps(step({ ops: ops({ set: { plan: "pro" } }) })),
							false,
							"[]",
						);
					},
				},
			});
			return { sent };
		});
		// Too late for the send it landed during, it goes in the next.
		expect(after.sent).toEqual([0, 1]);
		expect((await stub.describe()).pending_person).toBeNull();
	});

	it("keeps the person's version when the stream refuses, and tries again later", async () => {
		const { stub, pool } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");

		const refused = await runInDurableObject(pool, async (object, state) => {
			await (object as unknown as PersonDO).deliver({
				persons: {
					send: async () => {
						throw new Error("stream unavailable");
					},
				},
			});
			return { alarm: await state.storage.getAlarm() };
		});
		expect(refused.alarm).not.toBeNull();
		expect((await stub.describe()).pending_person?.version).toBe(0);
	});

	it("never lowers the version it has delivered", async () => {
		const { id, stub, pool } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");
		const delivered = await runInDurableObject(pool, (_object, state) => {
			const storage = new CellStorage(
				state.storage.sql,
				id,
				project,
				new PoolTables(state.storage.sql),
			);
			storage.markPersonDelivered(3);
			storage.markPersonDelivered(1);
			storage.markHomeDelivered(2);
			storage.markHomeDelivered(0);
			return { person: storage.personDelivered(), home: storage.homeDelivered() };
		});
		expect(delivered).toEqual({ person: 3, home: 2 });
	});

	it("keeps the distinct id's home pending for the person_distinct_ids table, its latest version", async () => {
		const { id, stub, pool } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");
		expect((await stub.describe()).pending_home).toEqual({
			project_id: project,
			distinct_id: "visitor",
			person_id: id,
			person_key: personKeyFor(id),
			version: 0,
		});

		const sent: DistinctIdRecord[] = [];
		const deliver = () =>
			runInDurableObject(pool, async (object, state) => {
				await (object as unknown as PersonDO).deliver({
					distinctIds: { send: async (records) => void sent.push(...records) },
				});
				await state.storage.deleteAlarm();
			});
		await deliver();
		expect(sent.map((row) => [row.person_id, row.version])).toEqual([[id, 0]]);
		expect((await stub.describe()).pending_home).toBeNull();

		// Merged away twice before delivery: only where it ended up is sent.
		await stub.mergeAway("bob-person", false);
		await stub.move("visitor", "bob-person", "carol-person");
		await deliver();
		expect(sent.map((row) => [row.person_id, row.version])).toEqual([
			[id, 0],
			["carol-person", 2],
		]);
		expect(sent[1]?.person_key).toBe(personKeyFor("carol-person"));
	});

	it("keeps an attached distinct id's home pending, and keeps it when the stream refuses", async () => {
		const { stub, pool } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");
		const refused = await runInDurableObject(pool, async (object, state) => {
			await (object as unknown as PersonDO).deliver({
				distinctIds: {
					send: async () => {
						throw new Error("stream unavailable");
					},
				},
			});
			return { alarm: await state.storage.getAlarm() };
		});
		expect(refused.alarm).not.toBeNull();
		expect((await stub.describe()).pending_home).toMatchObject({
			distinct_id: "anon",
			person_id: "first-person",
			version: 1,
		});
	});

	it("refuses to act for a distinct id that is not its own", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");

		let error: unknown;
		try {
			await stub.lookup("somebody-else");
		} catch (caught) {
			error = caught;
		}
		expect(String(error)).toContain("belongs to another distinct id");
	});

	it("refuses to run under anything but a pool's name", async () => {
		const unnamed = env.PERSON.get(env.PERSON.newUniqueId());
		// A plain await, deliberately not `expect(...).rejects`. An RPC promise
		// treats property access as a pipelined call, so anything that inspects it
		// before awaiting spawns a second call that rejects with no one listening.
		let error: unknown;
		try {
			await unnamed.read(await personIdFor(project, "visitor"));
		} catch (caught) {
			error = caught;
		}
		expect(String(error)).toContain("must be addressed as a pool");
	});
});

describe("a pool", () => {
	const configured = poolSlots();
	afterEach(() => __usePoolSlots(configured));

	/** Distinct ids whose cells share one pool of 1,024, found by trying. */
	async function neighbours(count: number): Promise<Array<{ distinctId: string; id: string }>> {
		const bySlot = new Map<number, Array<{ distinctId: string; id: string }>>();
		for (let n = 0; ; n++) {
			const distinctId = `neighbour-${n}`;
			const id = await personIdFor(project, distinctId);
			const slot = bySlot.get(slotOf(id)) ?? [];
			slot.push({ distinctId, id });
			bySlot.set(slotOf(id), slot);
			if (slot.length === count) return slot;
		}
	}

	it("keeps its cells apart, and refuses one that is another pool's", async () => {
		const [a, b] = (await neighbours(2)) as [
			{ distinctId: string; id: string },
			{ distinctId: string; id: string },
		];
		const cellA = personCell(env.PERSON, project, a.id);
		const cellB = personCell(env.PERSON, project, b.id);
		await cellA.ensure(
			project,
			a.distinctId,
			steps(step({ ops: ops({ set: { who: "a" } }) })),
			false,
			"[]",
		);
		await cellB.ensure(
			project,
			b.distinctId,
			steps(step({ ops: ops({ set: { who: "b" } }) })),
			false,
			"[]",
		);
		expect(JSON.parse((await cellA.describe()).person?.properties_json ?? "{}")).toEqual({
			who: "a",
		});
		expect(JSON.parse((await cellB.describe()).person?.properties_json ?? "{}")).toEqual({
			who: "b",
		});
		expect(await cellA.lookup(a.distinctId)).toMatchObject({ kind: "person" });

		// A cell asked of a pool it is not in would be written where nothing finds it.
		const other = await personIdFor(project, "elsewhere");
		const wrong =
			slotOf(other) === slotOf(a.id) ? null : env.PERSON.getByName(poolName(project, a.id));
		if (wrong) {
			let error: unknown;
			try {
				await wrong.read(other);
			} catch (caught) {
				error = caught;
			}
			expect(String(error)).toContain("holds no cell");
		}
		// Nor is it another project's pool.
		let error: unknown;
		try {
			await env.PERSON.getByName(poolName(project, a.id)).ensure(
				a.id,
				"another-project",
				a.distinctId,
				steps(step()),
				false,
				"[]",
			);
		} catch (caught) {
			error = caught;
		}
		expect(String(error)).toContain("not another-project's");
	});

	it("erases a cell, and leaves its neighbours and their outbox", async () => {
		const [a, b] = (await neighbours(2)) as [
			{ distinctId: string; id: string },
			{ distinctId: string; id: string },
		];
		const cellA = personCell(env.PERSON, project, a.id);
		const cellB = personCell(env.PERSON, project, b.id);
		await cellA.ensure(project, a.distinctId, steps(step()), false, "[]");
		await cellB.ensure(project, b.distinctId, steps(step()), false, "[]");
		await cellB.mergeAway("someone", false);

		const held = await cellA.erase();
		expect(held.person).not.toBeNull();
		expect(await cellA.describe()).toMatchObject({
			home: null,
			person: null,
			pending_person: null,
		});
		expect((await cellB.describe()).pending_person).toMatchObject({ id: b.id, is_deleted: true });
		expect((await cellB.describe()).home).toMatchObject({ distinct_id: b.distinctId });
	});

	it("delivers many cells in one send, and each cell's latest version once", async () => {
		__usePoolSlots(1);
		const cells = await Promise.all(
			Array.from({ length: 30 }, async (_, n) => {
				const distinctId = `many-${n}`;
				return {
					distinctId,
					cell: personCell(env.PERSON, project, await personIdFor(project, distinctId)),
				};
			}),
		);
		for (const { distinctId, cell } of cells) {
			await cell.ensure(
				project,
				distinctId,
				steps(step({ ops: ops({ set: { n: 1 } }) })),
				false,
				"[]",
			);
			await cell.ensure(
				project,
				distinctId,
				steps(step({ ops: ops({ set: { n: 2 } }) })),
				false,
				"[]",
			);
		}
		const pool = env.PERSON.getByName(poolName(project, await personIdFor(project, "many-0")));
		const sends: PersonVersionRecord[][] = [];
		const homes: DistinctIdRecord[][] = [];
		await runInDurableObject(pool, async (object, state) => {
			await (object as unknown as PersonDO).deliver({
				persons: { send: async (records) => void sends.push(records) },
				distinctIds: { send: async (records) => void homes.push(records) },
			});
			await state.storage.deleteAlarm();
		});
		expect(sends).toHaveLength(1);
		expect(sends[0]?.map((r) => [r.version, JSON.parse(r.properties).n])).toEqual(
			Array.from({ length: 30 }, () => [1, 2]),
		);
		expect(homes).toHaveLength(1);
		expect(homes[0]).toHaveLength(30);
		for (const { cell } of cells) expect((await cell.describe()).pending_person).toBeNull();
	});

	it("takes fifty merges at once in one object, and ends as one at a time would", async () => {
		__usePoolSlots(1);
		const N = 50;
		const pageview = (anon: string) => step({ ops: ops({ set: { seen: anon } }) });
		const identify = (anon: string, user: string) =>
			step({
				ops: ops({ set: { email: `${user}@example.com` } }),
				merge: { kind: "identify", other_distinct_id: anon },
			});

		const pooled = new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
		const memory = new MemoryPersonObjects();
		const alone = new PersonLayer({ objects: memory.get });
		for (let i = 0; i < N; i++) {
			await pooled.process(project, `anon-${i}`, [pageview(`anon-${i}`)]);
			await alone.process(project, `anon-${i}`, [pageview(`anon-${i}`)]);
		}
		// Every merge at once, each its own request, half of them crossing into a
		// neighbour's anonymous id, which another merge is taking at the same time.
		const merges = Array.from({ length: N }, (_, i) => ({
			user: `user-${i}`,
			anon: i % 2 === 0 ? `anon-${i}` : `anon-${i - 1}`,
		}));
		await Promise.all(
			merges.map(({ user, anon }) => pooled.process(project, user, [identify(anon, user)])),
		);
		for (const { user, anon } of merges) await alone.process(project, user, [identify(anon, user)]);

		const seen = async (distinctId: string, at: (id: string) => Promise<Description>) => {
			const homeId = await personIdFor(project, distinctId);
			const home = (await at(homeId)).home;
			if (!home) return null;
			const { person } = await at(home.person_id);
			return person ? { ids: person.distinct_ids.length, identified: person.is_identified } : null;
		};
		for (let i = 0; i < N; i++) {
			for (const distinctId of [`anon-${i}`, `user-${i}`]) {
				const there = await seen(distinctId, (id) =>
					personCell(env.PERSON, project, id).describe(),
				);
				const here = await seen(distinctId, async (id) => memory.describe(id));
				expect([distinctId, there]).toEqual([distinctId, here]);
			}
		}
		// Each id belongs to someone, and a person's ids all point back at them.
		for (let i = 0; i < N; i++) {
			const user = await personByDistinctId(env.PERSON, project, `user-${i}`);
			expect(user).not.toBeNull();
			for (const id of user?.distinct_ids ?? [])
				expect((await personByDistinctId(env.PERSON, project, id))?.id).toBe(user?.id);
		}
	}, 60_000);
});

describe("the persons an isolate keeps", () => {
	const people = () => new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
	const set = (properties: Record<string, unknown>) => [step({ ops: ops({ set: properties }) })];

	it("keeps none past a few dozen kilobytes, which are read from their object or the colo each time", async () => {
		__clearLocalCache();
		const resolver = people();
		await resolver.process(project, "small", set({ plan: "pro" }));
		const one = localCacheSize();
		expect(one.entries).toBe(1);
		expect(one.chars).toBeGreaterThan(0);
		// Half a megabyte of a person: 5,000 of those kept would be twenty isolates' memory.
		await resolver.process(project, "big", set({ blob: "x".repeat(500_000) }));
		expect(localCacheSize()).toEqual(one);
		// Answered all the same, from their object.
		const again = await people().process(project, "big", [step()]);
		expect(again.cached).toBe(false);
		expect(String(again.results[0]?.properties.blob)).toHaveLength(500_000);
		// One that grows past it is let go; one that shrinks back is kept again.
		await resolver.process(project, "small", set({ blob: "x".repeat(MAX_LOCAL_ENTRY_CHARS) }));
		expect(localCacheSize()).toEqual({ entries: 0, chars: 0 });
		await resolver.process(project, "small", set({ blob: "x" }));
		expect(localCacheSize().entries).toBe(1);
	});

	it("keeps no more than a sixth of an isolate's memory between them, the oldest let go first", async () => {
		__clearLocalCache();
		const resolver = people();
		// Each just under what one may be: 270 of them are past the whole.
		const each = { blob: "x".repeat(MAX_LOCAL_ENTRY_CHARS - 400) };
		for (let i = 0; i < 270; i++) await resolver.process(project, `visitor-${i}`, set(each));
		const kept = localCacheSize();
		expect(kept.chars).toBeLessThanOrEqual(MAX_LOCAL_CHARS);
		expect(kept.entries).toBeLessThan(270);
		expect(kept.entries).toBeGreaterThan(240);
		// The newest is answered from here, touching no object; the first was let go.
		const newest = people();
		expect((await newest.process(project, "visitor-269", [step()])).cached).toBe(true);
		const oldest = people();
		await oldest.process(project, "visitor-0", [step()]);
		expect(oldest.touches).toBeGreaterThan(0);
		__clearLocalCache();
	}, 60_000);
});

describe("what a call holds of its persons, where its caller has room for only so much", () => {
	const people = () => new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
	const set = (properties: Record<string, unknown>) => [step({ ops: ops({ set: properties }) })];
	const ROOM = 64_000;

	it("stops a write whose answer is past it, writing nothing, and says how much; asked with room for it, it lands", async () => {
		__clearLocalCache();
		await people().process(project, "big", set({ blob: "x".repeat(100_000) }));
		const stopped = await people().process(project, "big", set({ plan: "pro" }), ROOM);
		expect(stopped.results).toEqual([]);
		// The person as the write would leave them, whom the event is stamped with.
		const over = stopped.over as number;
		expect(over).toBe(JSON.stringify({ blob: "x".repeat(100_000), plan: "pro" }).length);
		const { stub } = await objectFor("big");
		const kept = await stub.read();
		expect(
			kept.kind === "person" && [kept.person.version, kept.person.properties_json.length],
		).toEqual([0, over - ',"plan":"pro"'.length]);
		// A character short of it, still; with it, written, and stamped whole.
		expect((await people().process(project, "big", set({ plan: "pro" }), over - 1)).over).toBe(
			over,
		);
		const landed = await people().process(project, "big", set({ plan: "pro" }), over);
		expect(landed.over).toBeUndefined();
		expect(landed.bytes).toBe(over);
		expect(landed.results[0]?.properties).toMatchObject({ plan: "pro" });
		// A person within it is answered as ever, and how much of them is said:
		// the person as made, and their first event's snapshot of them.
		const small = await people().process(project, "small", set({ plan: "free" }), ROOM);
		expect(small.results[0]?.properties).toEqual({ plan: "free" });
		expect(small.bytes).toBe(2 * '{"plan":"free"}'.length);
	});

	it("makes no one whose first event is past it", async () => {
		__clearLocalCache();
		const first = set({ blob: "x".repeat(100_000) });
		const stopped = await people().process(project, "new", first, ROOM);
		expect(stopped).toMatchObject({ results: [], over: expect.any(Number) });
		expect(await people().lookup(project, "new")).toBeNull();
		const made = await people().process(project, "new", first, stopped.over);
		expect(String(made.results[0]?.properties.blob)).toHaveLength(100_000);
	});

	it("counts each different snapshot a call answers, not the person alone", async () => {
		__clearLocalCache();
		await people().process(project, "pages", set({ blob: "x".repeat(20_000) }));
		// Four pages of a person of 20 KB: each event's snapshot is its own, and 80 KB between them.
		const pages = [1, 2, 3, 4].flatMap((n) => set({ $current_url: `/page/${n}` }));
		const stopped = await people().process(project, "pages", pages, ROOM);
		expect(stopped.results).toEqual([]);
		expect(stopped.over).toBeGreaterThan(80_000);
		const landed = await people().process(project, "pages", pages, stopped.over);
		expect(landed.results.map((result) => result.properties.$current_url)).toEqual([
			"/page/1",
			"/page/2",
			"/page/3",
			"/page/4",
		]);
	});

	it("looks a person up without their properties past it, and keeps no such answer", async () => {
		__clearLocalCache();
		await people().process(project, "big", set({ blob: "x".repeat(100_000) }));
		const kept = localCacheSize();
		const slim = await people().lookup(project, "big", ROOM);
		expect(slim).toMatchObject({ properties: {}, over: '{"blob":""}'.length + 100_000 });
		expect(slim?.person_id).toBe((await objectFor("big")).id);
		expect(localCacheSize()).toEqual(kept);
		const whole = await people().lookup(project, "big");
		expect(whole?.over).toBeUndefined();
		expect(String(whole?.properties.blob)).toHaveLength(100_000);
	});

	it("stops before a merge whose persons are past it, merging nothing; with room, merges", async () => {
		__clearLocalCache();
		await people().process(project, "user", set({ blob: "x".repeat(100_000) }));
		await people().process(project, "anon", set({ seen: "once" }));
		const identify = [
			step({
				merge: { kind: "identify", other_distinct_id: "anon" },
				ops: ops({ set: { plan: "pro" } }),
			}),
		];
		const stopped = await people().process(project, "user", identify, ROOM);
		expect(stopped.results).toEqual([]);
		expect(stopped.over).toBeGreaterThan(200_000);
		// Two persons still.
		const user = (await objectFor("user")).id;
		expect((await people().lookup(project, "anon"))?.person_id).not.toBe(user);
		const merged = await people().process(project, "user", identify, stopped.over);
		expect(merged.over).toBeUndefined();
		expect(merged.results[0]).toMatchObject({ person_id: user });
		expect(merged.results[0]?.properties).toMatchObject({ plan: "pro", seen: "once" });
		expect(merged.bytes).toBeLessThanOrEqual(stopped.over as number);
		__clearLocalCache();
		expect((await people().lookup(project, "anon"))?.person_id).toBe(user);
		// Two small persons merge within what any call has room for.
		await people().process(project, "a", set({ a: 1 }));
		await people().process(project, "b", set({ b: 2 }));
		const small = await people().process(
			project,
			"a",
			[step({ merge: { kind: "identify", other_distinct_id: "b" } })],
			ROOM,
		);
		expect(small.results[0]?.properties).toMatchObject({ a: 1, b: 2 });
	});

	it("keeps a person past what the isolate keeps out of the colo's cache too, so a cached one is always small", async () => {
		__clearLocalCache();
		const cache = await caches.open(`persons-${project}`);
		const pending: Promise<unknown>[] = [];
		const withCache = () =>
			new DOPersonResolver({
				namespace: env.PERSON,
				waitUntil: (promise) => void pending.push(promise),
				cache,
			});
		await withCache().process(project, "small", set({ plan: "pro" }));
		await withCache().process(project, "big", set({ blob: "x".repeat(100_000) }));
		await Promise.all(pending);
		__clearLocalCache();
		// The small one from the colo, no object touched; the big one from its object, each time.
		const small = withCache();
		expect((await small.process(project, "small", [step()])).cached).toBe(true);
		expect(small.touches).toBe(0);
		const big = withCache();
		expect((await big.process(project, "big", [step()], ROOM)).over).toBeGreaterThan(100_000);
		expect(big.touches).toBeGreaterThan(0);
		// One that grows past it leaves the colo's cache.
		await withCache().process(project, "small", set({ blob: "x".repeat(MAX_LOCAL_ENTRY_CHARS) }));
		await Promise.all(pending);
		__clearLocalCache();
		const grown = withCache();
		await grown.process(project, "small", [step()]);
		expect(grown.touches).toBeGreaterThan(0);
		__clearLocalCache();
	});
});

describe("an invocation that counts its subrequests", () => {
	const set = (properties: Record<string, unknown>) => [step({ ops: ops({ set: properties }) })];
	const counted = (left: number, keep: number, cache?: Cache) => {
		const allowance = new Allowance(left);
		const resolver = new DOPersonResolver({
			namespace: env.PERSON,
			waitUntil: () => {},
			calls: { allowance, keep },
			...(cache ? { cache } : {}),
		});
		return { allowance, resolver };
	};

	it("spends one for each object it asks, and asks none with no more than it keeps left", async () => {
		__clearLocalCache();
		const { allowance, resolver } = counted(10, 4);
		const made = await resolver.process(project, "first", set({ plan: "pro" }));
		expect(made.results[0]?.properties).toEqual({ plan: "pro" });
		expect(10 - allowance.left).toBe(resolver.touches);
		expect(resolver.touches).toBeGreaterThan(0);
		// One the isolate holds is answered still, asking nothing.
		const before = allowance.left;
		expect((await resolver.process(project, "first", [step()])).cached).toBe(true);
		expect(allowance.left).toBe(before);

		// At what it keeps: a write is not begun, and nothing of it is written.
		const out = counted(5, 4);
		const later = await out.resolver.process(project, "second", set({ plan: "pro" }));
		expect(later).toEqual({ results: [], cached: false, later: true });
		expect(out.resolver.touches).toBe(0);
		expect(out.allowance.left).toBe(5);
		__clearLocalCache();
		expect(
			await new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} }).lookup(
				project,
				"second",
			),
		).toBeNull();
		// Nor a lookup: whose the id is is not said, rather than said to be no one's.
		expect(await out.resolver.lookup(project, "first")).toEqual({
			person_id: "",
			properties: {},
			created_at: 0,
			later: true,
		});
	});

	it("never begins a merge without the calls to finish it, and merges once it has them", async () => {
		__clearLocalCache();
		const plain = () => new DOPersonResolver({ namespace: env.PERSON, waitUntil: () => {} });
		await plain().process(project, "user", set({ plan: "pro" }));
		await plain().process(project, "anon", set({ seen: "once" }));
		const identify = [step({ merge: { kind: "identify", other_distinct_id: "anon" } })];
		__clearLocalCache();
		// A call short of a merge's worth past what it keeps: stopped before the first lookup.
		const short = counted(MERGE_CALLS + 100 - 1, 100);
		expect(await short.resolver.process(project, "user", identify)).toEqual({
			results: [],
			cached: false,
			later: true,
		});
		expect(short.resolver.touches).toBe(0);
		const user = (await objectFor("user")).id;
		expect((await plain().lookup(project, "anon"))?.person_id).not.toBe(user);
		// With them, merged, each call counted.
		__clearLocalCache();
		const enough = counted(MERGE_CALLS + 100, 100);
		const merged = await enough.resolver.process(project, "user", identify);
		expect(merged.results[0]).toMatchObject({ person_id: user });
		expect(merged.results[0]?.properties).toMatchObject({ plan: "pro", seen: "once" });
		expect(MERGE_CALLS + 100 - enough.allowance.left).toBe(enough.resolver.touches);
		expect(enough.resolver.touches).toBeLessThanOrEqual(MERGE_CALLS);
		__clearLocalCache();
		expect((await plain().lookup(project, "anon"))?.person_id).toBe(user);
	});

	it("asks the colo's cache within its share of the Cache API's calls, each a subrequest, and its objects after", async () => {
		__clearLocalCache();
		const asked = { match: 0, put: 0, delete: 0 };
		const cache = {
			match: async () => {
				asked.match++;
				return undefined;
			},
			put: async () => {
				asked.put++;
			},
			delete: async () => {
				asked.delete++;
				return true;
			},
		} as unknown as Cache;
		const { allowance, resolver } = counted(SUBREQUESTS, CALLS_KEPT, cache);
		// Each new visitor: the colo asked, then their object, then the colo told.
		const visitors = PERSON_CACHE_CALLS / 2 + 20;
		for (let n = 0; n < visitors; n++) {
			await resolver.process(project, `visitor-${n}`, set({ n }));
		}
		expect(asked.match + asked.put + asked.delete).toBe(PERSON_CACHE_CALLS);
		expect(PERSON_CACHE_CALLS).toBe(CACHE_CALLS - 100);
		// Past it every visitor is made all the same, by their object alone.
		expect(resolver.touches).toBeGreaterThanOrEqual(visitors);
		expect(SUBREQUESTS - allowance.left).toBe(resolver.touches + PERSON_CACHE_CALLS);
		__clearLocalCache();
	}, 60_000);
});
