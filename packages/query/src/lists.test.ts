/**
 * Lists, through DuckDB, over the question model's made-up events: paging
 * through a window a page at a time must give every event once, in order,
 * whatever the page size, as every person does, as they are now.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTS_VIEW } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	DEFAULT_EVENT_COLUMNS,
	type EventAfter,
	type EventColumn,
	eventColumnOf,
	type EventsList,
	eventsList,
	type PersonAfter,
	type PersonsList,
	personsList,
} from "./lists.ts";
import type { CohortPlan } from "./cohorts.ts";
import {
	cohortMembers,
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	type FixtureEvent,
	makeFixture,
	personOf,
	writeFixture,
} from "./questions.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };
const columns = (...names: string[]) => names.map((name) => eventColumnOf(name) as EventColumn);
/** DuckDB writes `2026-10-20 00:00:00` and R2 SQL an RFC 3339 string: epoch ms either way. */
const ms = (value: unknown) => Date.parse(`${String(value).replace(" ", "T").replace(/Z?$/, "Z")}`);

describe("columns", () => {
	it("reads the table's, their `$` spellings, and property paths", () => {
		expect(eventColumnOf("timestamp")).toEqual({ kind: "column", name: "timestamp" });
		expect(eventColumnOf("$session_id")).toEqual({ kind: "column", name: "session_id" });
		expect(eventColumnOf("properties.$browser")).toEqual({
			kind: "property",
			property: { type: "event", key: "$browser" },
		});
		expect(eventColumnOf("properties['a.b']")).toEqual({
			kind: "property",
			property: { type: "event", key: "a.b" },
		});
		expect(eventColumnOf("person.properties.email")).toEqual({
			kind: "property",
			property: { type: "person", key: "email" },
		});
		// Kept in a column of its own, and read there, as SQL reads it.
		expect(eventColumnOf("groups")).toEqual({ kind: "column", name: "groups" });
		expect(eventColumnOf("properties.$groups")).toEqual({ kind: "column", name: "groups" });
		expect(eventColumnOf("properties.$elements_chain")).toEqual({
			kind: "column",
			name: "elements_chain",
		});
		expect(eventColumnOf("properties['$elements']")).toEqual({
			kind: "column",
			name: "elements_chain",
		});
		// A person's property of the name is theirs; every object's methods are no column.
		expect(eventColumnOf("person.properties.$groups")).toEqual({
			kind: "property",
			property: { type: "person", key: "$groups" },
		});
		expect(eventColumnOf("properties.toString")).toEqual({
			kind: "property",
			property: { type: "event", key: "toString" },
		});
		for (const wrong of [
			"toString",
			"$event",
			"person.email",
			"properties.",
			"person.properties",
		]) {
			expect(eventColumnOf(wrong), wrong).toBeNull();
		}
		expect(DEFAULT_EVENT_COLUMNS.every((name) => eventColumnOf(name) !== null)).toBe(true);
	});
});

describe.skipIf(!hasDuckDb())("lists, through DuckDB", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "lists-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	/** Every page of a list, following each one's last row. */
	async function pages(
		list: Omit<EventsList, "after">,
	): Promise<Array<Array<Record<string, unknown>>>> {
		expect(checkDialect(eventsList(list, { project: "test" }).sql)).toEqual([]);
		const out: Array<Array<Record<string, unknown>>> = [];
		let after: EventAfter | undefined;
		for (;;) {
			const { rows } = await engine.run(
				eventsList({ ...list, ...(after ? { after } : {}) }, local),
			);
			const page = rows.slice(0, list.limit);
			out.push(page);
			if (rows.length <= list.limit) return out;
			const last = page.at(-1) as Record<string, unknown>;
			after = { timestamp: ms(last.__ts), event_id: String(last.__id), ingested_at: ms(last.__at) };
			if (out.length > 1000) throw new Error("pages without end");
		}
	}

	const key = (e: FixtureEvent) => `${e.timestamp}|${e.event_id}|${e.timestamp + 1000}`;
	const keyOf = (row: Record<string, unknown>) => `${ms(row.__ts)}|${row.__id}|${ms(row.__at)}`;
	/**
	 * Keys in order, a run of copies as one: an event stored twice in one
	 * request has no key to tell its copies apart, and a page ending between
	 * them lists it once.
	 */
	const once = (keys: string[]) => keys.filter((k, i) => k !== keys[i - 1]);
	const ordered = (events: FixtureEvent[], order: "asc" | "desc") =>
		once(
			[...events]
				.sort((a, b) => {
					const by =
						a.timestamp - b.timestamp ||
						(a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);
					return order === "asc" ? by : -by;
				})
				.map(key),
		);

	it("reads each of the events model's columns, and properties whole as they were sent", async () => {
		const { rows } = await engine.run(
			eventsList(
				{
					window: WINDOW,
					columns: columns(...EVENTS_VIEW.map((column) => column.name)),
					order: "desc",
					limit: 50,
				},
				local,
			),
		);
		expect(rows.length).toBe(51);
		const at = EVENTS_VIEW.findIndex((column) => column.name === "properties");
		// The JSON as stored, and what ingest moved into columns put back.
		const asSent = (e: FixtureEvent) => ({
			...e.properties,
			...(e.session_id === null ? {} : { $session_id: e.session_id }),
			...(e.url === null ? {} : { $current_url: e.url }),
			...(e.browser === null ? {} : { $browser: e.browser }),
			...(e.groups && Object.keys(e.groups).length > 0 ? { $groups: e.groups } : {}),
		});
		for (const row of rows) {
			const sent = JSON.parse(String(row[`c${at}`])) as Record<string, unknown>;
			// An event stored twice is one key: either copy is it.
			const candidates = fixture.events.filter((e) => key(e) === keyOf(row)).map(asSent);
			expect(candidates).toContainEqual(sent);
		}
	});

	it("reads every column SQL's `events` has, and a property kept in one from it", async () => {
		const { rows } = await engine.run(
			eventsList(
				{
					window: WINDOW,
					columns: columns(
						"current_url",
						"properties.$current_url",
						"groups",
						"properties.$groups",
						"referrer",
						"lib",
						"lib_version",
						"decision_id",
						"person_properties",
						"elements_chain",
						"properties.$elements",
					),
					order: "desc",
					limit: 500,
				},
				local,
			),
		);
		expect(rows.length).toBe(501);
		expect(rows.every((row) => row.c0 === row.c1)).toBe(true);
		expect(rows.every((row) => row.c2 === row.c3)).toBe(true);
		expect(new Set(rows.map((row) => (row.c2 === "{}" ? "none" : "some")))).toEqual(
			new Set(["none", "some"]),
		);
		expect(rows.every((row) => row.c9 === row.c10)).toBe(true);
	});

	it.each([
		["desc", 50],
		["asc", 37],
		["desc", 1],
	] as const)(
		"pages a window %s, %d at a time, every event once and in order",
		async (order, limit) => {
			const within = fixture.events.filter(
				(e) => e.timestamp >= FIXTURE_FROM && e.timestamp < FIXTURE_TO,
			);
			// Paging by one is slow: a day of it.
			const window =
				limit === 1 ? { from: WINDOW.from, to: new Date(FIXTURE_FROM + 86_400_000) } : WINDOW;
			const want = ordered(
				within.filter((e) => e.timestamp < window.to.getTime()),
				order,
			);
			const got = (
				await pages({ window, columns: columns("uuid", "timestamp"), order, limit })
			).flat();
			expect(once(got.map(keyOf))).toEqual(want);
			expect(got.every((row) => row.c0 === row.__id)).toBe(true);
		},
		120_000,
	);

	it("finds one person's events under every id they carry, and filters, names and a distinct id", async () => {
		// One who identified, with clicks or signups whose browser was kept.
		const identified = [...fixture.overrides.values()].find((key) =>
			fixture.events.some(
				(e) =>
					personOf(fixture, e) === key &&
					(e.event === "click" || e.event === "signup") &&
					e.browser !== null &&
					e.timestamp >= FIXTURE_FROM &&
					e.timestamp < FIXTURE_TO,
			),
		) as string;
		const theirs = fixture.events.filter(
			(e) =>
				personOf(fixture, e) === identified &&
				e.timestamp >= FIXTURE_FROM &&
				e.timestamp < FIXTURE_TO,
		);
		// Some under the anonymous key the override re-points.
		expect(theirs.some((e) => e.person_key !== identified)).toBe(true);
		const got = (
			await pages({
				window: WINDOW,
				person_key: identified,
				columns: columns("person_id"),
				order: "desc",
				limit: 20,
			})
		).flat();
		expect(once(got.map(keyOf))).toEqual(ordered(theirs, "desc"));
		// The person each belongs to now, not the one stamped.
		expect(new Set(got.map((row) => row.c0))).toEqual(new Set([`p-${identified}`]));

		const clicks = (
			await pages({
				window: WINDOW,
				events: ["click", "signup"],
				distinct_id: `d-${identified}`,
				filters: { type: "event", key: "$browser", operator: "is_set" },
				columns: columns("event", "properties.$browser", "person.properties.plan", "$session_id"),
				order: "asc",
				limit: 5,
			})
		).flat();
		const want = theirs.filter(
			(e) =>
				(e.event === "click" || e.event === "signup") &&
				e.person_key === identified &&
				e.browser !== null,
		);
		// Not vacuously: they have such events.
		expect(want.length).toBeGreaterThan(0);
		expect(once(clicks.map(keyOf))).toEqual(ordered(want, "asc"));
		for (const row of clicks) {
			const e = want.find((w) => key(w) === keyOf(row)) as FixtureEvent;
			expect([row.c0, row.c1, row.c2, row.c3]).toEqual([
				e.event,
				e.browser,
				(e.person_properties.plan as string | undefined) ?? null,
				e.session_id,
			]);
		}
	});

	/** Every person now: each id's latest version, left out if merged away. */
	function peopleNow() {
		const latest = new Map<string, Fixture["persons"][number]>();
		for (const person of fixture.persons) {
			const known = latest.get(person.id);
			if (!known || person.version > known.version) latest.set(person.id, person);
		}
		return [...latest.values()].filter((person) => !person.is_deleted);
	}

	async function allPeople(list: Omit<PersonsList, "after">) {
		expect(checkDialect(personsList(list, { project: "test" }).sql)).toEqual([]);
		const out: Array<Record<string, unknown>> = [];
		let after: PersonAfter | undefined;
		for (;;) {
			const { rows } = await engine.run(
				personsList({ ...list, ...(after ? { after } : {}) }, local),
			);
			out.push(...rows.slice(0, list.limit));
			if (rows.length <= list.limit) return out;
			const last = out.at(-1) as Record<string, unknown>;
			const at = last[list.order];
			after = { at: at === null ? null : ms(at), id: String(last.id) };
		}
	}

	const newest =
		(order: "created_at" | "last_seen_at") =>
		(a: Fixture["persons"][number], b: Fixture["persons"][number]) => {
			const x = a[order];
			const y = b[order];
			if (x === y) return a.id < b.id ? 1 : -1;
			if (x === null) return 1;
			if (y === null) return -1;
			return y - x;
		};

	it.each(["created_at", "last_seen_at"] as const)(
		"pages people newest first by %s, as they are now",
		async (order) => {
			const got = await allPeople({ order, limit: 7 });
			expect(got.map((row) => row.id)).toEqual(
				peopleNow()
					.sort(newest(order))
					.map((p) => p.id),
			);
			const first = got[0] as Record<string, unknown>;
			const person = peopleNow().find((p) => p.id === first.id) as Fixture["persons"][number];
			expect(JSON.parse(String(first.properties))).toEqual(person.properties);
			expect(first.is_identified).toBe(true);
		},
	);

	it("lists a cohort's people, and their events", async () => {
		const plan = {
			conditions: {
				any: [
					{
						person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
						negated: false,
					},
					{
						behaviour: {
							kind: "performed",
							event: "purchase",
							window: WINDOW,
							count: { operator: "gte", value: 5 },
						},
						negated: false,
					},
				],
			},
		} as CohortPlan;
		const members = cohortMembers(fixture, plan);
		const people = await allPeople({
			order: "created_at",
			limit: 9,
			filters: { type: "cohort", not_in: false, plan },
		});
		expect(people.map((row) => row.id).sort()).toEqual(
			peopleNow()
				.filter((p) => members.has(p.key))
				.map((p) => p.id)
				.sort(),
		);
		const outside = await allPeople({
			order: "last_seen_at",
			limit: 9,
			filters: { type: "cohort", not_in: true, plan },
		});
		expect(people.length + outside.length).toBe(peopleNow().length);

		const events = (
			await pages({
				window: WINDOW,
				columns: columns("event"),
				order: "desc",
				limit: 60,
				filters: { type: "cohort", not_in: false, plan },
			})
		).flat();
		const want = fixture.events.filter(
			(e) =>
				e.timestamp >= FIXTURE_FROM &&
				e.timestamp < FIXTURE_TO &&
				members.has(personOf(fixture, e)),
		);
		expect(once(events.map(keyOf))).toEqual(ordered(want, "desc"));
	});

	it("finds people by their properties now, by text in an email or a name, by id, and by a window", async () => {
		const pro = await allPeople({
			order: "created_at",
			limit: 10,
			filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
		});
		expect(pro.map((row) => row.id).sort()).toEqual(
			peopleNow()
				.filter((p) => p.properties.plan === "pro")
				.map((p) => p.id)
				.sort(),
		);
		const u1 = await allPeople({ order: "created_at", limit: 50, search: "U1" });
		expect(u1.map((row) => row.id).sort()).toEqual(
			peopleNow()
				.filter((p) => String(p.properties.email).includes("u1"))
				.map((p) => p.id)
				.sort(),
		);
		const named = await allPeople({ order: "created_at", limit: 50, search: "person 3" });
		expect(named.map((row) => row.id).sort()).toEqual(
			peopleNow()
				.filter(
					(p) =>
						String(p.properties.name ?? "")
							.toLowerCase()
							.includes("person 3") || p.id === "person 3",
				)
				.map((p) => p.id)
				.sort(),
		);
		expect(
			(await allPeople({ order: "created_at", limit: 5, search: "person-4" })).map((row) => row.id),
		).toEqual(peopleNow().some((p) => p.id === "person-4") ? ["person-4"] : []);

		const day = {
			from: new Date(FIXTURE_FROM + 5 * 86_400_000),
			to: new Date(FIXTURE_FROM + 6 * 86_400_000),
		};
		const active = new Set(
			fixture.events
				.filter((e) => e.timestamp >= day.from.getTime() && e.timestamp < day.to.getTime())
				.map((e) => personOf(fixture, e)),
		);
		const seen = await allPeople({ order: "created_at", limit: 50, window: day });
		expect(seen.map((row) => row.id).sort()).toEqual(
			peopleNow()
				.filter((p) => active.has(p.key))
				.map((p) => p.id)
				.sort(),
		);
	});
});
