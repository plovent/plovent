/**
 * Behavioural cohorts in flags against the same in questions: over the
 * question model's made-up events, through DuckDB, each kind of condition
 * answered from tallies — seeded from the events table, or seeded in part
 * and counted live for the rest — must pick out exactly the people a
 * question's SQL does, in a zone with a clock change inside the windows.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CohortTables,
	DIALECTS,
	filterSql,
	LOCAL_CATALOG,
	membersSql,
	RAW_LAG_MS,
	readSeedPage,
	type TallySpec,
	tallySeedSql,
	Zone,
} from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import {
	type Fixture,
	type FixtureEvent,
	makeFixture,
	personsNow,
	writeFixture,
} from "@plovent/query/fixture";
import {
	type Event,
	foldLive,
	foldSeed,
	TALLY_HORIZON_DAYS,
	type TallyState,
	tidyTallies,
} from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	answerBehaviour,
	behaviourOf,
	currentTallies,
	dayOf,
	leafPlan,
	planTallies,
	type StoredTally,
	TALLY_PROPAGATION_MS,
	TALLY_SETTLE_MS,
	tallyDeltas,
	tallyKey,
	tallyProblems,
} from "./behaviour.ts";
import { definitionsOf } from "./definitions.ts";
import { answerFlags, type FlagsPort, readFlagsRequest } from "./serve.ts";
import type { Seeding } from "./seed.ts";
import { MemoryFlagStore, renewEveryOf, TALLY_RENEW_MS } from "./store.ts";
import { evaluateFlags } from "./evaluate.ts";
import type { ActionStepFields } from "./actions.ts";
import type { BehaviouralCondition, CohortDefinition, Config, FlagDefinition } from "./types.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DAY = 86_400_000;

const isEqual = (a: Set<string>, b: Set<string>) =>
	a.size === b.size && [...a].every((x) => b.has(x));
const ZONE = Zone.of("America/New_York");
/** With production's lag: the ingest-time bounds it widens must not stand in for the exact ones. */
const tables: CohortTables = {
	project: "test",
	catalog: LOCAL_CATALOG,
	dialect: DIALECTS.duckdb,
	lag: RAW_LAG_MS,
};

const condition = (fields: Partial<BehaviouralCondition>): BehaviouralCondition => ({
	type: "behavioral",
	key: "purchase",
	value: "performed_event",
	...fields,
});

/** A condition on an action, its steps filled in as a cohort is read. */
const action = (
	id: number,
	steps: ActionStepFields[],
	fields: Partial<BehaviouralCondition>,
): BehaviouralCondition =>
	condition({ key: id, event_type: "actions", action: { id, steps }, ...fields });

/** Each kind, with a window a flag can keep. */
const CASES: [string, BehaviouralCondition][] = [
	["performed in the last week", condition({ time_value: 7, time_interval: "day" })],
	[
		"performed, narrowed by a property",
		condition({
			key: "$pageview",
			time_value: 14,
			time_interval: "day",
			event_filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
		}),
	],
	["performed in the last 48 hours", condition({ time_value: 48, time_interval: "hour" })],
	[
		"performed, from a relative explicit date",
		condition({ key: "click", explicit_datetime: "-10d" }),
	],
	[
		"performed between two dates",
		condition({ explicit_datetime: "2026-10-25", explicit_datetime_to: "2026-10-30" }),
	],
	["performed since a date", condition({ key: "signup", explicit_datetime: "2026-10-28" })],
	[
		"performed at least three times",
		condition({
			key: "$pageview",
			value: "performed_event_multiple",
			time_value: 10,
			time_interval: "day",
			operator: "gte",
			operator_value: 3,
		}),
	],
	[
		"performed exactly twice, narrowed by a number",
		condition({
			key: "click",
			value: "performed_event_multiple",
			time_value: 2,
			time_interval: "week",
			operator: "exact",
			operator_value: 2,
			event_filters: [{ type: "event", key: "price", operator: "gt", value: 20 }],
		}),
	],
	[
		"performed at most three times between dates",
		condition({
			key: "$pageleave",
			value: "performed_event_multiple",
			explicit_datetime: "2026-10-22",
			explicit_datetime_to: "2026-11-02",
			operator: "lte",
			operator_value: 3,
		}),
	],
	[
		"performed at least once since yesterday, today's events counted",
		condition({
			key: "$pageview",
			value: "performed_event_multiple",
			time_value: 1,
			time_interval: "day",
			operator: "gte",
			operator_value: 1,
		}),
	],
	[
		"performed for the first time",
		condition({
			key: "signup",
			value: "performed_event_first_time",
			time_value: 10,
			time_interval: "day",
		}),
	],
	[
		"performed for the first time between dates",
		condition({
			value: "performed_event_first_time",
			explicit_datetime: "2026-10-24",
			explicit_datetime_to: "2026-11-01",
		}),
	],
	[
		"stopped",
		condition({
			key: "$pageview",
			value: "stopped_performing_event",
			time_value: 20,
			time_interval: "day",
			seq_time_value: 5,
			seq_time_interval: "day",
		}),
	],
	[
		"stopped, by the hour, narrowed",
		condition({
			key: "click",
			value: "stopped_performing_event",
			time_value: 15,
			time_interval: "day",
			seq_time_value: 72,
			seq_time_interval: "hour",
			event_filters: [{ type: "event", key: "note", operator: "icontains", value: "hello" }],
		}),
	],
	[
		"restarted",
		condition({
			key: "click",
			value: "restarted_performing_event",
			time_value: 6,
			time_interval: "day",
			seq_time_value: 3,
			seq_time_interval: "day",
		}),
	],
	[
		"restarted, and not started for the first time",
		condition({
			key: "signup",
			value: "restarted_performing_event",
			time_value: 12,
			time_interval: "day",
			seq_time_value: 8,
			seq_time_interval: "day",
		}),
	],
	[
		"regularly, daily",
		condition({
			key: "$pageview",
			value: "performed_event_regularly",
			time_value: 1,
			time_interval: "day",
			total_periods: 7,
			min_periods: 3,
			operator: "gte",
			operator_value: 1,
		}),
	],
	[
		"regularly, weekly",
		condition({
			key: "click",
			value: "performed_event_regularly",
			time_value: 1,
			time_interval: "week",
			total_periods: 3,
			min_periods: 2,
			operator: "gte",
			operator_value: 2,
		}),
	],
	[
		"not performed",
		condition({ key: "signup", time_value: 5, time_interval: "day", negation: true }),
	],
	// An action's events: any that are it, filled in as the cohort is read (`withActions`).
	[
		"performed an action in the last week",
		action(1, [{ event: "$pageview", url: "pricing" }, { event: "purchase" }], {
			time_value: 7,
			time_interval: "day",
		}),
	],
	[
		"performed an action on any event, narrowed by a property",
		action(2, [{ url: "docs" }], {
			time_value: 14,
			time_interval: "day",
			event_filters: [{ type: "event", key: "$browser", operator: "exact", value: "Chrome" }],
		}),
	],
	[
		"performed an action at least twice",
		action(
			3,
			[
				{
					event: "click",
					properties: [{ type: "event", key: "note", operator: "icontains", value: "hello" }],
				},
				{ event: "signup" },
			],
			{
				value: "performed_event_multiple",
				time_value: 21,
				time_interval: "day",
				operator: "gte",
				operator_value: 2,
			},
		),
	],
	[
		"performed an action for the first time",
		action(
			4,
			[
				{ event: "purchase", url: "blog" },
				{ event: "$pageleave", url: "^https://ex\\.com/$", url_matching: "regex" },
			],
			{ value: "performed_event_first_time", time_value: 10, time_interval: "day" },
		),
	],
	[
		"stopped an action",
		action(5, [{ url: "blog" }], {
			value: "stopped_performing_event",
			time_value: 20,
			time_interval: "day",
			seq_time_value: 5,
			seq_time_interval: "day",
		}),
	],
	[
		"regularly an action, daily",
		action(6, [{ event: "$pageview" }, { event: "click" }], {
			value: "performed_event_regularly",
			time_value: 1,
			time_interval: "day",
			total_periods: 7,
			min_periods: 3,
			operator: "gte",
			operator_value: 1,
		}),
	],
];

describe.skipIf(!hasDuckDb())("behavioural conditions, from tallies and from SQL", () => {
	let dir: string;
	let engine: DuckDbEngine;
	let fixture: Fixture;
	let now: number;
	let people: string[];

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "tallies-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
		now = Math.max(...fixture.events.map((e) => e.timestamp)) + 3_600_000;
		people = [...personsNow(fixture).keys()];
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const clock = () => ({ now, weekStart: "sunday" as const, zone: ZONE });

	/** The people a question's SQL puts in a cohort of this one condition, by key. */
	async function fromSql(c: BehaviouralCondition): Promise<Set<string>> {
		const behaviour = behaviourOf(c, clock(), { attr: "", id: 1 });
		const sql = membersSql(
			{ conditions: { behaviour, negated: c.negation ?? false } },
			tables,
			filterSql,
		);
		const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
		return new Set(rows.map((row) => String(row.key)));
	}

	/** Each person's state of a tally, seeded from events ingested before `before`, a page at a time. */
	async function seeded(spec: TallySpec, before: number, since: number, limit = 1000) {
		const states = new Map<string, TallyState[]>();
		const window = { before, horizon: now - (TALLY_HORIZON_DAYS + 1) * DAY };
		let after: string | null = null;
		for (let page = 0; page < 500; page++) {
			const sql = tallySeedSql(spec, window, { after, limit }, tables);
			const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
			const read = readSeedPage(spec, rows, limit);
			for (const { person, counts } of read.people) {
				const folded = foldSeed(states.get(person), since, counts, person);
				if (folded) states.set(person, folded);
			}
			if (read.after === null) return states;
			after = read.after;
		}
		throw new Error("more pages than a fixture has");
	}

	/** An event as ingest hands it on: its person as the object it reaches, merges followed. */
	const eventOf = (e: FixtureEvent): Event =>
		({
			event_id: e.event_id,
			project_id: "test",
			event: e.event,
			timestamp: e.timestamp,
			ingested_at: e.timestamp + 1000,
			distinct_id: `d-${e.person_key}`,
			person_id: `p-${fixture.overrides.get(e.person_key) ?? e.person_key}`,
			person_key: e.person_key,
			session_id: e.session_id,
			window_id: null,
			properties: JSON.stringify(e.properties),
			person_properties: JSON.stringify(e.person_properties),
			person_created_at: 0,
			person_mode: "full",
			groups: "{}",
			elements_chain: null,
			lib: null,
			lib_version: null,
			url: e.url,
			host: null,
			pathname: null,
			referrer: null,
			country: null,
			region: null,
			city: null,
			browser: e.browser,
			os: null,
			device_type: null,
			referring_domain: null,
			utm_source: null,
			utm_medium: null,
			utm_campaign: null,
			utm_term: null,
			utm_content: null,
			decision_id: null,
		}) as Event;

	/** The people tallies put in it, seeded before `cut`, and counted live from it on. */
	async function fromTallies(c: BehaviouralCondition, cut: number): Promise<Set<string>> {
		const plan = leafPlan(c, ZONE, clock());
		if ("problem" in plan) throw new Error(plan.problem);
		const since = cut;
		const byPerson = new Map<string, Record<string, TallyState[]>>();
		const stored: StoredTally[] = [];
		for (const spec of plan.tallies) {
			const key = tallyKey(spec);
			stored.push({ key, spec, since, ready: true });
			for (const [person, states] of await seeded(spec, cut, since)) {
				byPerson.set(person, { ...byPerson.get(person), [key]: states });
			}
		}
		const live = fixture.events.map(eventOf).filter((e) => e.ingested_at >= cut);
		for (const [person, deltas] of tallyDeltas(live, stored)) {
			const states = byPerson.get(person) ?? {};
			for (const delta of deltas) {
				const folded = foldLive(states[delta.key], delta.since, delta.counts);
				if (folded) states[delta.key] = folded;
			}
			byPerson.set(person, states);
		}
		const tallies = new Map(stored.map((t) => [t.key, t]));
		const members = new Set<string>();
		for (const key of people) {
			const answer = answerBehaviour(c, {
				tallies,
				states: byPerson.get(`p-${key}`) ?? {},
				clock: clock(),
			});
			if (typeof answer === "string") throw new Error(`not answered: ${answer}`);
			if (answer !== (c.negation ?? false)) members.add(key);
		}
		return members;
	}

	/** Each person's incarnations of each of a condition's tallies, as their objects keep them. */
	type Kept = Map<string, Record<string, TallyState[]>>;

	/**
	 * A condition's tallies made at `since`, seeded from the table as it was
	 * then: with only the people `held` holds, where given.
	 */
	async function incarnate(
		c: BehaviouralCondition,
		since: number,
		kept: Kept,
		held?: string,
	): Promise<StoredTally[]> {
		const plan = leafPlan(c, ZONE, clock());
		if ("problem" in plan) throw new Error(plan.problem);
		const then: CohortTables = held
			? {
					...tables,
					catalog: {
						...tables.catalog,
						persons: `(SELECT * FROM ${LOCAL_CATALOG.persons} WHERE ${held})`,
					},
				}
			: tables;
		const stored: StoredTally[] = [];
		for (const spec of plan.tallies) {
			const key = tallyKey(spec);
			stored.push({ key, spec, since, ready: false });
			const window = { before: since, horizon: now - (TALLY_HORIZON_DAYS + 1) * DAY };
			const sql = tallySeedSql(spec, window, { after: null, limit: 1_000_000 }, then);
			const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
			for (const { person, counts } of readSeedPage(spec, rows, 1_000_000).people) {
				const own = kept.get(person) ?? {};
				const folded = foldSeed(own[key], since, counts, person);
				if (folded) own[key] = folded;
				kept.set(person, own);
			}
		}
		return stored;
	}

	/** Events counted live into the incarnations given: those `reaches` lets through to their object. */
	function countLive(
		events: readonly Event[],
		incarnations: readonly StoredTally[],
		kept: Kept,
		reaches: (event: Event) => boolean = () => true,
	): void {
		for (const [person, deltas] of tallyDeltas(events.filter(reaches), incarnations)) {
			const own = kept.get(person) ?? {};
			for (const delta of deltas) {
				const folded = foldLive(own[delta.key], delta.since, delta.counts);
				if (folded) own[delta.key] = folded;
			}
			kept.set(person, own);
		}
	}

	/** Who a condition's cohort holds, answered from the incarnations each tally answers from. */
	function answered(c: BehaviouralCondition, incarnations: StoredTally[], kept: Kept): Set<string> {
		const tallies = currentTallies(incarnations);
		const members = new Set<string>();
		for (const key of people) {
			const answer = answerBehaviour(c, {
				tallies,
				states: kept.get(`p-${key}`) ?? {},
				clock: clock(),
			});
			if (typeof answer === "string") throw new Error(`not answered: ${answer}`);
			if (answer !== (c.negation ?? false)) members.add(key);
		}
		return members;
	}

	it("makes a tally again to count what the one before missed: lost counts, and people who were not yet", async () => {
		const first = now - 8 * DAY;
		const second = now - 3 * DAY;
		const events = fixture.events.map(eventOf);
		const between = events.filter((e) => e.ingested_at >= first && e.ingested_at < second);
		const after = events.filter((e) => e.ingested_at >= second);
		// Until the second, half the people were visitors yet, whom no object counts; and a
		// count in eight never reached its object.
		const person = (e: Event) => e.person_id.slice(2);
		const reached = (e: Event) => person(e) < "8" && !e.event_id.startsWith("0");
		let missed = 0;
		for (const name of [
			"performed in the last week",
			"performed at least three times",
			"performed for the first time",
			"stopped",
			"regularly, daily",
		]) {
			const c = (CASES.find(([n]) => n === name) as [string, BehaviouralCondition])[1];
			const expected = await fromSql(c);
			const kept: Kept = new Map();
			const once = (await incarnate(c, first, kept, "substr(key, 1, 1) < '8'")).map((t) => ({
				...t,
				ready: true,
			}));
			countLive(between, once, kept, reached);
			if (!isEqual(answered(c, once, kept), expected)) missed++;

			// Made again: counted live beside the first, seeded from the table as it is now.
			const again = await incarnate(c, second, kept);
			countLive(after, [...once, ...again], kept);
			// While it is seeded, the first answers still.
			expect(answered(c, [...once, ...again], kept)).toEqual(answered(c, once, kept));
			// Ready, it answers in the first's place, as the question does.
			const ready = again.map((t) => ({ ...t, ready: true }));
			expect(answered(c, [...once, ...ready], kept), name).toEqual(expected);
		}
		// The first missed something for most of them, or the test shows nothing.
		expect(missed).toBeGreaterThanOrEqual(3);
	});

	it.each(CASES)("%s: the same people, all seeded", async (_, c) => {
		const expected = await fromSql(c);
		expect(await fromTallies(c, now + DAY)).toEqual(expected);
	});

	it.each(CASES)("%s: the same people, seeded in part and counted live", async (_, c) => {
		const expected = await fromSql(c);
		// Mid-fixture, so both halves count.
		expect(await fromTallies(c, now - 6 * DAY)).toEqual(expected);
	});

	it("answers a flag on such a cohort as a question's filter on it, once its tally is seeded", async () => {
		const regulars = (CASES[6] as [string, BehaviouralCondition])[1];
		const store = new MemoryFlagStore(undefined, { zone: ZONE.name });
		await store.createCohort(
			{
				name: "Regulars, not buyers",
				filters: {
					properties: {
						type: "AND",
						values: [regulars, condition({ time_value: 3, time_interval: "day", negation: true })],
					},
				},
			},
			"admin",
			0,
		);
		const written = now - 6 * DAY;
		const made = await store.create(
			"regulars",
			{
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [{ type: "cohort", key: "id", value: 1 }] },
							value: true,
						},
					],
				},
			},
			"admin",
			written,
		);
		expect(made).toHaveProperty("flag");
		const states = new Map<string, Record<string, TallyState[]>>();
		const port = (at: number): FlagsPort => ({
			definitions: (asked) => definitionsOf(store, `p${at}`, asked),
			person: async (distinctId) => ({
				properties: {},
				tallies: states.get(`p-${distinctId}`) ?? {},
			}),
			timezone: ZONE.name,
			geoip: {},
		});
		const answers = async (at: number) => {
			const members = new Set<string>();
			for (const key of people) {
				const ask = readFlagsRequest({ token: "t", distinct_id: key });
				const { flags } = await answerFlags(ask, "all", port(at), now);
				const outcome = flags.get("regulars")?.outcome;
				if (outcome?.reason === "error") return outcome.error;
				if (outcome && "value" in outcome && outcome.value === true) members.add(key);
			}
			return members;
		};

		// Until its seed is done, the flag fails, as for a property it could not read.
		expect(await answers(1)).toBe("missing_context");
		const tallies = (await store.list()).tallies;
		expect(tallies).toHaveLength(2);
		const since = (tallies[0] as StoredTally).since;
		expect(since).toBe(written + TALLY_PROPAGATION_MS);

		await store.seed(
			{
				engine,
				tables,
				fold: async (person, key, at, counts) => {
					const own = states.get(person) ?? {};
					const folded = foldSeed(own[key], at, counts, person);
					if (folded) own[key] = folded;
					states.set(person, own);
				},
			},
			since + TALLY_SETTLE_MS,
		);
		const ready = (await store.list()).tallies;
		expect(ready.every((tally) => tally.ready)).toBe(true);
		// What was ingested from the incarnation on is counted live.
		const live = fixture.events.map(eventOf).filter((e) => e.ingested_at >= since);
		expect(live.length).toBeGreaterThan(0);
		for (const [person, deltas] of tallyDeltas(live, ready)) {
			const own = states.get(person) ?? {};
			for (const delta of deltas) {
				const folded = foldLive(own[delta.key], delta.since, delta.counts);
				if (folded) own[delta.key] = folded;
			}
			states.set(person, own);
		}

		const behaviour = (c: BehaviouralCondition) => ({
			behaviour: behaviourOf(c, clock(), { attr: "", id: 1 }),
			negated: c.negation ?? false,
		});
		const sql = membersSql(
			{
				conditions: {
					all: [
						behaviour(regulars),
						behaviour(condition({ time_value: 3, time_interval: "day", negation: true })),
					],
				},
			},
			tables,
			filterSql,
		);
		const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
		const expected = new Set(rows.map((row) => String(row.key)));
		expect(expected.size).toBeGreaterThan(0);
		expect(await answers(2)).toEqual(expected);
	});

	it("counts each event once, seeded or live, wherever the cut falls", async () => {
		const specs: TallySpec[] = [
			{ kind: "trail", event: "$pageview", filters: null, first: true, days: ZONE.name },
			{ kind: "span", event: "click", filters: null, from: now - 20 * DAY, to: null },
		];
		for (const spec of specs) {
			// Just before one of its events, so it lands straight after the cut, inside the lag
			// the table's ingest times are pruned by.
			const own = fixture.events.filter((e) => e.event === spec.event);
			const middle = own[Math.floor(own.length / 2)] as FixtureEvent;
			const cut = middle.timestamp + 1000 - 1;
			const key = tallyKey(spec);
			const whole = await seeded(spec, now + DAY, cut);
			const split = await seeded(spec, cut, cut);
			const live = fixture.events.map(eventOf).filter((e) => e.ingested_at >= cut);
			for (const [person, deltas] of tallyDeltas(live, [{ key, spec, since: cut, ready: true }])) {
				for (const delta of deltas) {
					const folded = foldLive(split.get(person), delta.since, delta.counts);
					if (folded) split.set(person, folded);
				}
			}
			// The counts alone: which people's seeds were folded differs, as it should.
			const counts = (states: Map<string, TallyState[]>) =>
				new Map(
					[...states].map(([person, [state]]) => [
						person,
						{ first: state?.first, last: state?.last, days: state?.days, n: state?.n },
					]),
				);
			expect(counts(split)).toEqual(counts(whole));
		}
	});

	it("seeds only people the persons table has held: a visitor who never became one has no object", async () => {
		const spec: TallySpec = {
			kind: "trail",
			event: "click",
			filters: null,
			first: false,
			days: null,
		};
		const some: CohortTables = {
			...tables,
			catalog: {
				...tables.catalog,
				persons: `(SELECT * FROM ${LOCAL_CATALOG.persons} WHERE substr(key, 1, 1) < '8')`,
			},
		};
		const window = { before: now + DAY, horizon: now - (TALLY_HORIZON_DAYS + 1) * DAY };
		const read = async (t: CohortTables) => {
			const sql = tallySeedSql(spec, window, { after: null, limit: 100_000 }, t);
			const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
			return readSeedPage(spec, rows, 100_000).people.map((p) => p.person);
		};
		const all = await read(tables);
		const held = await read(some);
		expect(held.length).toBeGreaterThan(0);
		expect(held.length).toBeLessThan(all.length);
		expect(held).toEqual(all.filter((person) => person.slice(2, 3) < "8"));
	});

	it("seeds page by page as in one read, splitting no person's days between pages", async () => {
		const spec: TallySpec = {
			kind: "trail",
			event: "$pageview",
			filters: null,
			first: true,
			days: ZONE.name,
		};
		const whole = await seeded(spec, now + DAY, 1, 1_000_000);
		const paged = await seeded(spec, now + DAY, 1, 20);
		const days = [...whole.values()].map(([state]) => Object.keys(state?.days ?? {}).length);
		// Pages of twenty rows, which a person of ten days or more fills half of: pages end
		// partway through people, and hold two or more whole.
		expect(Math.max(...days)).toBeGreaterThanOrEqual(10);
		expect(Math.max(...days)).toBeLessThan(20);
		expect(paged).toEqual(whole);
	});

	it("picks out some people and leaves out others, so the agreement means something", async () => {
		let mixed = 0;
		for (const [, c] of CASES) {
			const size = (await fromSql(c)).size;
			if (size > 0 && size < people.length) mixed++;
		}
		expect(mixed).toBeGreaterThanOrEqual(CASES.length - 2);
	});
});

describe.skipIf(!hasDuckDb())("events dated after they arrived, from tallies and from SQL", () => {
	let dir: string;
	let engine: DuckDbEngine;
	let fixture: Fixture;
	let now: number;
	let people: string[];

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "ahead-"));
		fixture = makeFixture();
		// Every other pageview and purchase arrived five hours before the time it is dated.
		let flip = false;
		for (const e of fixture.events) {
			if (e.event !== "$pageview" && e.event !== "purchase") continue;
			flip = !flip;
			if (flip) e.ingested_at = e.timestamp - 5 * 3_600_000;
		}
		// Now is between events, with some dated after it that have arrived by it.
		const times = fixture.events.map((e) => e.timestamp).sort((a, b) => a - b);
		const middle = times[Math.floor(times.length * 0.75)] as number;
		now = middle + 1;
		const early = fixture.events.filter(
			(e) => e.timestamp >= now && (e.ingested_at ?? e.timestamp + 1000) < now,
		);
		if (early.length === 0) throw new Error("no event dated after now arrived by it");
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
		people = [...personsNow(fixture).keys()];
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const clock = () => ({ now, weekStart: "sunday" as const, zone: ZONE });

	/** An event as ingest handed it on, when it arrived. */
	const arrived = (e: FixtureEvent): Event =>
		({
			event_id: e.event_id,
			event: e.event,
			timestamp: e.timestamp,
			ingested_at: e.ingested_at ?? e.timestamp + 1000,
			person_id: `p-${fixture.overrides.get(e.person_key) ?? e.person_key}`,
			person_created_at: 0,
			properties: JSON.stringify(e.properties),
			url: e.url,
			session_id: e.session_id,
			browser: e.browser,
		}) as Event;

	/**
	 * Who is in a condition's cohort now, as a question asks it: by when events are dated,
	 * however early they arrived (API.md §3.8).
	 */
	async function byTime(c: BehaviouralCondition): Promise<Set<string>> {
		const behaviour = behaviourOf(c, clock(), { attr: "", id: 1 });
		const sql = membersSql(
			{ conditions: { behaviour, negated: c.negation ?? false } },
			tables,
			filterSql,
		);
		return new Set(
			(await engine.run({ sql, reads: [], tables: [], source: "raw" })).rows.map((row) =>
				String(row.key),
			),
		);
	}

	/** Who tallies put in it now, seeded at `cut` and counted live after, as each event arrived. */
	async function byTallies(c: BehaviouralCondition, cut: number): Promise<Set<string>> {
		const plan = leafPlan(c, ZONE, clock());
		if ("problem" in plan) throw new Error(plan.problem);
		const kept = new Map<string, Record<string, TallyState[]>>();
		const stored: StoredTally[] = [];
		for (const spec of plan.tallies) {
			const key = tallyKey(spec);
			stored.push({ key, spec, since: cut, ready: true });
			const window = { before: cut, horizon: now - (TALLY_HORIZON_DAYS + 1) * DAY };
			const seed = tallySeedSql(spec, window, { after: null, limit: 1_000_000 }, tables);
			const { rows } = await engine.run({ sql: seed, reads: [], tables: [], source: "raw" });
			for (const { person, counts } of readSeedPage(spec, rows, 1_000_000).people) {
				const own = kept.get(person) ?? {};
				const folded = foldSeed(own[key], cut, counts, person);
				if (folded) own[key] = tidyTallies(folded, cut);
				kept.set(person, own);
			}
		}
		// Counted live as each arrived, up to now: none that arrives after.
		const live = fixture.events
			.map(arrived)
			.filter((e) => e.ingested_at >= cut && e.ingested_at < now)
			.sort((a, b) => a.ingested_at - b.ingested_at);
		for (const e of live) {
			for (const [person, deltas] of tallyDeltas([e], stored)) {
				const own = kept.get(person) ?? {};
				for (const delta of deltas) {
					const folded = foldLive(own[delta.key], delta.since, delta.counts);
					if (folded) own[delta.key] = tidyTallies(folded, e.ingested_at);
				}
				kept.set(person, own);
			}
		}
		const tallies = new Map(stored.map((t) => [t.key, t]));
		const members = new Set<string>();
		for (const key of people) {
			const answer = answerBehaviour(c, {
				tallies,
				states: kept.get(`p-${key}`) ?? {},
				clock: clock(),
			});
			if (typeof answer === "string") throw new Error(`not answered: ${answer}`);
			if (answer !== (c.negation ?? false)) members.add(key);
		}
		return members;
	}

	it.each(CASES)("%s: the same people, now, with events dated after it", async (_, c) => {
		const expected = await byTime(c);
		expect(await byTallies(c, now - 4 * DAY)).toEqual(expected);
		// Seeded two hours before now: some events it read are dated after now, and wait.
		expect(await byTallies(c, now - 2 * 3_600_000)).toEqual(expected);
	});

	it("counts a window's events that arrived before it began, and a span's that waited ahead", async () => {
		const shifted = (from: number, to: number) =>
			fixture.events.find(
				(e) => e.ingested_at !== undefined && e.timestamp > from && e.timestamp < to,
			) as FixtureEvent;
		const personOf = (e: FixtureEvent) => fixture.overrides.get(e.person_key) ?? e.person_key;
		const since = (e: FixtureEvent, fields: Partial<BehaviouralCondition> = {}) =>
			condition({
				key: e.event,
				explicit_datetime: new Date(e.timestamp - 2 * 3_600_000).toISOString(),
				...fields,
			});
		// A pageview or purchase that arrived five hours before its time, three before its window
		// began: past a question's lag.
		const early = shifted(now - 10 * DAY, now - 4 * DAY);
		// Arrived before a seed's cut, dated after it: it waited ahead, and its time has come.
		const waited = shifted(now - 5 * 3_600_000, now);
		expect(early).toBeDefined();
		expect(waited).toBeDefined();
		for (const [e, cut] of [
			[early, now - 4 * DAY],
			[waited, waited.timestamp - 3_600_000],
		] as const) {
			for (const c of [
				since(e),
				since(e, { value: "performed_event_multiple", operator: "gte", operator_value: 1 }),
			]) {
				const expected = await byTime(c);
				expect(expected.has(personOf(e))).toBe(true);
				expect(await byTallies(c, cut)).toEqual(expected);
			}
		}
		// The seed's own rows: dated after its cut, it waits ahead, apart from what came before.
		const spec: TallySpec = {
			kind: "trail",
			event: waited.event,
			filters: null,
			first: true,
			days: ZONE.name,
		};
		const cut = waited.timestamp - 3_600_000;
		const window = { before: cut, horizon: now - (TALLY_HORIZON_DAYS + 1) * DAY };
		const seed = tallySeedSql(spec, window, { after: null, limit: 1_000_000 }, tables);
		const { rows } = await engine.run({ sql: seed, reads: [], tables: [], source: "raw" });
		const mine = readSeedPage(spec, rows, 1_000_000).people.find(
			(p) => p.person === `p-${personOf(waited)}`,
		);
		expect(mine?.counts.ahead).toContainEqual({
			at: waited.timestamp,
			day: dayOf(waited.timestamp, ZONE),
		});
		expect(mine?.counts.last ?? 0).toBeLessThan(cut);
	});
});

describe("making tallies again", () => {
	it("in the memory store, as the flags object does: a day on, seeded beside the old, then in its place", async () => {
		const store = new MemoryFlagStore();
		await store.createCohort(
			{
				name: "Active",
				filters: {
					properties: {
						type: "AND",
						values: [condition({ time_value: 7, time_interval: "day" })],
					},
				},
			},
			"admin",
			0,
		);
		await store.create(
			"active",
			{
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [{ type: "cohort", key: "id", value: 1 }] },
							value: true,
						},
					],
				},
			},
			"admin",
			0,
		);
		const nobody: Seeding = {
			engine: { run: async () => ({ rows: [] }) },
			tables: { project: "test", catalog: LOCAL_CATALOG, dialect: DIALECTS.duckdb, lag: 0 },
			fold: async () => undefined,
		};
		const first = TALLY_PROPAGATION_MS;
		const incarnations = async () =>
			(await store.list()).tallies.map((tally) => [tally.since, tally.ready]);
		await store.seed(nobody, first + TALLY_SETTLE_MS);
		expect(await incarnations()).toEqual([[first, true]]);
		await store.seed(nobody, first + TALLY_RENEW_MS - 1);
		expect(await incarnations()).toEqual([[first, true]]);
		const renewed = first + TALLY_RENEW_MS;
		await store.seed(nobody, renewed);
		const second = renewed + TALLY_PROPAGATION_MS;
		expect(await incarnations()).toEqual([
			[second, false],
			[first, true],
		]);
		expect(
			currentTallies((await store.list()).tallies)
				.values()
				.next().value?.since,
		).toBe(first);
		await store.seed(nobody, second + TALLY_SETTLE_MS);
		expect(await incarnations()).toEqual([[second, true]]);
	});

	it("as often as a deployment says, in hours: a day unless it says, and never at 0", () => {
		expect(renewEveryOf(undefined)).toBe(TALLY_RENEW_MS);
		expect(renewEveryOf("")).toBe(TALLY_RENEW_MS);
		expect(renewEveryOf("6")).toBe(6 * 3_600_000);
		expect(renewEveryOf(48)).toBe(48 * 3_600_000);
		expect(renewEveryOf("0")).toBeNull();
		expect(renewEveryOf("daily")).toBe(TALLY_RENEW_MS);
		expect(renewEveryOf("-1")).toBe(TALLY_RENEW_MS);
	});

	it("never, when told not to", async () => {
		const store = new MemoryFlagStore(undefined, { renewEvery: null });
		await store.createCohort(
			{
				name: "Active",
				filters: {
					properties: {
						type: "AND",
						values: [condition({ time_value: 7, time_interval: "day" })],
					},
				},
			},
			"admin",
			0,
		);
		await store.create(
			"active",
			{
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [{ type: "cohort", key: "id", value: 1 }] },
							value: true,
						},
					],
				},
			},
			"admin",
			0,
		);
		const nobody: Seeding = {
			engine: { run: async () => ({ rows: [] }) },
			tables: { project: "test", catalog: LOCAL_CATALOG, dialect: DIALECTS.duckdb, lag: 0 },
			fold: async () => undefined,
		};
		await store.seed(nobody, 10 * TALLY_RENEW_MS);
		await store.seed(nobody, 20 * TALLY_RENEW_MS);
		expect((await store.list()).tallies).toHaveLength(1);
	});

	it("counts live into both incarnations while the new one is seeded", () => {
		const spec: TallySpec = { kind: "trail", event: "e", filters: null, first: false, days: null };
		const deltas = tallyDeltas(
			[
				{
					event: "e",
					timestamp: 500,
					ingested_at: 500,
					person_id: "p-1",
					person_created_at: 0,
					properties: "{}",
				} as Event,
			],
			[
				{ key: "k", spec, since: 100, ready: true },
				{ key: "k", spec, since: 400, ready: false },
				{ key: "k", spec, since: 600, ready: false },
			],
		);
		expect(deltas.get("p-1")).toEqual([
			{ key: "k", since: 100, counts: { last: 500 } },
			{ key: "k", since: 400, counts: { last: 500 } },
		]);
	});
});

describe("a zone change", () => {
	const daily = condition({
		value: "performed_event_multiple",
		time_value: 7,
		time_interval: "day",
		operator: "gte",
		operator_value: 2,
	});
	const latest = condition({ key: "signup", time_value: 7, time_interval: "day" });
	const cohorts = [
		{
			id: 1,
			name: "",
			description: "",
			is_static: false,
			version: 1,
			filters: { properties: { type: "AND" as const, values: [daily, latest] } },
		},
	];
	const flags = [
		{
			filters: {
				version: 2 as const,
				return_type: "boolean" as const,
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: { properties: [{ type: "cohort", key: "id", value: 1 }] },
						value: true,
					},
				],
			} as unknown as Config,
		},
	];
	const berlin = Zone.of("Europe/Berlin");
	const tokyo = Zone.of("Asia/Tokyo");
	const plan = (zone: Zone, answering: Zone | null, tallies: StoredTally[] = []) =>
		planTallies({ flags, cohorts, zone, answering, tallies, now: 0 });
	const readyAll = (keep: Map<string, TallySpec>) =>
		[...keep].map(([key, spec]) => ({ key, spec, since: 1, ready: true }));

	it("keeps the tallies of the zone flags answer in until the new zone's are ready", () => {
		const before = plan(berlin, null);
		expect(before.answering).toBe("Europe/Berlin");
		const counted = [...before.keep.values()];
		expect(counted.map((spec) => (spec.kind === "trail" ? spec.days : null))).toEqual([
			"Europe/Berlin",
			null,
		]);
		// Changed to Tokyo: both zones' day counts kept, answering in Berlin still. The latest
		// event is the same in any zone, so its tally is one.
		const during = plan(tokyo, berlin, readyAll(before.keep));
		expect(during.answering).toBe("Europe/Berlin");
		expect(during.keep.size).toBe(3);
		// Tokyo's seeded: answering in Tokyo, Berlin's day counts gone.
		const after = plan(tokyo, berlin, readyAll(during.keep));
		expect(after.answering).toBe("Asia/Tokyo");
		expect(
			[...after.keep.values()].map((spec) => (spec.kind === "trail" ? spec.days : null)),
		).toEqual(["Asia/Tokyo", null]);
	});

	it("answers in the new zone at once where no tally counts its days", () => {
		const one = {
			...(cohorts[0] as (typeof cohorts)[number]),
			filters: { properties: { type: "AND" as const, values: [latest] } },
		};
		const before = planTallies({
			flags,
			cohorts: [one],
			zone: berlin,
			answering: null,
			tallies: [],
			now: 0,
		});
		const after = planTallies({
			flags,
			cohorts: [one],
			zone: tokyo,
			answering: berlin,
			tallies: readyAll(before.keep),
			now: 0,
		});
		expect(after.answering).toBe("Asia/Tokyo");
		expect([...after.keep.keys()]).toEqual([...before.keep.keys()]);
	});

	it("is answered in the zone the tallies count days in, not the project's new one", async () => {
		const berlinPlan = plan(berlin, null);
		const tallies = readyAll(berlinPlan.keep);
		const context = (tallyZone: string | undefined) => ({
			timezone: "Asia/Tokyo",
			now: Date.parse("2026-09-30T12:00:00Z"),
			explicitExactMatching: true,
			cohorts: cohorts as unknown as CohortDefinition[],
			tallies: currentTallies(tallies),
			...(tallyZone ? { tallyZone } : {}),
		});
		const flag = {
			id: 1,
			key: "f",
			active: true,
			filters: flags[0]?.filters as Config,
		} as unknown as FlagDefinition;
		const subject = { distinctId: "d", personProperties: {}, complete: true, tallies: {} };
		const answered = await evaluateFlags([flag], subject, context("Europe/Berlin"));
		expect(answered.flags.get("f")?.outcome.reason).not.toBe("error");
		const lost = await evaluateFlags([flag], subject, context(undefined));
		expect(lost.flags.get("f")?.outcome).toMatchObject({
			reason: "error",
			error: "missing_context",
		});
	});
});

describe("answering from a person's tallies", () => {
	const now = Date.parse("2026-09-30T12:00:00Z");
	const clock = { now, weekStart: "sunday" as const, zone: Zone.of("UTC") };
	const week = condition({ time_value: 7, time_interval: "day" });
	const plan = leafPlan(week, Zone.of("UTC"), clock);
	if ("problem" in plan) throw new Error(plan.problem);
	const key = tallyKey(plan.tallies[0] as TallySpec);
	const answer = (
		tally: { since: number; ready: boolean } | null,
		states: Record<string, TallyState[]>,
	) =>
		answerBehaviour(week, {
			tallies: new Map(tally ? [[key, tally]] : []),
			states,
			clock,
		});

	it("reads the incarnation the definitions know, and nothing older", () => {
		const recent = { since: 10, last: now - DAY };
		expect(answer({ since: 10, ready: true }, { [key]: [recent] })).toBe(true);
		expect(
			answer({ since: 10, ready: true }, { [key]: [{ since: 10, last: now - 9 * DAY }] }),
		).toBe(false);
		// An older incarnation's state is none of this one's: no events.
		expect(answer({ since: 20, ready: true }, { [key]: [recent] })).toBe(false);
		expect(answer({ since: 20, ready: true }, {})).toBe(false);
		// Beside a newer one being seeded, the one the definitions name answers.
		expect(
			answer({ since: 10, ready: true }, { [key]: [{ since: 30, last: now - 9 * DAY }, recent] }),
		).toBe(true);
		expect(
			answer({ since: 30, ready: true }, { [key]: [{ since: 30, last: now - 9 * DAY }, recent] }),
		).toBe(false);
		// A newer one, with none for this: the person did nothing it counts yet.
		expect(answer({ since: 10, ready: true }, { [key]: [{ since: 30, n: 1 }] })).toBe(false);
	});

	it("cannot say, while a tally is not ready, not known, or newer than the definitions", () => {
		expect(answer({ since: 10, ready: false }, {})).toBe("unready");
		expect(answer(null, {})).toBe("unready");
		// None for it, and as many newer as are kept: it was dropped for them.
		expect(
			answer(
				{ since: 10, ready: true },
				{
					[key]: [
						{ since: 40, last: now },
						{ since: 30, last: now },
					],
				},
			),
		).toBe("unready");
	});

	it("counts today's events, and restarts only what was done before", () => {
		const today = Math.floor(now / DAY);
		const answerOf = (c: BehaviouralCondition, counts: Partial<TallyState>) => {
			const planned = leafPlan(c, Zone.of("UTC"), clock);
			if ("problem" in planned) throw new Error(planned.problem);
			const k = tallyKey(planned.tallies[0] as TallySpec);
			return answerBehaviour(c, {
				tallies: new Map([[k, { since: 1, ready: true }]]),
				states: { [k]: [{ since: 1, ...counts }] },
				clock,
			});
		};
		const twiceToday = condition({
			value: "performed_event_multiple",
			time_value: 1,
			time_interval: "day",
			operator: "gte",
			operator_value: 2,
		});
		expect(answerOf(twiceToday, { last: now - 60_000, days: { [today]: 2 } })).toBe(true);
		expect(answerOf(twiceToday, { last: now - DAY, days: { [today - 1]: 1 } })).toBe(false);
		const restarted = condition({
			value: "restarted_performing_event",
			time_value: 10,
			time_interval: "day",
			seq_time_value: 3,
			seq_time_interval: "day",
		});
		// Done lately, and long before: restarted. Done lately for the first time: started.
		expect(
			answerOf(restarted, { first: now - 30 * DAY, last: now - DAY, days: { [today - 1]: 1 } }),
		).toBe(true);
		expect(
			answerOf(restarted, { first: now - DAY, last: now - DAY, days: { [today - 1]: 1 } }),
		).toBe(false);
		// Done in the days before the recent end: not a restart.
		expect(
			answerOf(restarted, {
				first: now - 30 * DAY,
				last: now - DAY,
				days: { [today - 1]: 1, [today - 5]: 1 },
			}),
		).toBe(false);
	});

	it("counts an event dated ahead once its time comes: at once in a span with an end, and always as the earliest", () => {
		const answerOf = (c: BehaviouralCondition, counts: Partial<TallyState>) => {
			const planned = leafPlan(c, Zone.of("UTC"), clock);
			if ("problem" in planned) throw new Error(planned.problem);
			const k = tallyKey(planned.tallies[0] as TallySpec);
			return answerBehaviour(c, {
				tallies: new Map([[k, { since: 1, ready: true }]]),
				states: { [k]: [{ since: 1, ...counts }] },
				clock,
			});
		};
		const today = Math.floor(now / DAY);
		// Last week, by now: not one dated an hour from now, but one dated a minute ago.
		expect(answerOf(week, { ahead: [{ at: now + 3_600_000 }] })).toBe(false);
		expect(answerOf(week, { ahead: [{ at: now - 60_000 }] })).toBe(true);
		const twice = condition({
			value: "performed_event_multiple",
			time_value: 1,
			time_interval: "day",
			operator: "gte",
			operator_value: 2,
		});
		expect(
			answerOf(twice, {
				days: { [today]: 1 },
				ahead: [{ at: now + 60_000, day: today }],
			}),
		).toBe(false);
		expect(
			answerOf(twice, {
				days: { [today]: 1 },
				ahead: [{ at: now - 60_000, day: today }],
			}),
		).toBe(true);
		// A span with an end after now counts to its end, as the question's window runs.
		const until = (to: string | null) =>
			condition({
				explicit_datetime: "2026-09-01",
				...(to === null ? {} : { explicit_datetime_to: to }),
			});
		const later = { n: 0, ahead: [{ at: now + 3_600_000, n: 1 as const }] };
		expect(answerOf(until("2026-10-31"), later)).toBe(true);
		expect(answerOf(until(null), later)).toBe(false);
		// The earliest is every event's, as a question's first time is: dated ahead or not.
		const first = condition({
			value: "performed_event_first_time",
			explicit_datetime: "2026-09-01",
			explicit_datetime_to: "2026-10-31",
		});
		expect(answerOf(first, { ahead: [{ at: now + 3_600_000 }] })).toBe(true);
	});

	it("cannot answer what no tally holds", () => {
		expect(
			answerBehaviour(condition({ value: "performed_event_sequence", seq_event: "b" }), {
				tallies: new Map(),
				states: {},
				clock,
			}),
		).toBe("behavioural");
	});
});

describe("what a flag can answer", () => {
	const problem = (fields: Partial<BehaviouralCondition>) => {
		const plan = leafPlan(condition(fields), Zone.of("UTC"));
		return "problem" in plan ? plan.problem : null;
	};

	it("answers the kinds tallies hold", () => {
		expect(problem({ time_value: 30, time_interval: "day" })).toBeNull();
		expect(problem({ time_value: 13, time_interval: "month" })).toBeNull();
		expect(problem({ time_value: 1, time_interval: "year" })).toBeNull();
		expect(problem({ time_value: 57, time_interval: "week" })).toBeNull();
		expect(
			problem({
				time_value: 1,
				time_interval: "day",
				event_filters: [{ type: "event", key: "$session_id", operator: "is_set" }],
			}),
		).toBeNull();
		expect(problem({ explicit_datetime: "2020-01-01" })).toBeNull();
		expect(problem({ explicit_datetime: "-30d" })).toBeNull();
		expect(
			problem({
				value: "performed_event_first_time",
				explicit_datetime: "-30d",
				explicit_datetime_to: "-1d",
			}),
		).toBeNull();
	});

	it("refuses a sequence, counts by the hour, and a window past the horizon", () => {
		expect(
			problem({
				value: "performed_event_sequence",
				time_value: 7,
				time_interval: "day",
				seq_event: "b",
				seq_time_value: 1,
				seq_time_interval: "day",
			}),
		).toMatch(/sequence/);
		expect(
			problem({
				value: "performed_event_multiple",
				time_value: 24,
				time_interval: "hour",
				operator: "gte",
				operator_value: 2,
			}),
		).toMatch(/by the hour/);
		expect(problem({ time_value: 14, time_interval: "month" })).toMatch(/400 days/);
		expect(problem({ time_value: 58, time_interval: "week" })).toMatch(/400 days/);
		expect(problem({ explicit_datetime: "-5q" })).toMatch(/400 days/);
		expect(problem({ time_value: 2, time_interval: "year" })).toMatch(/400 days/);
		expect(
			problem({
				value: "performed_event_regularly",
				time_value: 1,
				time_interval: "hour",
				total_periods: 3,
				min_periods: 1,
				operator_value: 1,
			}),
		).toMatch(/by the hour/);
	});

	it("refuses a relative end, and event filters on dates or a column of their own", () => {
		expect(problem({ explicit_datetime: "-30d", explicit_datetime_to: "-1d" })).toMatch(
			/relative date/,
		);
		expect(problem({ explicit_datetime: "2026-01-01", explicit_datetime_to: "-1d" })).toMatch(
			/explicit_datetime/,
		);
		expect(
			problem({
				time_value: 7,
				time_interval: "day",
				event_filters: [
					{ type: "event", key: "at", operator: "is_date_after", value: "2026-01-01" },
				],
			}),
		).toMatch(/dates/);
		expect(
			problem({
				time_value: 7,
				time_interval: "day",
				event_filters: [{ type: "event", key: "$elements_chain", operator: "is_set" }],
			}),
		).toMatch(/column/);
	});

	it("names each cohort a flag would reach that it cannot answer", () => {
		const cohorts = new Map<number, Pick<CohortDefinition, "filters">>([
			[
				1,
				{
					filters: {
						properties: {
							type: "AND",
							values: [
								{ type: "cohort", key: "id", value: 2 },
								condition({ time_value: 7, time_interval: "day" }),
							],
						},
					},
				},
			],
			[
				2,
				{
					filters: {
						properties: {
							type: "OR",
							values: [condition({ time_value: 3, time_interval: "year" })],
						},
					},
				},
			],
		]);
		expect(tallyProblems(1, cohorts)).toEqual([
			"cohort 2's performed_event condition on purchase: its window reaches back more than the 400 days kept for flags",
		]);
	});
});
