// The object on its own: what each call does to one PersonDO's state. How
// objects combine into PostHog's semantics is posthog-person-state.test.ts.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { personIdFor } from "@plovent/ingest";
import { type PersonOps, type PersonStep, personKeyFor } from "@plovent/schema";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type DistinctIdRecord,
	type OverrideRecord,
	type PersonDO,
	type PersonStream,
	type PersonVersionRecord,
	SqlPersonStorage,
} from "./do.ts";
import { observeTallies, personById, seedTally, setCohortMembership } from "./people.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `do${runs}x${Math.floor(Math.random() * 1e9)}`;
});

async function objectFor(distinctId: string) {
	const id = await personIdFor(project, distinctId);
	return { id, stub: env.PERSON.getByName(id) };
}

function ops(partial: Partial<PersonOps> = {}): PersonOps {
	return { set: {}, set_once: {}, unset: [], denied: false, force: false, ...partial };
}

function step(partial: Partial<PersonStep> = {}): PersonStep {
	return { timestamp: 1_700_000_000_000, ops: ops(), merge: null, ...partial };
}

const steps = (...list: PersonStep[]) => JSON.stringify(list);

type Stub = ReturnType<typeof env.PERSON.getByName>;

/** Binds a persons stream for this one object, as `PERSONS` would be in production. */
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
		const { stub } = await objectFor("stranger");
		expect(await stub.lookup("stranger")).toEqual({ kind: "none" });
		expect(await stub.read()).toEqual({ kind: "missing" });

		const tables = await runInDurableObject(stub, (_instance, state) =>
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
		expect(await setCohortMembership(env.PERSON, sourceId, 9, true)).toBe(targetId);
		expect((await personById(env.PERSON, sourceId))?.static_cohorts).toEqual([3, 4, 9]);
		expect(await setCohortMembership(env.PERSON, sourceId, 3, false)).toBe(targetId);
		expect((await personById(env.PERSON, targetId))?.static_cohorts).toEqual([4, 9]);
		expect(await setCohortMembership(env.PERSON, "not-a-person-id", 3, true)).toBeNull();
		// Asked as their project, they are found; as another, there is no such person.
		expect((await personById(env.PERSON, sourceId, project))?.id).toBe(targetId);
		expect(await personById(env.PERSON, sourceId, "another-project")).toBeNull();
		expect(await setCohortMembership(env.PERSON, sourceId, 5, true, "another-project")).toBeNull();
		expect(await setCohortMembership(env.PERSON, sourceId, 5, true, project)).toBe(targetId);
		expect((await personById(env.PERSON, targetId))?.static_cohorts).toEqual([4, 5, 9]);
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
			await observeTallies(env.PERSON, sourceId, [{ key: "b", since: 1, counts: { n: 2 } }]),
		).toBe(true);
		expect(await seedTally(env.PERSON, sourceId, "a", 1, { days: { [today - 1]: 1 } })).toBe(true);
		expect(await seedTally(env.PERSON, sourceId, "a", 1, { days: { [today - 1]: 1 } })).toBe(true);
		expect((await personById(env.PERSON, sourceId))?.tallies).toEqual({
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
		expect(await seedTally(env.PERSON, "not-a-person-id", "a", 1, {})).toBe(false);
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
		const { stub } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");

		const refused = await runInDurableObject(stub, async (object, state) => {
			const instance = object as unknown as PersonDO;
			await instance.deliver({
				overrides: {
					send: async () => {
						throw new Error("stream unavailable");
					},
				},
			});
			return {
				pending: instance.describe().pending_overrides.length,
				alarm: await state.storage.getAlarm(),
			};
		});
		// Kept, with a retry scheduled.
		expect(refused.pending).toBe(1);
		expect(refused.alarm).not.toBeNull();

		const sent: OverrideRecord[] = [];
		await runInDurableObject(stub, async (object, state) => {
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
		const { stub } = await objectFor("visitor");
		const sent = await withPersonsStream(stub);

		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		const alarm = await alarmOf(stub);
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
		expect(await alarmOf(stub)).toBe(alarm);

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(sent.map((r) => [r.version, JSON.parse(r.properties).plan])).toEqual([[1, "pro"]]);
		expect(typeof sent[0]?.created_at).toBe("string");
		// Nothing left, so nothing scheduled.
		expect((await stub.describe()).pending_person).toBeNull();
		expect(await alarmOf(stub)).toBeNull();
	});

	it("sets no alarm for a call that leaves nothing to deliver", async () => {
		const { stub } = await objectFor("visitor");
		const sent = await withPersonsStream(stub);
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		await runDurableObjectAlarm(stub);
		expect(sent).toHaveLength(1);

		// The same value again: not a write, so nothing is pending.
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);
		expect(await alarmOf(stub)).toBeNull();
	});

	it("sends a write that lands while it is sending on the next alarm", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(
			project,
			"visitor",
			steps(step({ ops: ops({ set: { plan: "free" } }) })),
			false,
			"[]",
		);

		const after = await runInDurableObject(stub, async (object, state) => {
			const instance = object as unknown as PersonDO;
			const sent: number[] = [];
			await instance.deliver({
				persons: {
					send: async (records) => {
						sent.push(...records.map((r) => r.version));
						// Another request's write, while this one waits on the stream.
						await instance.apply(steps(step({ ops: ops({ set: { plan: "pro" } }) })), false, "[]");
					},
				},
			});
			return { sent, alarm: await state.storage.getAlarm() };
		});
		expect(after.sent).toEqual([0]);
		expect((await stub.describe()).pending_person?.version).toBe(1);
		expect(after.alarm).not.toBeNull();
	});

	it("keeps the person's version when the stream refuses, and tries again later", async () => {
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");

		const refused = await runInDurableObject(stub, async (object, state) => {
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
		const { stub } = await objectFor("visitor");
		await stub.ensure(project, "visitor", steps(step()), false, "[]");
		const delivered = await runInDurableObject(stub, (_object, state) => {
			const storage = new SqlPersonStorage(state.storage.sql);
			storage.markPersonDelivered(3);
			storage.markPersonDelivered(1);
			storage.markHomeDelivered(2);
			storage.markHomeDelivered(0);
			return { person: storage.personDelivered(), home: storage.homeDelivered() };
		});
		expect(delivered).toEqual({ person: 3, home: 2 });
	});

	it("keeps the distinct id's home pending for the person_distinct_ids table, its latest version", async () => {
		const { id, stub } = await objectFor("visitor");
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
			runInDurableObject(stub, async (object, state) => {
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
		const { stub } = await objectFor("anon");
		await stub.attach(project, "anon", "first-person");
		const refused = await runInDurableObject(stub, async (object, state) => {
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

	it("refuses to run under anything but a person id", async () => {
		const unnamed = env.PERSON.get(env.PERSON.newUniqueId());
		// A plain await, deliberately not `expect(...).rejects`. An RPC promise
		// treats property access as a pipelined call, so anything that inspects it
		// before awaiting spawns a second call that rejects with no one listening.
		let error: unknown;
		try {
			await unnamed.read();
		} catch (caught) {
			error = caught;
		}
		expect(String(error)).toContain("must be addressed by a person id");
	});
});
