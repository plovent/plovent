/**
 * People as the API shows them one at a time (API.md §7.1–7.2): from the
 * objects that hold them, so as they are this second, with every distinct id
 * that is theirs, and without reading a table.
 */

import { personIdFor } from "@plovent/ingest";
import type { TallyCounts, TallyState } from "@plovent/schema";
import type { TallyDeltaInput, TallyResult } from "./core.ts";
import type { PersonDO } from "./do.ts";
import { personCell } from "./pool.ts";
import { resolvePerson } from "./erase.ts";

export interface PersonView {
	id: string;
	distinct_ids: string[];
	properties: Record<string, unknown>;
	/** Epoch ms. */
	created_at: number;
	is_identified: boolean;
	/** The hour of their latest event, epoch ms; null before one moved them. */
	last_seen_at: number | null;
	/** The static cohorts they were added to, by id (FLAGS.md §5). */
	static_cohorts: number[];
	/**
	 * The tallies of their events, by key, for realtime cohorts in flags
	 * (FLAGS.md §5): each its incarnations, newest first.
	 */
	tallies: Record<string, TallyState[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A merge chain longer than this is not a merge chain. */
const MAX_HOPS = 16;

/** Whether an id could be a person's: a cell can be asked only by one. */
export function isPersonId(id: string): boolean {
	return UUID.test(id);
}

/** The person a distinct id belongs to now, merges followed; null for one with none. */
export async function personByDistinctId(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	distinctId: string,
): Promise<PersonView | null> {
	const home = await personIdFor(projectId, distinctId);
	const personId = await resolvePerson(namespace, projectId, home, distinctId);
	return personId ? personById(namespace, personId, projectId) : null;
}

/**
 * A project's person by id. One merged away answers the person it was
 * merged into; null for none, and so for another project's, whose cells are
 * in its own pools (API.md §3.2).
 */
export async function personById(
	namespace: DurableObjectNamespace<PersonDO>,
	personId: string,
	projectId: string,
): Promise<PersonView | null> {
	if (!isPersonId(personId)) return null;
	let id = personId;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const cell = personCell(namespace, projectId, id);
		const read = await cell.read();
		if (read.kind === "missing") return null;
		if (read.kind === "merged") {
			id = read.merged_into;
			continue;
		}
		const person = (await cell.describe()).person;
		if (!person) return null;
		return {
			id,
			distinct_ids: person.distinct_ids,
			properties: JSON.parse(person.properties_json) as Record<string, unknown>,
			created_at: person.created_at,
			is_identified: person.is_identified,
			last_seen_at: person.last_seen_at,
			static_cohorts: person.static_cohorts,
			tallies: person.tallies,
		};
	}
	throw new Error(`merge chain from a person is longer than ${MAX_HOPS}`);
}

/**
 * Adds a project's person to a static cohort, or takes them out, on whoever
 * they are now: a person merged away is changed on their survivor. The id
 * changed, or null for no such person, another project's included.
 */
export async function setCohortMembership(
	namespace: DurableObjectNamespace<PersonDO>,
	personId: string,
	cohortId: number,
	member: boolean,
	projectId: string,
): Promise<string | null> {
	if (!isPersonId(personId)) return null;
	let id = personId;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const result = await personCell(namespace, projectId, id).cohortMembership(cohortId, member);
		if (result.kind === "missing") return null;
		if (result.kind === "merged") {
			id = result.merged_into;
			continue;
		}
		return id;
	}
	throw new Error(`merge chain from a person is longer than ${MAX_HOPS}`);
}

/**
 * Live counts of a person's events folded into their tallies, on whoever
 * they are now: a person merged away is counted on their survivor. False
 * for no such person, whose events no tally counts.
 */
export async function observeTallies(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	personId: string,
	deltas: readonly TallyDeltaInput[],
): Promise<boolean> {
	const json = JSON.stringify(deltas);
	return following(personId, (id) => personCell(namespace, projectId, id).observeTallies(json));
}

/**
 * A tally's seed folded into the person the events table put its events on,
 * or whoever they were merged into since; the fold keeps whose it was, so it
 * is done once. False for no such person.
 */
export async function seedTally(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	personId: string,
	key: string,
	since: number,
	counts: TallyCounts,
): Promise<boolean> {
	const json = JSON.stringify(counts);
	return following(personId, (id) =>
		personCell(namespace, projectId, id).seedTally(key, since, json, personId),
	);
}

/** A call on a person's cell, following their merges; false when there is nobody. */
async function following(
	personId: string,
	call: (id: string) => Promise<TallyResult>,
): Promise<boolean> {
	if (!isPersonId(personId)) return false;
	let id = personId;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const result = await call(id);
		if (result.kind === "missing") return false;
		if (result.kind === "person") return true;
		id = result.merged_into;
	}
	throw new Error(`merge chain from a person is longer than ${MAX_HOPS}`);
}
