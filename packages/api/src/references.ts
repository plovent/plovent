/**
 * What names an action (API.md §5.14, §5.28): `GET /v0/actions/{id}/references`,
 * PostHog's (`products/actions/backend/api/action.py`, `find_action_references`,
 * at `6e7cc9f`), so a client can warn before deleting one, which questions
 * then refuse. Saved insights, from the actions each question named when it
 * was written (the library object's `insight_actions`), then cohorts, from
 * their behavioural conditions, then destinations, from their filters'
 * actions; each kind by id, and none deleted.
 *
 * Where it differs from PostHog's: an insight's behavioural filter naming
 * the action is found too, since deleting the action breaks the insight the
 * same; there is no cap of 50, as a count is uncapped there too; and there
 * is no `url`, there being no app here to link to.
 */

import { actionReferences, type FlagStore } from "@plovent/flags";
import type { LibraryClient } from "@plovent/library";
import type { StoredHogFunction } from "@plovent/destinations";
import { namesAction } from "./hogfunctions.ts";
import { iso } from "./time.ts";

/** One thing naming an action, as PostHog's `ActionReferenceSerializer` gives it, less its `url`. */
export interface Reference {
	type: "insight" | "cohort" | "hog_function";
	/** An insight's short id, a cohort's id, a destination's UUID: text, as PostHog's. */
	id: string;
	name: string;
	created_at: string | null;
	created_by: string | null;
}

async function liveHogFunctions(flags: FlagStore): Promise<StoredHogFunction[]> {
	return ((await flags.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
		(fn) => !fn.deleted,
	);
}

/** Everything naming the action: insights, cohorts, destinations, each by id. */
export async function referencesTo(
	id: number,
	flags: FlagStore,
	library: LibraryClient | undefined,
): Promise<Reference[]> {
	const [insights, listed, fns] = await Promise.all([
		library ? library.insightsNamingAction(id) : [],
		flags.list(),
		liveHogFunctions(flags),
	]);
	return [
		...insights.map((insight): Reference => ({
			type: "insight",
			id: insight.short_id,
			name: insight.name || insight.derived_name || "Unnamed",
			created_at: iso(insight.created_at),
			created_by: insight.created_by,
		})),
		...listed.cohorts
			.filter((cohort) => actionReferences(cohort).includes(id))
			.sort((a, b) => a.id - b.id)
			.map((cohort): Reference => ({
				type: "cohort",
				id: String(cohort.id),
				name: cohort.name || "Unnamed",
				created_at: iso(cohort.created_at),
				created_by: cohort.created_by,
			})),
		...fns
			.filter(namesAction(id))
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.map((fn): Reference => ({
				type: "hog_function",
				id: fn.id,
				name: fn.name || "Unnamed",
				created_at: iso(fn.created_at),
				created_by: fn.created_by,
			})),
	];
}

/**
 * How many things name each action, PostHog's `count_action_references_bulk`:
 * for `GET /v0/actions?include_reference_count`, uncapped.
 */
export async function referenceCounts(
	flags: FlagStore,
	library: LibraryClient | undefined,
): Promise<Map<number, number>> {
	const [insights, listed, fns] = await Promise.all([
		library ? library.actionReferenceCounts() : {},
		flags.list(),
		liveHogFunctions(flags),
	]);
	const counts = new Map<number, number>(
		Object.entries(insights as Record<string, number>).map(([action, n]) => [Number(action), n]),
	);
	const add = (action: number) => counts.set(action, (counts.get(action) ?? 0) + 1);
	for (const cohort of listed.cohorts) for (const action of actionReferences(cohort)) add(action);
	for (const fn of fns) {
		const named = new Set((fn.filters.actions ?? []).map((action) => Number(action.id)));
		for (const action of named) if (Number.isSafeInteger(action)) add(action);
	}
	return counts;
}
