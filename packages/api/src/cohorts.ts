/**
 * The cohorts a question's `cohort` filters name (API.md §5.2), fetched
 * before it is read: their definitions from the project's flags object, and
 * a static cohort's people, by the keys the tables join on. `filters.ts`
 * turns each into what `@plovent/query` reads, on the question's clock.
 */

import {
	actionReferences,
	type CohortDefinition,
	cohortReferences,
	type FlagStore,
	withActions,
} from "@plovent/flags";
import { personKeyFor } from "@plovent/schema";

/** How many people a static cohort may have, for a question to name it: they are listed in its SQL. */
export const MAX_STATIC_MEMBERS = 10_000;

export interface LoadedCohort {
	definition: CohortDefinition;
	/** A static cohort's people, by key, as added; null for a dynamic one, or one over the limit. */
	members: string[] | null;
	/** Whether a static cohort has more people than a question can name. */
	tooMany: boolean;
}

export type Cohorts = ReadonlyMap<number, LoadedCohort>;

/** Every cohort a question's JSON names in a filter: `{"type": "cohort", "value": id}`. */
export function cohortIdsIn(value: unknown): number[] {
	const ids = new Set<number>();
	const walk = (node: unknown) => {
		if (Array.isArray(node)) {
			node.forEach(walk);
			return;
		}
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (record.type === "cohort" && Number.isSafeInteger(record.value))
			ids.add(record.value as number);
		// A breakdown by cohorts: each it lists.
		if (record.type === "cohort" && Array.isArray(record.cohorts)) {
			for (const id of record.cohorts) if (Number.isSafeInteger(id)) ids.add(id as number);
		}
		for (const child of Object.values(record)) walk(child);
	};
	walk(value);
	return [...ids];
}

/**
 * The cohorts named, and every cohort they name in turn. One that is not
 * there is left out: reading the filter says so, naming where.
 */
export async function loadCohorts(ids: readonly number[], store: FlagStore): Promise<Cohorts> {
	const loaded = new Map<number, LoadedCohort>();
	if (ids.length === 0) return loaded;
	const { cohorts, actions } = await store.list();
	const byId = new Map(cohorts.map((cohort) => [cohort.id, cohort]));
	// Each with the actions it names filled in, and the cohorts those name loaded too.
	const actionsById = new Map(actions.map((action) => [action.id, action]));
	const pending = [...ids];
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (loaded.has(id)) continue;
		const stored = byId.get(id);
		if (!stored) continue;
		const cohort = withActions(stored, actionsById);
		let members: string[] | null = null;
		let tooMany = false;
		if (cohort.is_static) {
			const people = (await store.members(id, null, MAX_STATIC_MEMBERS + 1)) ?? [];
			tooMany = people.length > MAX_STATIC_MEMBERS;
			members = tooMany ? null : people.map(personKeyFor);
		}
		loaded.set(id, { definition: cohort, members, tooMany });
		pending.push(...cohortReferences(cohort));
		for (const action of actionReferences(cohort)) {
			pending.push(...cohortIdsIn(actionsById.get(action)?.steps ?? []));
		}
	}
	return loaded;
}
