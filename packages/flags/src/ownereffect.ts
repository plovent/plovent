/**
 * What a write through something that owns flags, or a cohort's change,
 * does to whom flags reach (API.md §5.45): the agent policy's measure of a
 * limited credential's write to a survey, an early access feature or a
 * cohort, as `rolloutRule` and `flagExposure` are a flag's.
 *
 * - **A survey's audience** is whom its targeting flag reaches, or everyone
 *   where it has none, less those its linked flag leaves out and those its
 *   own flag does: who answered or dismissed it. It reaches no one unless it
 *   runs.
 * - **An early access feature's** is whom its flag reaches.
 * - **A cohort's** is the running flags' that read it, directly or through
 *   another cohort.
 *
 * A widening by rules' shares alone, on the same flag and its same rules,
 * can be measured, rung by rung; any other cannot.
 */

import { type Exposure, flagExposure } from "./activity.ts";
import { cohortReferences } from "./cohorts.ts";
import { canonical } from "./experimentquestions.ts";
import { enrolls } from "./features.ts";
import type { StoredCohort, StoredFlag } from "./store.ts";
import { type StoredSurvey, type SurveyFlagRole, surveyRunning } from "./surveys.ts";
import type { Rule } from "./types.ts";

/** A name a person gave, quoted where words are written around it: it may hold spaces, and end as a word would. */
const named = (name: string): string => JSON.stringify(name);

/** A flag as whom it reaches is read from: on or off, and its rules. */
export type FlagShape = Pick<StoredFlag, "active" | "filters">;

/** One rule's share rising, by its place in the flag: what a rung measures. */
export interface ShareRise {
	rule: number;
	from: number;
	to: number;
}

/** What a write does to whom something reaches. */
export interface OwnerEffect {
	exposure: Exposure;
	/** The flag a widening is of, where it is kept now: what its dwell and guardrails are read for. */
	flag: { id: number; key: string } | null;
	/**
	 * Where a widening is rules' shares alone rising, each one; a launch of a
	 * flag of shares alone rises from nothing. Null where it is any other.
	 */
	shares: ShareRise[] | null;
	/** The widening, in words: what it does, for a refusal or a request to say. */
	why: string | null;
}

/** A flag a write makes, changes or deletes, as planned. */
export type PlannedFlag =
	| { op: "create"; role: SurveyFlagRole; key: string; after: FlagShape }
	| { op: "update"; id: number; key: string; before: FlagShape; after: FlagShape }
	| { op: "delete"; id: number; key: string; before: FlagShape };

/** A write through something that owns flags, asked of the store to plan and not to make. */
export type OwnerCall =
	| { op: "create_survey"; fields: unknown; by: string; now: number }
	| { op: "update_survey"; id: string; fields: unknown; by: string; now: number }
	| { op: "survey_lifecycle"; id: string; change: "launch" | "stop"; now: number }
	| { op: "create_feature"; fields: unknown; by: string; now: number }
	| { op: "update_feature"; id: string; fields: unknown; by: string; now: number };

/**
 * What a planned write would do; null where there is no such survey or
 * feature; its refusal where the write would be refused, which the write
 * itself answers.
 */
export type OwnerEffectAnswer = OwnerEffect | { refused: unknown } | null;

export const NO_EFFECT: OwnerEffect = { exposure: "none", flag: null, shares: null, why: null };

/** A rule's share of those it targets: a targeted release all of them, a paused experiment none. */
function shareOf(rule: Rule): number {
	if (rule.rule_type === "targeted_release") return 100;
	if (rule.rule_type === "experiment" && rule.paused) return 0;
	return typeof rule.rollout_percentage === "number" ? rule.rollout_percentage : 100;
}

/** A rule but what a rung changes and what each write gives it afresh: its id and its seed. */
function bare(rule: Rule): string {
	const {
		id: _id,
		seed: _seed,
		rollout_percentage: _share,
		...rest
	} = rule as Rule & {
		id?: unknown;
		seed?: unknown;
		rollout_percentage?: unknown;
	};
	return canonical(rest);
}

/**
 * Each rule whose share rose, where a flag's rules are those it had but for
 * their shares, place by place; null where they are not.
 */
export function shareRises(before: FlagShape, after: FlagShape): ShareRise[] | null {
	const was = before.filters.rules;
	const is = after.filters.rules;
	if (was.length !== is.length) return null;
	const rises: ShareRise[] = [];
	for (const [i, rule] of is.entries()) {
		const then = was[i] as Rule;
		if (bare(then) !== bare(rule)) return null;
		const from = before.active ? shareOf(then) : 0;
		const to = after.active ? shareOf(rule) : 0;
		if (to > from) rises.push({ rule: i, from, to });
	}
	return rises;
}

/** A flag whose every rule is a rollout's share: one a launch climbs to from nothing. */
const onlyShares = (flag: FlagShape) =>
	flag.filters.rules.length > 0 &&
	flag.filters.rules.every((rule) => rule.rule_type === "percentage_rollout");

/** A flag as one side of a write has it: its id, null where the write makes it. */
export interface FlagSide {
	id: number | null;
	key: string;
	shape: FlagShape;
}

/**
 * What a survey's write does to its audience: `before` null for a new one,
 * `flags` the project's as kept now, `planned` its flags' writes.
 */
export function surveyEffect(
	before: StoredSurvey | null,
	after: StoredSurvey,
	flags: ReadonlyMap<number, StoredFlag>,
	planned: readonly PlannedFlag[],
): OwnerEffect {
	const changed = new Map<number, FlagShape>();
	const deleted = new Set<number>();
	const made = new Map<SurveyFlagRole, Extract<PlannedFlag, { op: "create" }>>();
	for (const write of planned) {
		if (write.op === "create") made.set(write.role, write);
		else if (write.op === "update") changed.set(write.id, write.after);
		else deleted.add(write.id);
	}
	const kept = (id: number | null): FlagSide | null => {
		const flag = id === null ? undefined : flags.get(id);
		return flag ? { id: flag.id, key: flag.key, shape: flag } : null;
	};
	const later = (id: number | null, role: SurveyFlagRole): FlagSide | null => {
		const created = made.get(role);
		if (created) return { id: null, key: created.key, shape: created.after };
		if (id === null || deleted.has(id)) return null;
		const flag = flags.get(id);
		return flag ? { id: flag.id, key: flag.key, shape: changed.get(flag.id) ?? flag } : null;
	};
	const ofFlag = (side: FlagSide | null) =>
		side && side.id !== null ? { id: side.id, key: side.key } : null;
	if (!surveyRunning(after)) return NO_EFFECT;
	const targetingAfter = later(after.targeting_flag_id, "targeting");
	const internalAfter = later(after.internal_targeting_flag_id, "internal");
	if (!before || !surveyRunning(before)) {
		// A launch: from no one to whom its targeting reaches, or to everyone it is shown to.
		const shares =
			targetingAfter && onlyShares(targetingAfter.shape)
				? targetingAfter.shape.filters.rules.map((rule, i) => ({
						rule: i,
						from: 0,
						to: shareOf(rule),
					}))
				: null;
		return {
			exposure: "increase",
			flag: ofFlag(targetingAfter ?? internalAfter),
			shares,
			why: targetingAfter
				? `launches the survey ${after.name} to whom its targeting flag ${targetingAfter.key} reaches`
				: `launches the survey ${after.name} to everyone it is shown to: it has no targeting`,
		};
	}
	const unmeasured = (side: FlagSide | null, why: string): OwnerEffect => ({
		exposure: "increase",
		flag: ofFlag(side),
		shares: null,
		why,
	});
	const targetingBefore = kept(before.targeting_flag_id);
	if (targetingBefore && !targetingAfter) {
		return unmeasured(
			internalAfter,
			`takes the targeting of the survey ${named(after.name)} away: it is shown to everyone`,
		);
	}
	if (targetingBefore && targetingAfter && targetingBefore.id !== targetingAfter.id) {
		return unmeasured(
			targetingAfter,
			`targets the survey ${named(after.name)} with another flag, ${targetingAfter.key}`,
		);
	}
	if (before.linked_flag_id !== null && after.linked_flag_id !== before.linked_flag_id) {
		return unmeasured(
			targetingAfter ?? internalAfter,
			`unlinks the survey ${named(after.name)} from the flag that limited whom it is shown to`,
		);
	}
	const internalBefore = kept(before.internal_targeting_flag_id);
	if (
		internalBefore &&
		internalAfter &&
		flagExposure(internalBefore.shape, internalAfter.shape) === "increase"
	) {
		return unmeasured(
			internalAfter,
			`shows the survey ${named(after.name)} again to people its own flag left out`,
		);
	}
	if (targetingBefore && targetingAfter) {
		const rises = shareRises(targetingBefore.shape, targetingAfter.shape);
		if (rises) {
			return rises.length > 0
				? {
						exposure: "increase",
						flag: ofFlag(targetingAfter),
						shares: rises,
						why: `rolls the targeting flag ${targetingAfter.key} of the survey ${named(after.name)} out further`,
					}
				: NO_EFFECT;
		}
		if (flagExposure(targetingBefore.shape, targetingAfter.shape) === "increase") {
			return unmeasured(
				targetingAfter,
				`changes whom the targeting flag ${targetingAfter.key} of the survey ${named(after.name)} reaches`,
			);
		}
	}
	return NO_EFFECT;
}

/** What a feature's write does to whom its flag reaches: `before` null where the write makes it. */
export function featureEffect(
	name: string,
	before: FlagSide | null,
	after: FlagSide | null,
): OwnerEffect {
	if (!after) return NO_EFFECT;
	const exposure = flagExposure(before?.shape ?? null, after.shape);
	if (exposure !== "increase") return { ...NO_EFFECT, exposure };
	const flag = after.id === null ? null : { id: after.id, key: after.key };
	const rises = before && before.id === after.id ? shareRises(before.shape, after.shape) : null;
	if (rises && rises.length > 0) {
		return {
			exposure,
			flag,
			shares: rises,
			why: `rolls the flag ${after.key} of the early access feature ${named(name)} out further`,
		};
	}
	const opening = enrolls(after.shape.filters) && !(before && enrolls(before.shape.filters));
	return {
		exposure,
		flag,
		shares: null,
		why: opening
			? `gives the early access feature ${named(name)} to whoever opted in to it, through its flag ${after.key}`
			: `widens whom the flag ${after.key} of the early access feature ${named(name)} reaches`,
	};
}

/**
 * A running flag that reads a cohort, and which way: being in it lets one
 * in (1), keeps one out (-1), or either, as it is read through another
 * cohort or both ways (0).
 */
export interface CohortReader {
	id: number;
	key: string;
	sign: 1 | -1 | 0;
}

/** The running flags that read cohort `id`, directly or through the cohorts that name it. */
export function cohortReaders(
	id: number,
	flags: readonly StoredFlag[],
	cohorts: readonly Pick<StoredCohort, "id" | "filters">[],
): CohortReader[] {
	const through = new Set<number>([id]);
	for (let grew = true; grew;) {
		grew = false;
		for (const cohort of cohorts) {
			if (through.has(cohort.id)) continue;
			if (cohortReferences(cohort).some((named) => through.has(named))) {
				through.add(cohort.id);
				grew = true;
			}
		}
	}
	const readers: CohortReader[] = [];
	for (const flag of flags) {
		if (!flag.active || flag.deleted) continue;
		let sign: 1 | -1 | 0 | null = null;
		for (const rule of flag.filters.rules) {
			for (const predicate of rule.targeting.properties) {
				if (predicate.type !== "cohort" || !through.has(predicate.value)) continue;
				const out =
					(predicate.operator === "not_in") !==
					((predicate as { negation?: unknown }).negation === true);
				const way = predicate.value !== id ? 0 : out ? -1 : 1;
				sign = sign === null || sign === way ? way : 0;
			}
		}
		if (sign !== null) readers.push({ id: flag.id, key: flag.key, sign });
	}
	return readers;
}

/**
 * What a cohort's change does to whom its readers reach: people added let
 * more in where it lets them in, and keep more out where it keeps them out;
 * taken out, the other way. A definition's change may go either way, and no
 * write counts the people: it is taken to widen them.
 */
export function cohortExposure(
	readers: readonly CohortReader[],
	change: "members_added" | "members_removed" | "definition",
): Exposure {
	if (readers.length === 0) return "none";
	if (change === "definition") return "increase";
	const widens = change === "members_added" ? 1 : -1;
	return readers.some((reader) => reader.sign === widens || reader.sign === 0)
		? "increase"
		: "decrease";
}
