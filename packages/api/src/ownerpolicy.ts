/**
 * The agent policy on the routes that change whom flags reach through what
 * owns them, or reads them (API.md §5.45): web experiments, surveys, early
 * access features and cohorts. A limited credential is held there as it is
 * on the flags' and experiments' own routes, by the same limits, and what
 * they refuse is asked of a person the same way (`approvals.ts`).
 *
 * - **A web experiment** is an experiment (§5.21): made within the makes a
 *   day, its flag enrolling the ladder's first rung; launched as an
 *   experiment is; its split, while it runs, moved into a variant one rung
 *   at a time; never deleted.
 * - **A survey or an early access feature** is judged by what the write
 *   does to whom its flags reach (`ownereffect.ts`): shares rising, rung by
 *   rung, after the dwell; any other widening, such as a launch to everyone
 *   it targets or a feature given to whoever opted in, by a person.
 *   Narrowing, stopping and pausing are never held up.
 * - **A cohort** that a running flag reads, directly or through another
 *   cohort, changes whom the flag reaches by who it holds: no rung measures
 *   that, so a change to its conditions or its people is a person's. One no
 *   running flag reads is anyone's to change.
 */

import {
	cohortReaders,
	type ExperimentRead,
	type OwnerCall,
	ruleOf,
	type StoredFlag,
	type WebExperimentFields,
} from "@plovent/flags";
import { increaseBlockers, quoted, type Refused, unmeasured } from "./agentpolicy.ts";
import {
	admitted,
	experimentGuard,
	Held,
	refusal,
	statsOfExperiment,
	type WritesAsked,
} from "./agentwrites.ts";
import { isLimited } from "./auth.ts";
import { guardrailGate } from "./guardrails.ts";

// ---------------------------------------------------------------------------
// Web experiments: experiments, by their own routes.

/** What the web experiments' routes ask of the policy before they write. */
export interface WebExperimentGuard {
	/** A new one: within the makes a day, its flag enrolling the ladder's first rung. */
	create(fields: WebExperimentFields): Promise<WebExperimentFields>;
	/** A change: its own, and a running one's split widening each variant a rung at most. */
	update(id: number, fields: WebExperimentFields): Promise<void>;
	/** A launch, judged as an experiment's; an end, only for whose it is. */
	lifecycle(id: number, change: "launch" | "end"): Promise<void>;
	/** Never a limited credential's, as an experiment's delete is not. */
	remove(id: number): Promise<void>;
}

export function webExperimentGuard(w: WritesAsked): WebExperimentGuard {
	const experiments = experimentGuard(w);
	const agent = isLimited(w.caller);
	return {
		async create(fields) {
			if (!agent) return fields;
			const { rollout_percentage } = await experiments.create({});
			return rollout_percentage === undefined ? fields : { ...fields, rollout_percentage };
		},
		async update(id, fields) {
			if (!agent) return;
			await experiments.update(id, {});
			if (fields.variants === undefined) return;
			const read = (await w.store.experiments({ op: "get", id })) as ExperimentRead | null;
			if (!read) return;
			const { experiment, flag } = read;
			// Only a running one's split moves people: a draft's or a stopped one's moves no one.
			if (experiment.start_date === null || experiment.end_date !== null || !flag?.active) return;
			const rule = ruleOf(experiment, flag);
			if (!rule) return;
			const shares = new Map(rule.variants.map((variant) => [variant.key, variant.weight]));
			const asked = fields.variants;
			if (asked === null || typeof asked !== "object" || Array.isArray(asked)) return;
			const rising: { key: string; from: number; to: number }[] = [];
			for (const [key, variant] of Object.entries(asked as Record<string, unknown>)) {
				if (key === "control" || variant === null || typeof variant !== "object") continue;
				const to = (variant as { rollout_percentage?: unknown }).rollout_percentage;
				const from = shares.get(key) ?? 0;
				if (typeof to === "number" && to > from) rising.push({ key, from, to });
			}
			if (rising.length === 0) return;
			const settings = await admitted(w);
			const named = `the web experiment ${quoted(experiment.name)}`;
			const held = new Held().add(await guardrailGate(w, "Experiment", String(id), named));
			const stats = await statsOfExperiment(w, read);
			for (const { key, from, to } of rising) {
				held.add(
					increaseBlockers(settings, stats, w.now(), {
						from,
						to,
						ladder: true,
						live: true,
						thing: `the variant ${key} of ${named}`,
					}),
				);
			}
			held.enforce(w.now());
		},
		async lifecycle(id, change) {
			if (!agent) return;
			await experiments.lifecycle(id, { action: change });
		},
		async remove(_id) {
			if (!agent) return;
			throw refusal(
				{
					code: "agent_no_delete",
					status: 403,
					detail:
						"A limited credential never deletes a web experiment, as it never deletes an experiment: one with full access can, or this one can end it.",
				},
				w.now(),
			);
		},
	};
}

// ---------------------------------------------------------------------------
// Surveys and early access features: what the write does to their flags.

/**
 * A write through a survey or an early access feature, by a limited
 * credential: planned by the store and judged by whom it would reach before
 * it is made. A narrowing, or a write that reaches no one more, is not held.
 */
export async function guardOwnerWrite(w: WritesAsked, call: OwnerCall): Promise<void> {
	if (!isLimited(w.caller) || !w.store.ownerEffect) return;
	const effect = await w.store.ownerEffect(call);
	// No such owner, or a write the store refuses: the write itself answers.
	if (!effect || "refused" in effect || effect.exposure !== "increase") return;
	const settings = await admitted(w);
	const thing = effect.flag ? `the flag ${effect.flag.key}` : "its flags";
	const held = new Held();
	if (effect.flag) {
		held.add(await guardrailGate(w, "FeatureFlag", String(effect.flag.id), thing));
	}
	if (!effect.shares) {
		held.add(unmeasured(effect.why ?? "widens whom its flags reach")).enforce(w.now());
		return;
	}
	const stats = await w.store.activity({
		op: "stats",
		scope: "FeatureFlag",
		item_id: effect.flag ? String(effect.flag.id) : "",
		now: w.now(),
	});
	for (const rise of effect.shares) {
		held.add(
			increaseBlockers(settings, stats, w.now(), {
				from: rise.from,
				to: rise.to,
				ladder: true,
				live: true,
				thing,
			}),
		);
	}
	held.enforce(w.now());
}

// ---------------------------------------------------------------------------
// Cohorts: whom the flags reading them reach.

/** A cohort's change, as the policy reads it: its conditions, or its static people. */
export type CohortChange =
	| { kind: "definition" }
	| { kind: "members"; member: boolean; people: number };

/** Whom a flag reaches now, where the deployment counts it: for a request to say. */
async function reachNow(w: WritesAsked, flag: StoredFlag) {
	if (!w.reach) return null;
	const reach = (await w.reach(flag, flag)) as {
		available?: boolean;
		before?: number;
		total?: number;
	};
	return reach.available && typeof reach.before === "number" && typeof reach.total === "number"
		? { reached: reach.before, total: reach.total }
		: null;
}

/** The most flags a cohort's refusal counts the reach of: each count is a question. */
const REACH_COUNTED = 5;

/**
 * A limited credential's change to a cohort a running flag reads, refused
 * for a person to decide, with whom those flags reach now; a change to its
 * name or description, or to a cohort no running flag reads, is let through.
 */
export async function guardCohortChange(
	w: WritesAsked,
	id: number,
	change: CohortChange,
): Promise<void> {
	if (!isLimited(w.caller)) return;
	const listed = await w.store.list();
	const readers = cohortReaders(id, listed.flags, listed.cohorts);
	if (readers.length === 0) return;
	await admitted(w);
	const cohort = listed.cohorts.find((one) => one.id === id);
	const name = cohort && cohort.name !== "" ? quoted(cohort.name) : String(id);
	const flags = new Map(listed.flags.map((flag) => [flag.id, flag]));
	const counted = await Promise.all(
		readers.slice(0, REACH_COUNTED).map(async (reader) => {
			const flag = flags.get(reader.id);
			const reach = flag ? await reachNow(w, flag).catch(() => null) : null;
			return { key: reader.key, ...reach };
		}),
	);
	const reached = counted.flatMap((one) =>
		"reached" in one ? [`${one.key} about ${one.reached} of ${one.total} people`] : [],
	);
	const what =
		change.kind === "definition"
			? `Changing the conditions of the cohort ${name}`
			: `${change.member ? "Adding" : "Taking"} ${change.people} ${change.people === 1 ? "person" : "people"} ${change.member ? "to" : "out of"} the static cohort ${name}`;
	const refused: Refused = {
		code: "agent_cohort_read",
		status: 403,
		detail: `${what} changes whom the running flag${readers.length === 1 ? "" : "s"} ${readers.map((reader) => reader.key).join(", ")} reach, which no rung can measure: one with full access makes it.${reached.length > 0 ? ` They reach now: ${reached.join("; ")}.` : ""}`,
		extra: {
			cohort: id,
			flags: counted,
			...(change.kind === "members" ? { people: change.people } : {}),
		},
	};
	throw refusal(refused, w.now());
}
