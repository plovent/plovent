/**
 * The weights' own fixture (`weights.fixture.ts`): a weighted project and
 * its people copied hold the same events and people, as each question's
 * suite then requires of its answers.
 */

import { describe, expect, it } from "vitest";
import { hasDuckDb } from "./engines.fixture.ts";
import { weight } from "./common.ts";
import { makeFixture } from "./questions.fixture.ts";
import { cloned, finalKey, weighted, weightedAndCloned, WEIGHTS } from "./weights.fixture.ts";

const plan = (sql: string) => ({ sql, reads: [], tables: [], source: "raw" as const });

describe.skipIf(!hasDuckDb())("a weighted project and its people copied", () => {
	const { weighted: w, cloned: c, fixture } = weightedAndCloned();
	const one = async (engine: typeof w, sql: string) => (await engine.run(plan(sql))).rows[0];

	it("weighs people 1, 2 and 3, each person's events alike, anonymous and identified", () => {
		const weights = new Set(fixture.events.map((e) => WEIGHTS(finalKey(fixture, e.person_key))));
		expect([...weights].sort()).toEqual([1, 2, 3]);
		const merged = weighted(fixture).events.filter((e) => fixture.overrides.has(e.person_key));
		expect(merged.length).toBeGreaterThan(0);
		for (const event of merged) {
			expect(event.sample_interval ?? 1).toBe(WEIGHTS(finalKey(fixture, event.person_key)));
		}
	});

	it("holds as many events: each copied as many times as it is weighted", async () => {
		const copies = await one(c, "SELECT count(*) AS n FROM events WHERE project_id = 'test'");
		const weights = await one(
			w,
			`SELECT sum(${weight()}) AS n, count(*) AS rows FROM events WHERE project_id = 'test'`,
		);
		expect(Number(copies?.n)).toBe(Number(weights?.n));
		expect(Number(weights?.rows)).toBe(fixture.events.length);
		expect(Number(copies?.n)).toBeGreaterThan(fixture.events.length);
	});

	it("holds as many people and sessions: each copied, each weighted by its least", async () => {
		const people = `SELECT coalesce(o.person_key, e.person_key) AS person, min(${weight("e")}) AS w
			FROM events AS e LEFT JOIN (
				SELECT from_person_key, arg_max(person_key, version) AS person_key
				FROM person_overrides WHERE project_id = 'test' GROUP BY 1
			) AS o ON o.from_person_key = e.person_key
			WHERE e.project_id = 'test' GROUP BY 1`;
		const copies = await one(c, `SELECT count(*) AS n FROM (${people})`);
		const weights = await one(w, `SELECT sum(w) AS n FROM (${people})`);
		expect(Number(copies?.n)).toBe(Number(weights?.n));
		const sessions = (from: string) =>
			`SELECT ${from} AS n FROM (SELECT session_id, min(${weight()}) AS w FROM events
			 WHERE project_id = 'test' AND session_id IS NOT NULL GROUP BY 1)`;
		expect(Number((await one(c, sessions("count(*)")))?.n)).toBe(
			Number((await one(w, sessions("sum(w)")))?.n),
		);
	});

	it("rolls the copies up as the weights: each day's events and people", async () => {
		const daily = (people: string) =>
			`SELECT sum(events) AS events, ${people} AS people FROM (
				SELECT person_key, sum(events) AS events, min(${weight()}) AS w
				FROM person_event_daily WHERE project_id = 'test' GROUP BY 1)`;
		const copies = await one(c, daily("count(*)"));
		const weights = await one(w, daily("sum(w)"));
		expect(Number(copies?.events)).toBe(Number(weights?.events));
		expect(Number(copies?.people)).toBe(Number(weights?.people));
	});

	it("copies no one whose weight is 1", () => {
		const fixture = makeFixture(3, 10);
		const same = cloned(fixture, () => 1);
		expect(same.events.map((e) => e.event_id)).toEqual(fixture.events.map((e) => e.event_id));
		expect(same.persons).toEqual(fixture.persons);
	});
});
