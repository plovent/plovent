/**
 * A tally's seed (FLAGS.md §5): once every event ingested before its
 * incarnation is in the events table (`TALLY_SETTLE_MS` after it), those
 * events are read from the table a page of people at a time, and each
 * person's counts are folded into their object. The flags object runs it
 * from its alarm, a few pages a time, and marks the tally ready after the
 * last.
 *
 * A page folds the same way however often it is run: a person's object
 * folds a seed once for each person it was worked out for. So a page cut
 * short by a failure is simply run again.
 */

import {
	type CohortTables,
	type QueryEngine,
	readSeedPage,
	type SeededPerson,
	tallySeedSql,
} from "@plovent/query";
import { TALLY_HORIZON_DAYS, type TallyCounts } from "@plovent/schema";
import type { StoredTally } from "./behaviour.ts";

/** What seeding needs from the deployment. */
export interface Seeding {
	engine: QueryEngine;
	tables: CohortTables;
	/**
	 * Folds one person's seed into their object, following merges to whoever
	 * they are now; nothing for a person with no object.
	 */
	fold(personId: string, key: string, since: number, counts: TallyCounts): Promise<void>;
}

/** Rows a page asks for: more than the most one person's trail has, its days and the rest. */
export const SEED_ROWS = 1000;

/** People a page folds at most: each is a call to their object. */
export const SEED_PEOPLE = 250;

/** Calls to people's objects in flight at once. */
const FOLDING = 16;

const DAY_MS = 86_400_000;

/**
 * One page of a tally's seed, from the person after `after`: the people it
 * folded, and the person the next page starts after, or null when it was
 * the last.
 */
export async function seedPage(
	tally: Pick<StoredTally, "key" | "spec" | "since">,
	after: string | null,
	seeding: Seeding,
): Promise<{ after: string | null; people: number }> {
	const window = { before: tally.since, horizon: tally.since - (TALLY_HORIZON_DAYS + 1) * DAY_MS };
	const sql = tallySeedSql(tally.spec, window, { after, limit: SEED_ROWS }, seeding.tables);
	const { rows } = await seeding.engine.run({ sql, reads: [], tables: [], source: "raw" });
	const page = readSeedPage(tally.spec, rows, SEED_ROWS);
	const people = page.people.slice(0, SEED_PEOPLE);
	await inFlight(people, (person) =>
		seeding.fold(person.person, tally.key, tally.since, person.counts),
	);
	const last = people[people.length - 1];
	const done = page.after === null && people.length === page.people.length;
	return { after: done ? null : (last?.person ?? page.after), people: people.length };
}

async function inFlight(
	people: readonly SeededPerson[],
	fold: (person: SeededPerson) => Promise<void>,
): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(FOLDING, people.length) }, async () => {
		for (let person = people[next++]; person; person = people[next++]) await fold(person);
	});
	await Promise.all(workers);
}
