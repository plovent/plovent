/**
 * The definitions server SDKs poll to evaluate flags themselves,
 * `GET /flags/definitions` (FLAGS.md §5). Two feeds:
 * - **With `v=2`, the contract's feed** (`schemas/definitions_v2.schema.json`,
 *   the "future definitions route" in PostHog's own notes): every flag not
 *   deleted, inactive ones too, each with its whole config, seeds included,
 *   since a local evaluator cannot assign without them. `cohorts` is
 *   PostHog's map (`local_evaluation.py`): each dynamic cohort the flags
 *   name, directly or through another cohort, by id, as its group of
 *   conditions. A static cohort is left out, as PostHog leaves it out: an
 *   SDK cannot know who was added, so it asks `/flags`. `group_type_mapping`
 *   names each group type by its index, which a group flag names.
 * - **Without a version, PostHog's feed as every current SDK reads it**
 *   (`local_evaluation.py`), which holds Rules v1 flags only: PostHog leaves
 *   out every other flag and whatever depends on one (PostHog#104948). Here
 *   there are no Rules v1 flags, so it is empty, and each SDK asks `/flags`
 *   for every flag. A Rules v2 flag in it would be read wrongly: posthog-node
 *   evaluates `filters.groups`, which a v2 config has none of, as false.
 */

import { cohortReferences } from "./cohorts.ts";
import { cohortsOf, hasExperiment } from "./config.ts";
import type { StoredCohort, StoredFlag } from "./store.ts";
import type { CohortGroup, Config } from "./types.ts";

export interface DefinitionsEntry {
	id: number;
	key: string;
	active: boolean;
	filters: Config;
	version: number;
	deleted: false;
	name: string;
	evaluation_runtime: StoredFlag["evaluation_runtime"];
	evaluation_contexts: string[];
	has_experiment: boolean;
}

export interface DefinitionsFeed<Entry> {
	flags: Entry[];
	group_type_mapping: Record<string, string>;
	cohorts: Record<string, unknown>;
	minimal_flag_called_events: boolean;
	/** 2: `exact` compares values, not truthiness (FLAGS.md §2). */
	property_matching_version: 2;
}

const EMPTY = {
	group_type_mapping: {},
	cohorts: {},
	minimal_flag_called_events: false,
	property_matching_version: 2,
} as const;

/**
 * The feed for an SDK that names no version: PostHog's, with no Rules v1
 * flags in it, and so nothing else: it never changes, which its ETag says.
 */
export function legacyFeed(): DefinitionsFeed<never> {
	return { flags: [], ...EMPTY };
}

/** Each dynamic cohort the flags name, and each one those name, by id. */
function cohortMap(
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
): Record<string, CohortGroup> {
	const byId = new Map(cohorts.map((cohort) => [cohort.id, cohort]));
	const map: Record<string, CohortGroup> = {};
	const pending = flags.flatMap((flag) => cohortsOf(flag.filters));
	const seen = new Set<number>();
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (seen.has(id)) continue;
		seen.add(id);
		const cohort = byId.get(id);
		if (!cohort || cohort.is_static || !cohort.filters) continue;
		map[String(id)] = cohort.filters.properties;
		pending.push(...cohortReferences(cohort));
	}
	return map;
}

/** The contract's `v=2` feed. */
export function definitionsFeed(
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
	groupTypes: Record<string, string>,
): DefinitionsFeed<DefinitionsEntry> {
	const live = flags.filter((flag) => !flag.deleted);
	return {
		flags: live.map((flag) => ({
			id: flag.id,
			key: flag.key,
			active: flag.active,
			filters: flag.filters,
			version: flag.version,
			deleted: false,
			name: flag.name,
			evaluation_runtime: flag.evaluation_runtime,
			evaluation_contexts: flag.evaluation_contexts,
			has_experiment: hasExperiment(flag.filters),
		})),
		...EMPTY,
		cohorts: cohortMap(live, cohorts),
		group_type_mapping: groupTypes,
	};
}
