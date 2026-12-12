// The flag store, held to one set of cases twice: the project's FlagsDO, on
// Durable Object SQLite in workerd, and the in-memory store the API's own
// tests stand on. What one does, the other must.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	type CohortFilters,
	type FlagsDO,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	SEED_PEOPLE,
	SEED_ROWS,
	type Seeding,
	type StoredAction,
	type StoredCohort,
	TALLY_PROPAGATION_MS,
	TALLY_RENEW_MS,
	TALLY_SETTLE_MS,
	currentTallies,
} from "@plovent/flags";
import { DIALECTS, LOCAL_CATALOG } from "@plovent/query";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `store${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const pro: CohortFilters = {
	properties: { type: "AND", values: [{ type: "person", key: "plan", value: "pro" }] },
};

const inCohort = (id: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			targeting: { properties: [{ type: "cohort", key: "id", value: id }] },
			value: true,
		},
	],
});

async function made(store: FlagStore, fields: Parameters<FlagStore["createCohort"]>[0]) {
	const written = await store.createCohort(fields, "admin", 100);
	if (!("cohort" in written)) throw new Error(JSON.stringify(written.refused));
	return written.cohort;
}

describe.each(stores)("%s", (_name, open) => {
	it("keeps flags and cohorts, and counts every change to either", async () => {
		const store = open();
		const before = (await store.list()).revision;
		const cohort = await made(store, { name: "Pro", description: "Paying", filters: pro });
		expect(cohort).toEqual({
			id: 1,
			name: "Pro",
			description: "Paying",
			is_static: false,
			filters: pro,
			count: null,
			deleted: false,
			version: 1,
			created_at: 100,
			updated_at: 100,
			created_by: "admin",
		} satisfies StoredCohort);
		expect(await store.create("beta", { filters: inCohort(1) }, "admin", 100)).toHaveProperty(
			"flag",
		);

		const listed = await store.list();
		expect(listed.revision).toBe(before + 2);
		expect(listed.flags.map((flag) => flag.key)).toEqual(["beta"]);
		expect(listed.cohorts).toEqual([cohort]);
	});

	it("changes a cohort's name and filters, and not what it is", async () => {
		const store = open();
		await made(store, { name: "Pro", filters: pro });
		const changed = await store.updateCohort(1, { name: "Pro plan" }, 200);
		expect(changed).toMatchObject({
			cohort: { name: "Pro plan", filters: pro, version: 2, updated_at: 200 },
		});
		const either = {
			properties: {
				type: "OR",
				values: [...pro.properties.values, { type: "person", key: "vip", value: true }],
			},
		};
		expect(await store.updateCohort(1, { filters: either }, 300)).toMatchObject({
			cohort: { filters: either, version: 3 },
		});
		expect(await store.updateCohort(1, { is_static: true }, 300)).toMatchObject({
			refused: { status: 400, problems: [{ attr: "is_static" }] },
		});
		expect(await store.updateCohort(2, { name: "Nobody" }, 300)).toBeNull();
	});

	it("deletes a cohort nothing names, and refuses one a flag or cohort does", async () => {
		const store = open();
		await made(store, { name: "Pro", filters: pro });
		await made(store, {
			name: "Pro again",
			filters: { properties: { type: "AND", values: [{ type: "cohort", key: "id", value: 1 }] } },
		});
		await store.create("beta", { filters: inCohort(1) }, "admin", 100);
		expect(await store.deleteCohort(1, 200)).toEqual({
			refused: { status: 409, detail: "flag beta, cohort 2 name cohort 1; change them first" },
		});
		expect(await store.delete("beta", 200)).toEqual({ deleted: true });
		expect(await store.deleteCohort(2, 200)).toEqual({ deleted: true });
		expect(await store.deleteCohort(1, 200)).toEqual({ deleted: true });
		expect(await store.getCohort(1)).toBeNull();
		expect((await store.list()).cohorts).toEqual([]);
		// Ids are not taken again.
		expect((await made(store, { name: "Next", filters: pro })).id).toBe(3);
	});

	it("keeps actions, each name once, and leaves the flags' revision alone", async () => {
		const store = open();
		const before = (await store.list()).revision;
		const signup = [{ event: "signed up" }, { event: "$pageview", url: "/welcome" }];
		expect(
			await store.createAction(
				{ name: "Signed up", description: "Either", steps: signup },
				"admin",
				100,
			),
		).toEqual({
			action: {
				id: 1,
				name: "Signed up",
				description: "Either",
				steps: signup,
				tags: [],
				pinned_at: null,
				deleted: false,
				version: 1,
				created_at: 100,
				updated_at: 100,
				created_by: "admin",
			} satisfies StoredAction,
		});
		expect(await store.createAction({ name: "Signed up" }, "admin", 100)).toEqual({
			refused: { status: 409, detail: "action 1 has the name Signed up already" },
		});
		expect(await store.createAction({ name: "Paid" }, "admin", 100)).toMatchObject({
			action: { id: 2, description: "", steps: [] },
		});
		expect(await store.updateAction(2, { name: "Signed up" }, 200)).toMatchObject({
			refused: { status: 409 },
		});
		expect(await store.updateAction(1, { name: "Signed up", steps: [] }, 200)).toMatchObject({
			action: { name: "Signed up", description: "Either", steps: [], version: 2, updated_at: 200 },
		});
		expect(await store.updateAction(3, { name: "Nobody" }, 200)).toBeNull();

		expect(await store.deleteAction(1, 300)).toEqual({ deleted: true });
		expect(await store.deleteAction(1, 300)).toBeNull();
		expect(await store.getAction(1)).toBeNull();
		expect((await store.listActions()).map((action) => action.id)).toEqual([2]);
		// A deleted action's name is free again, and its id is not taken again.
		expect(await store.createAction({ name: "Signed up" }, "admin", 400)).toMatchObject({
			action: { id: 3 },
		});
		expect((await store.list()).revision).toBe(before);
	});

	it("keeps an action's tags, and its pin from when it was first pinned", async () => {
		const store = open();
		const made = await store.createAction(
			{ name: "A", tags: ["b", "a"], pinned: true },
			"admin",
			100,
		);
		expect(made).toMatchObject({ action: { tags: ["b", "a"], pinned_at: 100 } });
		expect(await store.updateAction(1, { pinned: true, tags: [] }, 200)).toMatchObject({
			action: { tags: [], pinned_at: 100 },
		});
		expect(await store.updateAction(1, { description: "x" }, 300)).toMatchObject({
			action: { pinned_at: 100 },
		});
		expect(await store.updateAction(1, { pinned: false }, 400)).toMatchObject({
			action: { pinned_at: null },
		});
		expect(await store.updateAction(1, { pinned: true }, 500)).toMatchObject({
			action: { pinned_at: 500 },
		});
	});

	it("gives group types their indexes in the order seen, five at most, and lists them", async () => {
		const store = open();
		const before = (await store.list()).revision;
		expect(await store.seeGroupTypes(["company", "team", "company"], 100)).toEqual({
			"0": "company",
			"1": "team",
		});
		expect(await store.seeGroupTypes(["team", "a", "b", "c", "d"], 200)).toEqual({
			"0": "company",
			"1": "team",
			"2": "a",
			"3": "b",
			"4": "c",
		});
		const listed = await store.list();
		expect(listed.groupTypes).toEqual({
			"0": "company",
			"1": "team",
			"2": "a",
			"3": "b",
			"4": "c",
		});
		expect(listed.revision).toBe(before + 2);
		expect(await store.listGroupTypes()).toEqual(listed.groupTypes);
		await store.seeGroupTypes(["company", "e"], 300);
		expect((await store.list()).revision).toBe(before + 2);
	});

	it("sets group types by hand, keeping every type seen, and no index a flag names from its type", async () => {
		const store = open();
		await store.seeGroupTypes(["team", "company"], 100);
		const before = (await store.list()).revision;
		// PostHog's indexes: company first, with a gap where a type was deleted there.
		expect(await store.setGroupTypes({ "0": "company", "2": "team" }, 200)).toEqual({
			groupTypes: { "0": "company", "2": "team" },
		});
		expect((await store.list()).revision).toBe(before + 1);
		// A type seen next takes the lowest index free.
		expect(await store.seeGroupTypes(["project"], 300)).toEqual({
			"0": "company",
			"1": "project",
			"2": "team",
		});
		expect(await store.setGroupTypes({ "0": "company", "1": "project", "2": "team" }, 400)).toEqual(
			{
				groupTypes: { "0": "company", "1": "project", "2": "team" },
			},
		);
		expect((await store.list()).revision).toBe(before + 2);

		expect(await store.setGroupTypes({ "0": "company", "2": "team" }, 500)).toMatchObject({
			refused: { status: 400, problems: [{ code: "required", attr: "group_types" }] },
		});
		expect(
			await store.setGroupTypes(
				{ "0": "company", "1": "company", "2": "team", "3": "project" },
				500,
			),
		).toMatchObject({
			refused: { status: 400, problems: [{ code: "not_unique", attr: "group_types[1]" }] },
		});

		const flag = (key: string, index: number) =>
			store.create(
				key,
				{
					filters: {
						version: 2,
						return_type: "boolean",
						default_value: false,
						rules: [],
						aggregation_group_type_index: index,
					},
				},
				"admin",
				600,
			);
		await flag("for-projects", 1);
		await flag("for-the-fourth", 3);
		// An index a flag names but no type holds yet may be given one; a held one may not change hands.
		expect(
			await store.setGroupTypes({ "0": "company", "1": "project", "2": "team", "3": "unit" }, 700),
		).toEqual({
			groupTypes: { "0": "company", "1": "project", "2": "team", "3": "unit" },
		});
		expect(
			await store.setGroupTypes({ "0": "company", "1": "team", "2": "project", "3": "unit" }, 800),
		).toEqual({
			refused: {
				status: 409,
				detail: "for-projects names a group type index that would change; change it first",
			},
		});
		expect(
			await store.setGroupTypes({ "0": "team", "1": "project", "2": "company", "3": "unit" }, 800),
		).toEqual({
			groupTypes: { "0": "team", "1": "project", "2": "company", "3": "unit" },
		});
		// A group property's index is named as a group flag's is.
		await store.create(
			"in-a-big-company",
			{
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: {
								properties: [{ type: "group", key: "size", value: "big", group_type_index: 2 }],
							},
							value: true,
						},
					],
				},
			},
			"admin",
			900,
		);
		expect(
			await store.setGroupTypes({ "0": "company", "1": "project", "2": "team", "3": "unit" }, 1000),
		).toEqual({
			refused: {
				status: 409,
				detail: "in-a-big-company names a group type index that would change; change it first",
			},
		});
	});

	it("records a static cohort's people, counts them, and lists them in order", async () => {
		const store = open();
		const list = await made(store, { name: "Beta testers", is_static: true });
		expect(list).toMatchObject({ is_static: true, filters: null, count: 0 });
		expect(await store.recordMembers(list.id, ["p-3", "p-1", "p-2", "p-1"], true, 200)).toEqual({
			count: 3,
		});
		expect(await store.recordMembers(list.id, ["p-2", "p-9"], false, 300)).toEqual({ count: 2 });
		expect(await store.members(list.id, null, 10)).toEqual(["p-1", "p-3"]);
		expect(await store.members(list.id, "p-1", 10)).toEqual(["p-3"]);
		expect(await store.members(list.id, null, 1)).toEqual(["p-1"]);
		expect(await store.getCohort(list.id)).toMatchObject({ count: 2, updated_at: 300 });

		const dynamic = await made(store, { name: "Pro", filters: pro });
		expect(await store.recordMembers(dynamic.id, ["p-1"], true, 200)).toBeNull();
		expect(await store.members(dynamic.id, null, 10)).toBeNull();

		expect(await store.deleteCohort(list.id, 400)).toEqual({ deleted: true });
		expect(await store.members(list.id, null, 10)).toBeNull();
	});

	it("takes erased people out of every static cohort's list, counted again, their ids in no record", async () => {
		const store = open();
		const beta = await made(store, { name: "Beta testers", is_static: true });
		const vips = await made(store, { name: "VIPs", is_static: true });
		await store.recordMembers(beta.id, ["p-1", "p-2", "p-3"], true, 200);
		await store.recordMembers(vips.id, ["p-2", "p-4"], true, 200);
		// Written as a person whose changes are recorded, as the API writes them.
		await store.recordMembers(vips.id, ["p-5"], true, 250, {
			note: {
				principal: { id: "user:1", label: "Ana" },
				template: "full_access",
				limited: false,
				via: "api",
			},
		});
		const recorded = async () =>
			((await store.activity({ op: "list", query: { limit: 100 } })) as { entries: unknown[] })
				.entries.length;
		const before = await recorded();
		expect(before).toBeGreaterThan(0);

		// Erased under two ids, one in both lists, and one in neither.
		expect(await store.forgetMembers?.(["p-2", "p-3", "p-9"])).toBe(3);
		expect(await store.members(beta.id, null, 10)).toEqual(["p-1"]);
		expect(await store.members(vips.id, null, 10)).toEqual(["p-4", "p-5"]);
		expect(await store.getCohort(beta.id)).toMatchObject({ count: 1, updated_at: 200 });
		expect(await store.getCohort(vips.id)).toMatchObject({ count: 2 });
		// Nothing written of it: an entry would keep the ids being forgotten.
		expect(await recorded()).toBe(before);
		expect(await store.forgetMembers?.(["p-2"])).toBe(0);
	});

	it("lets a cohort name an action, counts it for flags, and keeps it while named", async () => {
		const store = open();
		const steps = [{ event: "$pageview", url: "/pricing" }, { event: "signup" }];
		await store.createAction({ name: "Interested", steps }, "admin", 100);
		const named = (key: number | string): CohortFilters => ({
			properties: {
				type: "AND",
				values: [
					{
						type: "behavioral",
						key,
						event_type: "actions",
						value: "performed_event",
						time_value: 7,
						time_interval: "day",
					},
				],
			},
		});
		expect(await store.createCohort({ name: "None", filters: named(9) }, "admin", 100)).toEqual({
			refused: {
				status: 400,
				problems: [
					{
						code: "invalid",
						attr: "filters.properties.values[0].key",
						detail: "There is no action with this id.",
					},
				],
			},
		});
		const cohort = await made(store, { name: "Interested", filters: named("1") });
		expect(
			await store.create("pricing", { filters: inCohort(cohort.id) }, "admin", 1000),
		).toHaveProperty("flag");
		const listed = await store.list();
		expect(listed.actions.map((action) => action.id)).toEqual([1]);
		const [tally] = listed.tallies;
		expect(tally?.spec).toMatchObject({
			kind: "trail",
			event: null,
			filters: { type: "action", action: { id: 1, steps } },
		});

		// Named, it stays; changed, the tally counts it anew.
		expect(await store.deleteAction(1, 2000)).toEqual({
			refused: { status: 409, detail: "cohort 1 names action 1; change it first" },
		});
		const before = (await store.list()).revision;
		await store.updateAction(1, { steps: [{ event: "signup" }] }, 2000);
		const after = await store.list();
		expect(after.revision).toBeGreaterThan(before);
		expect(after.tallies.map((t) => t.key)).not.toContain(tally?.key);
		expect(after.tallies[0]?.spec).toMatchObject({
			filters: { action: { steps: [{ event: "signup" }] } },
		});
		// Changed to read a person, a flag could no longer count it.
		const person = [
			{ event: "signup", properties: [{ type: "person", key: "plan", operator: "is_set" }] },
		];
		expect(await store.updateAction(1, { steps: person }, 3000)).toMatchObject({
			refused: {
				status: 409,
				detail: expect.stringContaining("pricing names a cohort naming this action"),
			},
		});
		expect(await store.delete("pricing", 4000)).toEqual({ deleted: true });
		expect(await store.deleteCohort(cohort.id, 4000)).toEqual({ deleted: true });
		expect(await store.deleteAction(1, 4000)).toEqual({ deleted: true });
	});

	it("keeps the tallies its flags' behavioural cohorts read, in step with every write", async () => {
		const store = open();
		const active = (days: number): CohortFilters => ({
			properties: {
				type: "AND",
				values: [
					{
						type: "behavioral",
						key: "$pageview",
						value: "performed_event_multiple",
						time_value: days,
						time_interval: "day",
						operator: "gte",
						operator_value: 3,
					},
				],
			},
		});
		const cohort = await made(store, { name: "Active", filters: active(7) });
		expect((await store.list()).tallies).toEqual([]);
		expect(
			await store.create("active", { filters: inCohort(cohort.id) }, "admin", 1000),
		).toHaveProperty("flag");
		const [tally] = (await store.list()).tallies;
		expect(tally).toMatchObject({
			spec: { kind: "trail", event: "$pageview", filters: null, first: false, days: "UTC" },
			since: 1000 + TALLY_PROPAGATION_MS,
			ready: false,
		});
		// A longer window counts the same days: the tally stays as it is.
		await store.updateCohort(cohort.id, { filters: active(30) }, 2000);
		expect((await store.list()).tallies).toEqual([tally]);
		// Narrowed by a property, it counts other events: a new tally, the old one gone.
		const narrowed = active(30);
		(narrowed.properties.values[0] as Record<string, unknown>).event_filters = [
			{ type: "event", key: "$browser", operator: "exact", value: "Chrome" },
		];
		await store.updateCohort(cohort.id, { filters: narrowed }, 3000);
		const [again] = (await store.list()).tallies;
		expect(again?.key).not.toBe(tally?.key);
		expect(again).toMatchObject({ since: 3000 + TALLY_PROPAGATION_MS, ready: false });
		expect(await store.delete("active", 4000)).toEqual({ deleted: true });
		expect((await store.list()).tallies).toEqual([]);
	});
});

/**
 * When a test sets an alarm it then runs by hand: later, never now. One due now may fire on its
 * own first, and `runDurableObjectAlarm` then finds none to run and returns while that one is
 * still at work, so what the test reads next is from before it (seen once in CI, 2026-12-12).
 */
const LATER_MS = 60_000;

describe("tallies, seeded by the flags object's alarm", () => {
	const DAY = 86_400_000;
	const behavioural: CohortFilters = {
		properties: {
			type: "AND",
			values: [
				{
					type: "behavioral",
					key: "$pageview",
					value: "performed_event",
					time_value: 7,
					time_interval: "day",
				},
			],
		},
	};

	/**
	 * A project whose flag names a behavioural cohort, its alarm set for when
	 * the events will have landed; then moved back, so its seed is due.
	 */
	async function project() {
		const name = `seed${++projects}x${Math.random()}`;
		const stub = env.FLAGS.getByName(`flags:${name}`);
		const store = objectFlagStore(env.FLAGS, name);
		const written = Date.now();
		const cohort = await store.createCohort(
			{ name: "Active", filters: behavioural },
			"admin",
			written,
		);
		if (!("cohort" in cohort)) throw new Error("no cohort");
		await store.create("active", { filters: inCohort(cohort.cohort.id) }, "admin", written);
		const alarm = await runInDurableObject(stub, (_o, state) => state.storage.getAlarm());
		expect(alarm).toBe(written + TALLY_PROPAGATION_MS + TALLY_SETTLE_MS);
		const since = written - TALLY_SETTLE_MS - 1000;
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec("UPDATE tally_incarnations SET since = ?", since);
		});
		return { stub, store, since };
	}

	/** Seeding with an events table of `people` people, each a row, and their objects as a list of folds. */
	function seeding(people: number, fails = () => false) {
		const folds: { person: string; key: string; since: number; counts: unknown }[] = [];
		const ids = Array.from({ length: people }, (_, i) => `p-${String(i).padStart(5, "0")}`);
		const queries: string[] = [];
		const value: Seeding = {
			engine: {
				run: async ({ sql }) => {
					queries.push(sql);
					if (fails()) throw new Error("R2 SQL is down");
					const after = /\) > '([^']+)'/.exec(sql)?.[1] ?? "";
					const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1]);
					const rows = ids
						.filter((id) => id > after)
						.slice(0, limit)
						.map((person, i) => ({
							person,
							day: null,
							n: 1,
							first: "2026-09-01 00:00:00",
							last: new Date(Date.now() - (i % 5) * DAY).toISOString(),
						}));
					return { rows };
				},
			},
			tables: { project: "test", catalog: LOCAL_CATALOG, dialect: DIALECTS.r2sql, lag: 0 },
			fold: async (person, key, since, counts) => {
				folds.push({ person, key, since, counts });
			},
		};
		return { value, folds, queries };
	}

	const withSeeding = (stub: DurableObjectStub<FlagsDO>, value: Seeding) =>
		runInDurableObject(stub, (object) => {
			Object.assign(object as object, { seeding: () => value });
		});

	it("waits for the events to land, then folds every person's seed, a page at a time, and is ready", async () => {
		const { stub, store, since } = await project();
		const { value, folds, queries } = seeding(SEED_ROWS + 100);
		await withSeeding(stub, value);
		const before = (await store.list()).revision;

		// Three pages an alarm: the first full, so its last person waits for the next.
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(queries).toHaveLength(3);
		expect(folds).toHaveLength(3 * SEED_PEOPLE);
		expect((await store.list()).tallies[0]?.ready).toBe(false);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(new Set(folds.map((fold) => fold.person)).size).toBe(SEED_ROWS + 100);
		expect(folds).toHaveLength(SEED_ROWS + 100);
		const [tally] = (await store.list()).tallies;
		expect(tally?.ready).toBe(true);
		expect(folds[0]).toMatchObject({
			key: tally?.key,
			since,
			counts: { last: expect.any(Number) },
		});
		expect((await store.list()).revision).toBeGreaterThan(before);
		// Nothing left to seed: the alarm is for making it again, a day on.
		expect(await runInDurableObject(stub, (_o, state) => state.storage.getAlarm())).toBe(
			since + TALLY_RENEW_MS,
		);
	});

	it("makes a tally again a day on, seeds the new one while the old answers, then drops the old", async () => {
		const { stub, store, since } = await project();
		const { value, folds } = seeding(3);
		await withSeeding(stub, value);
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies).toMatchObject([{ since, ready: true }]);
		// Not before a day is out.
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies).toHaveLength(1);

		// A day on: a new incarnation, counting live from a minute after, not ready.
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec("UPDATE tally_incarnations SET since = ?", since - TALLY_RENEW_MS);
		});
		const at = Date.now();
		await runDurableObjectAlarm(stub);
		const both = (await store.list()).tallies;
		expect(both).toHaveLength(2);
		const [next, old] = both;
		expect(old).toMatchObject({ since: since - TALLY_RENEW_MS, ready: true });
		expect(next?.ready).toBe(false);
		expect(next?.since).toBeGreaterThanOrEqual(at + TALLY_PROPAGATION_MS);
		expect(next?.key).toBe(old?.key);
		expect(currentTallies(both).get(old?.key as string)?.since).toBe(old?.since);
		// Its alarm is for when its events have landed.
		expect(await runInDurableObject(stub, (_o, state) => state.storage.getAlarm())).toBe(
			(next?.since as number) + TALLY_SETTLE_MS,
		);

		// Seeded, it answers, and the old one goes.
		const due = Date.now() - TALLY_SETTLE_MS - 1000;
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec("UPDATE tally_incarnations SET since = ? WHERE ready = 0", due);
		});
		folds.length = 0;
		await runDurableObjectAlarm(stub);
		expect(folds.map((fold) => fold.since)).toEqual([due, due, due]);
		expect((await store.list()).tallies).toMatchObject([{ since: due, ready: true }]);
	});

	it("makes a tally again only once its newest is ready: never while one is being seeded", async () => {
		const { stub, store, since } = await project();
		let failing = false;
		const { value } = seeding(3, () => failing);
		await withSeeding(stub, value);
		await runDurableObjectAlarm(stub);
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec("UPDATE tally_incarnations SET since = ?", since - TALLY_RENEW_MS);
		});
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies).toHaveLength(2);
		// Its seed failing, a day on and more: no third.
		failing = true;
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec(
				"UPDATE tally_incarnations SET since = since - ?, retry_at = NULL",
				2 * TALLY_RENEW_MS,
			);
			return state.storage.setAlarm(Date.now() + LATER_MS);
		});
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies.map((tally) => tally.ready)).toEqual([false, true]);
	});

	it("never makes a tally again where told not to", async () => {
		const { stub, store, since } = await project();
		const { value } = seeding(3);
		await runInDurableObject(stub, (object) => {
			Object.assign(object as object, { seeding: () => value, renewEvery: () => null });
		});
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies[0]?.ready).toBe(true);
		expect(await runInDurableObject(stub, (_o, state) => state.storage.getAlarm())).toBeNull();
		// Not on a later alarm either, however long after.
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec(
				"UPDATE tally_incarnations SET since = ?",
				since - 10 * TALLY_RENEW_MS,
			);
			return state.storage.setAlarm(Date.now() + LATER_MS);
		});
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies).toHaveLength(1);
	});

	it("tries a page that failed again later, from where it began", async () => {
		const { stub, store } = await project();
		let failing = true;
		const { value, folds } = seeding(3, () => failing);
		await withSeeding(stub, value);
		const at = Date.now();
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies[0]?.ready).toBe(false);
		const retry = await runInDurableObject(stub, (_o, state) => state.storage.getAlarm());
		expect(retry).toBeGreaterThanOrEqual(at + 60_000);
		expect(retry).toBeLessThan(at + 5 * 60_000);
		failing = false;
		// Not before its time.
		await runDurableObjectAlarm(stub);
		expect(folds).toEqual([]);
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec("UPDATE tally_incarnations SET retry_at = 0");
		});
		await runDurableObjectAlarm(stub);
		expect(folds.map((fold) => fold.person)).toEqual(["p-00000", "p-00001", "p-00002"]);
		expect((await store.list()).tallies[0]?.ready).toBe(true);
	});

	it("reads nothing before the events of its incarnation have landed", async () => {
		const name = `early${++projects}x${Math.random()}`;
		const stub = env.FLAGS.getByName(`flags:${name}`);
		const store = objectFlagStore(env.FLAGS, name);
		const cohort = await store.createCohort(
			{ name: "Active", filters: behavioural },
			"admin",
			Date.now(),
		);
		if (!("cohort" in cohort)) throw new Error("no cohort");
		await store.create("active", { filters: inCohort(cohort.cohort.id) }, "admin", Date.now());
		const { value, folds, queries } = seeding(3);
		await withSeeding(stub, value);
		await runDurableObjectAlarm(stub);
		expect(queries).toEqual([]);
		expect(folds).toEqual([]);
		expect((await store.list()).tallies[0]?.ready).toBe(false);
	});

	it("answers in the old zone after a zone change, until the new zone's tallies are seeded", async () => {
		const name = `zone${++projects}x${Math.random()}`;
		const stub = env.FLAGS.getByName(`flags:${name}`);
		const store = objectFlagStore(env.FLAGS, name);
		const twice: CohortFilters = {
			properties: {
				type: "AND",
				values: [
					{
						type: "behavioral",
						key: "$pageview",
						value: "performed_event_multiple",
						time_value: 7,
						time_interval: "day",
						operator: "gte",
						operator_value: 2,
					},
				],
			},
		};
		// Written now, its events landed as if long ago: an alarm due in the past would fire on its own, before the seeding is in place.
		const written = Date.now();
		const cohort = await store.createCohort({ name: "Regulars", filters: twice }, "admin", written);
		if (!("cohort" in cohort)) throw new Error("no cohort");
		await store.create("regulars", { filters: inCohort(cohort.cohort.id) }, "admin", written);
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec(
				"UPDATE tally_incarnations SET since = ?",
				written - TALLY_SETTLE_MS - 1000,
			);
		});
		const { value } = seeding(3);
		await withSeeding(stub, value);
		await runDurableObjectAlarm(stub);
		const utc = (await store.list()).tallies;
		expect(utc).toMatchObject([{ spec: { days: "UTC" }, ready: true }]);
		expect((await store.list()).tallyZone).toBe("UTC");

		// The project moves to Tokyo: its day counts are begun, and flags answer in UTC meanwhile.
		await runInDurableObject(stub, (object) => {
			Object.assign(object as object, { zone: () => "Asia/Tokyo" });
		});
		const during = await store.list();
		expect(during.tallyZone).toBe("UTC");
		expect(during.tallies.map((t) => [t.spec.kind === "trail" && t.spec.days, t.ready])).toEqual(
			expect.arrayContaining([
				["UTC", true],
				["Asia/Tokyo", false],
			]),
		);
		expect(during.tallies).toHaveLength(2);

		// Tokyo's seeded: flags answer in Tokyo, and UTC's day counts go.
		await runInDurableObject(stub, (_o, state) => {
			state.storage.sql.exec(
				"UPDATE tally_incarnations SET since = ? WHERE ready = 0",
				Date.now() - TALLY_SETTLE_MS - 1000,
			);
			return state.storage.setAlarm(Date.now() + LATER_MS);
		});
		await runDurableObjectAlarm(stub);
		// Switched by the alarm that made the last ready, not left for the next listing.
		expect(
			await runInDurableObject(
				stub,
				(_o, state) =>
					state.storage.sql.exec<{ zone: string }>("SELECT zone FROM tally_zone").one().zone,
			),
		).toBe("Asia/Tokyo");
		const after = await store.list();
		expect(after.tallyZone).toBe("Asia/Tokyo");
		expect(after.tallies).toMatchObject([{ spec: { days: "Asia/Tokyo" }, ready: true }]);
	});

	it("never marks a tally ready without an events table to seed it from", async () => {
		const { stub, store } = await project();
		await runDurableObjectAlarm(stub);
		expect((await store.list()).tallies[0]?.ready).toBe(false);
	});
});
