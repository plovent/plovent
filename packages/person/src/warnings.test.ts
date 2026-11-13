/**
 * What a person's object drops for size, said as PostHog's ingestion warnings
 * (API.md §4.7): each place it drops a write or a count, the warning it
 * reports — `person_properties_size_violation` with PostHog's fields
 * (`batch-writing-person-store.ts` and `person-create-service.ts` at
 * 019dfc5109), or Plovent's `person_tally_size_violation` — and the object
 * sending them to the deployment's store once an hour a project and type,
 * PostHog's limiter's pace, never in the way of the call that dropped it.
 */

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { personIdFor } from "@plovent/ingest";
import {
	type PersonOps,
	PERSON_PROPERTIES_TOO_LARGE,
	PERSON_TALLY_TOO_LARGE,
	type PersonStep,
} from "@plovent/schema";
import { beforeEach, describe, expect, it } from "vitest";
import type { WarnedPersonDO } from "../test/worker.ts";
import type { Dropped } from "./core.ts";
import type { PersonDO } from "./do.ts";
import { personCell, poolName } from "./pool.ts";
import { MemoryPersonObjects } from "./memory.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `warn${runs}x${Math.floor(Math.random() * 1e9)}`;
});

function step(set: Record<string, unknown>, timestamp = 1_700_000_000_000): PersonStep {
	const ops: PersonOps = { set, set_once: {}, unset: [], denied: false, force: false };
	return { timestamp, ops, merge: null };
}

/** Properties past what a person holds (`PERSON_PROPERTIES_MAX_BYTES`), by themselves. */
const TOO_BIG = { blob: "x".repeat(600_000) };
const setting = (set: Record<string, unknown>) => JSON.stringify([step(set)]);

/** Events an hour ahead, each waiting in its tally: this many pass a row. */
const BIG = 80_000;
const at = Date.now() + 3_600_000;
const counts = (n: number) => ({ ahead: Array.from({ length: n }, () => ({ at, day: 20_000 })) });
const delta = (key: string, n: number) => JSON.stringify([{ key, since: 1, counts: counts(n) }]);

/** The memory objects, each drop heard. */
function objects() {
	const dropped: Dropped[] = [];
	const memory = new MemoryPersonObjects({ dropped: (d) => dropped.push(d) });
	return { memory, dropped };
}

const properties = (personId: string, distinctId?: string): Dropped => ({
	type: "person_properties_size_violation",
	project,
	fields: {
		personId,
		...(distinctId === undefined ? {} : { distinctId }),
		teamId: project,
		message: PERSON_PROPERTIES_TOO_LARGE,
	},
});

const tally = (personId: string, key: string): Dropped => ({
	type: "person_tally_size_violation",
	project,
	fields: { personId, key, teamId: project, message: PERSON_TALLY_TOO_LARGE },
});

describe("a person's write dropped for size", () => {
	it("says so for a new person made without their first event's properties", async () => {
		const { memory, dropped } = objects();
		const id = await personIdFor(project, "visitor");
		const made = await memory
			.get(project, id)
			.ensure(project, "visitor", setting(TOO_BIG), false, "[]");
		expect(made).toMatchObject({ kind: "person", created: true });
		expect(dropped).toEqual([properties(id, "visitor")]);
	});

	it("says so for an update past the cap, by the distinct id that sent it, or by none", async () => {
		const { memory, dropped } = objects();
		const id = await personIdFor(project, "visitor");
		const object = memory.get(project, id);
		await object.ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		expect(dropped).toEqual([]);
		await object.ensure(project, "visitor", setting(TOO_BIG), false, "[]");
		// `apply` reaches the person by id, after a merge: no distinct id to name.
		await object.apply(setting(TOO_BIG), false, "[]");
		expect(dropped).toEqual([properties(id, "visitor"), properties(id)]);
		// A write that fits says nothing.
		await object.apply(setting({ plan: "free" }), false, "[]");
		expect(dropped).toHaveLength(2);
		// Said once a call, however many of its events were refused, and the rest of them taken.
		const several = JSON.stringify([step(TOO_BIG), step({ plan: "max" }), step(TOO_BIG)]);
		const applied = await object.apply(several, false, "[]");
		expect(dropped).toHaveLength(3);
		expect(applied.kind === "person" && JSON.parse(applied.person.properties_json)).toEqual({
			plan: "max",
		});
	});

	it("says so for a merge's new person, and for a survivor its merge would take past the cap", async () => {
		const { memory, dropped } = objects();
		const target = await personIdFor(project, "user");
		const created = await memory
			.get(project, target)
			.createForMerge(project, "user", "anon", JSON.stringify(step(TOO_BIG)));
		expect(created.kind).toBe("created");
		expect(dropped).toEqual([properties(target, "user")]);

		dropped.length = 0;
		const survivor = await personIdFor(project, "survivor");
		await memory
			.get(project, survivor)
			.ensure(project, "survivor", setting({ a: "x".repeat(300_000) }), false, "[]");
		const source = {
			person_id: await personIdFor(project, "merged"),
			properties_json: JSON.stringify({ b: "y".repeat(300_000) }),
			is_identified: false,
			created_at: 1,
			last_seen_at: null,
			version: 0,
			distinct_ids: ["merged"],
			tallies: { k: [{ since: 1, ...counts(BIG) }] },
		};
		const absorbed = await memory
			.get(project, survivor)
			.absorb(JSON.stringify(source), JSON.stringify(step({})));
		expect(absorbed.kind).toBe("person");
		// The merged properties, and the tally the merge would have joined.
		expect(dropped).toEqual([properties(survivor), tally(survivor, "k")]);
	});
});

describe("a person's tally dropped for size", () => {
	it("says so for a count, and for a seed, by the tally's key", async () => {
		const { memory, dropped } = objects();
		const id = await personIdFor(project, "visitor");
		await memory.get(project, id).ensure(project, "visitor", setting({ plan: "pro" }), false, "[]");
		expect(memory.observeTallies(id, delta("small", 1))).toEqual({ kind: "person" });
		expect(dropped).toEqual([]);
		memory.observeTallies(id, delta("live", BIG));
		memory.seedTally(id, "seeded", 1, JSON.stringify(counts(BIG)), "someone");
		expect(dropped).toEqual([tally(id, "live"), tally(id, "seeded")]);
		// What fits is kept beside them.
		expect(Object.keys(memory.describe(id).person?.tallies ?? {})).toEqual(["small"]);
	});
});

describe("the object's warnings", () => {
	const received = (pool: DurableObjectStub<WarnedPersonDO>) =>
		runInDurableObject(pool, (object) => (object as WarnedPersonDO).received);
	/** A cell in a pool whose warnings stay on it. */
	const warned = (id: string) => ({
		stub: personCell(env.WARNED_PERSON as unknown as DurableObjectNamespace<PersonDO>, project, id),
		pool: env.WARNED_PERSON.getByName(poolName(project, id)),
	});

	it("go to the deployment's store as PostHog's warnings, once an hour a project and type", async () => {
		const id = await personIdFor(project, "visitor");
		const { stub, pool } = warned(id);
		await stub.ensure(project, "visitor", setting(TOO_BIG), false, "[]");
		const [first] = await received(pool);
		expect(first?.project).toBe(project);
		expect(first?.warnings).toHaveLength(1);
		const warning = first?.warnings[0];
		expect(warning).toMatchObject({ type: "person_properties_size_violation", source: "person" });
		expect(JSON.parse(warning?.details ?? "{}")).toEqual({
			personId: id,
			distinctId: "visitor",
			teamId: project,
			message: PERSON_PROPERTIES_TOO_LARGE,
			category: "size",
			severity: "error",
			pipelineStep: "person-store",
		});
		expect(Math.abs((warning?.timestamp ?? 0) - Date.now())).toBeLessThan(60_000);

		// The same again within the hour is not sent; another type is.
		await stub.ensure(project, "visitor", setting(TOO_BIG), false, "[]");
		expect(await received(pool)).toHaveLength(1);
		await stub.observeTallies(delta("live", BIG));
		const sent = await received(pool);
		expect(sent.map((s) => s.warnings[0]?.type)).toEqual([
			"person_properties_size_violation",
			"person_tally_size_violation",
		]);
	});

	it("never fail the call that dropped the write, when their store is down", async () => {
		project = `failing${project}`;
		const id = await personIdFor(project, "visitor");
		const { stub, pool } = warned(id);
		const made = await stub.ensure(project, "visitor", setting(TOO_BIG), false, "[]");
		expect(made).toMatchObject({ kind: "person", created: true });
		expect(await received(pool)).toEqual([]);
	});

	it("go nowhere from an object no deployment gave a store", async () => {
		const id = await personIdFor(project, "visitor");
		const made = await personCell(env.PERSON, project, id).ensure(
			project,
			"visitor",
			setting(TOO_BIG),
			false,
			"[]",
		);
		expect(made).toMatchObject({ kind: "person", created: true });
	});
});
