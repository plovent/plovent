/**
 * A bandit's part in an experiment's writes (API.md §5.59), after the write
 * is planned (`experiments.ts`): its settings checked against the variants
 * its rule ends up with, a draft's only; its opening version written as it
 * launches, to its rule and its snapshot; its versions dropped by a reset;
 * its updates stopped by an end.
 */

import {
	BANDIT,
	type BanditDoc,
	banditDocOf,
	banditMetricProblem,
	openingWeights,
} from "./bandit.ts";
import { contextualMetricProblem, contextualOf } from "./contextual.ts";
import { resolvedMetrics } from "./experimentquestions.ts";
import { openedOptimizer, optimizerOf } from "./optimizer.ts";
import {
	baselineKeyOf,
	type ExperimentContext,
	type ExperimentFields,
	type ExperimentPlan,
	type ExperimentRefusal,
	isLaunched,
	type Lifecycle,
	ruleOf,
	type StoredExperiment,
} from "./experiments.ts";
import type { StoredFlag } from "./store.ts";
import type { Config, Experiment as ExperimentRule } from "./types.ts";

type Planned = { plan: ExperimentPlan } | { refused: ExperimentRefusal };

const refused = (attr: string, detail: string): Planned => ({
	refused: { status: 400, problems: [{ code: "invalid", attr, detail }] },
});

/**
 * Triage's prior (D2) in its metric's direction: triage's lift is toward
 * better, a bandit's prior's toward more of its metric (`ArmPrior`), so it
 * is turned where the first primary metric's goal is to decrease.
 */
export function directedPrior<T extends { lift: number }>(
	prior: T,
	experiment: Pick<StoredExperiment, "metrics" | "metrics_secondary" | "saved_metrics">,
	ctx: Pick<ExperimentContext, "savedMetrics">,
): T {
	const primary = resolvedMetrics(experiment, ctx.savedMetrics).find(
		(metric) => metric.role === "primary",
	);
	return primary?.goal === "decrease" && prior.lift !== 0 ? { ...prior, lift: -prior.lift } : prior;
}

/** A lifecycle change with an entering arm's triage prior in its metric's direction (`directedPrior`). */
export function directedLifecycle(
	change: Lifecycle,
	experiment: StoredExperiment,
	ctx: Pick<ExperimentContext, "savedMetrics">,
): Lifecycle {
	if (change.action !== "add_arm" || !change.prior) return change;
	return { ...change, prior: directedPrior(change.prior, experiment, ctx) };
}

/** The flag an experiment reads as its plan leaves it: its write's filters over the flag's. */
function flagAfter(plan: ExperimentPlan, ctx: ExperimentContext): StoredFlag | undefined {
	const { experiment } = plan;
	const existing =
		experiment.feature_flag_id === null
			? undefined
			: ctx.flags.find((flag) => flag.id === experiment.feature_flag_id);
	for (const write of plan.flags) {
		if (write.op === "create" && write.fields.filters) {
			return {
				id: -1,
				key: write.key,
				filters: write.fields.filters as Config,
				active: write.fields.active ?? false,
				version: 0,
			} as unknown as StoredFlag;
		}
		if (write.op === "update" && existing && write.id === existing.id && write.fields.filters) {
			return { ...existing, filters: write.fields.filters as Config };
		}
	}
	return existing;
}

/** The plan with its flag write's rule split as `weights`: an update added where it wrote none. */
function splitWritten(
	plan: ExperimentPlan,
	flag: StoredFlag,
	rule: ExperimentRule,
	weights: readonly number[],
): ExperimentPlan {
	const filters: Config = {
		...flag.filters,
		rules: flag.filters.rules.map((one) =>
			one === rule
				? {
						...rule,
						variants: rule.variants.map((variant, i) => ({
							...variant,
							weight: weights[i] as number,
						})),
					}
				: one,
		),
	};
	const written = plan.flags.some(
		(write) =>
			(write.op === "create" && write.fields.filters) ||
			(write.op === "update" && write.id === flag.id && write.fields.filters),
	);
	const flags = written
		? plan.flags.map((write) =>
				(write.op === "create" && write.fields.filters) ||
				(write.op === "update" && write.id === flag.id && write.fields.filters)
					? { ...write, fields: { ...write.fields, filters } }
					: write,
			)
		: [...plan.flags, { op: "update" as const, id: flag.id, fields: { filters } }];
	return { ...plan, flags };
}

/**
 * A planned write with the bandit's part: `fields.bandit` set, checked or
 * taken off (a draft's only); its opening version written where the write
 * launches it; its versions dropped by a reset; its updates stopped by an
 * end or a ship.
 */
export function withBandit(
	planned: Planned,
	current: StoredExperiment | null,
	fields: ExperimentFields | null,
	ctx: ExperimentContext,
	triage?: Readonly<Record<string, { lift: number; n: number }>>,
): Planned {
	if ("refused" in planned) return planned;
	let plan = planned.plan;
	const experiment = plan.experiment;
	const flag = flagAfter(plan, ctx);
	const rule = ruleOf(experiment, flag);
	const keys = rule?.variants.map((variant) => variant.key) ?? [];
	const control = baselineKeyOf(experiment.baseline, keys);
	if (fields?.bandit !== undefined) {
		const sent = fields.bandit;
		const pausing =
			sent !== null &&
			Object.keys(sent).length === 1 &&
			typeof (sent as { paused?: unknown }).paused === "boolean";
		if (current && isLaunched(current)) {
			// Once launched, a person may only stop it adapting, or let it go on.
			if (!pausing || !experiment.bandit) {
				return refused(
					"bandit",
					experiment.bandit
						? 'Once launched, only `{"paused": true}` or `false` changes a bandit: its settings are a draft\'s.'
						: "A bandit is set while a draft: reset it to a draft first.",
				);
			}
			if (experiment.end_date !== null) return refused("bandit", "It has ended: nothing adapts.");
			experiment.bandit = { ...experiment.bandit, paused: (sent as { paused: boolean }).paused };
			return { plan };
		}
		if (sent === null) delete experiment.bandit;
		else {
			if (experiment.external) {
				return refused("bandit", "A bandit moves its flag's split: not another service's flag.");
			}
			if (experiment.type === "web") {
				return refused("bandit", "A web experiment's split is posthog-js's: it is no bandit.");
			}
			if (flag?.filters.aggregation_group_type_index !== undefined) {
				return refused("bandit", "A bandit splits visitors: not a group experiment.");
			}
			const doc = banditDocOf(sent, keys, control, experiment.bandit);
			if ("attr" in doc) return refused(doc.attr, doc.detail);
			// An optimizer replaces its arms with proposed slot variants (E2): a slot experiment's alone.
			const asked = (sent as { optimizer?: unknown }).optimizer;
			if (asked === null) delete doc.doc.optimizer;
			else if (asked !== undefined) {
				if (experiment.type !== "slot") {
					return refused(
						"bandit.optimizer",
						"An optimizer's new arms are proposed slot variants: a slot experiment's alone.",
					);
				}
				const optimizer = optimizerOf(asked, keys, control, doc.doc.optimizer);
				if ("attr" in optimizer) return refused(optimizer.attr, optimizer.detail);
				doc.doc.optimizer = optimizer.doc;
			}
			// A contextual policy scores whom it may by their request (E3): over fixed arms alone.
			const contextual = (sent as { contextual?: unknown }).contextual;
			if (contextual === null) delete doc.doc.contextual;
			else if (contextual !== undefined) {
				const policy = contextualOf(contextual, doc.doc.contextual);
				if ("attr" in policy) return refused(policy.attr, policy.detail);
				doc.doc.contextual = policy.doc;
			}
			if (doc.doc.contextual && doc.doc.optimizer) {
				return refused(
					"bandit.contextual",
					"A contextual policy learns each arm over its whole lookback: not with an optimizer, whose arms come and go.",
				);
			}
			if (doc.doc.contextual && (experiment.exposure || experiment.activation)) {
				return refused(
					"bandit.contextual",
					"A contextual policy reads its flag's own calls, which log each one's context: not a custom exposure or an activation.",
				);
			}
			experiment.bandit = doc.doc;
		}
	}
	const bandit = experiment.bandit;
	if (!bandit) return { plan };
	if (bandit.optimizer && !(current && isLaunched(current))) {
		// A draft's variants, however they changed, held to its arms' most, and as it launches.
		const again = optimizerOf({}, keys, control, bandit.optimizer);
		if ("attr" in again) return refused(again.attr, again.detail);
	}
	const launching = !(current && isLaunched(current)) && isLaunched(experiment);
	if (current && isLaunched(current) && !isLaunched(experiment)) {
		// A reset: a draft again, its versions of the run gone, an optimizer's arms with them.
		experiment.bandit = {
			...bandit,
			versions: [],
			next_at: null,
			last: null,
			...(bandit.optimizer
				? { optimizer: { ...bandit.optimizer, arms: [], last_added_at: null } }
				: {}),
			...(bandit.contextual
				? { contextual: { ...bandit.contextual, versions: [], version_count: 0, last: null } }
				: {}),
		};
		return { plan };
	}
	if (experiment.end_date !== null) {
		experiment.bandit = { ...bandit, next_at: null };
		return { plan };
	}
	if (!launching) return { plan };
	if (!flag || !rule) return { plan };
	if (flag.filters.aggregation_group_type_index !== undefined) {
		return refused("bandit", "A bandit splits visitors: not a group experiment.");
	}
	const primary = resolvedMetrics(experiment, ctx.savedMetrics).find(
		(metric) => metric.role === "primary",
	);
	const problem = banditMetricProblem(primary?.metric);
	if (problem) return refused("metrics", problem);
	const learned = bandit.contextual ? contextualMetricProblem(primary?.metric) : null;
	if (learned) return refused("metrics", learned);
	if (bandit.contextual && (experiment.exposure || experiment.activation)) {
		return refused(
			"bandit.contextual",
			"A contextual policy reads its flag's own calls, which log each one's context: not a custom exposure or an activation.",
		);
	}
	// Triage's priors where it gave one and the bandit was given none for that variant (D2), in
	// its metric's direction.
	const triaged = Object.entries(triage ?? {})
		.filter(([key]) => key !== control && keys.includes(key))
		.filter(([key]) => !bandit.priors.some((prior) => prior.key === key))
		.map(([key, prior]) => directedPrior({ key, lift: prior.lift, n: prior.n }, experiment, ctx));
	const checked = banditDocOf({ priors: [...bandit.priors, ...triaged] }, keys, control, bandit);
	if ("attr" in checked) return refused(checked.attr, checked.detail);
	const weights = openingWeights(keys, control, bandit.control_share, [
		...(experiment.excluded_variants ?? []),
	]);
	const opened: BanditDoc = {
		...checked.doc,
		versions: [{ version: 1, from: null, at: ctx.now, weights, reason: "opening" }],
		next_at: ctx.now + 3_600_000,
		last: null,
		...(checked.doc.optimizer
			? {
					optimizer: openedOptimizer(
						checked.doc.optimizer,
						keys,
						control,
						weights,
						experiment.excluded_variants ?? [],
						ctx.now,
					),
				}
			: {}),
	};
	experiment.bandit = opened;
	if (experiment.snapshot) {
		experiment.snapshot = {
			...experiment.snapshot,
			variants: experiment.snapshot.variants.map((variant, i) => ({
				...variant,
				weight: weights[i] ?? variant.weight,
			})),
		};
	}
	plan = splitWritten(plan, flag, rule, weights);
	return { plan: { ...plan, experiment } };
}

/** Whether a bandit's update is due: running, adapting, its rule not paused. */
export function banditDue(
	experiment: StoredExperiment,
	flag: StoredFlag | undefined,
	now: number,
): boolean {
	const bandit = experiment.bandit;
	if (!bandit || bandit.paused || bandit.next_at === null || bandit.next_at > now) return false;
	if (experiment.deleted || experiment.start_date === null || experiment.end_date !== null) {
		return false;
	}
	const rule = ruleOf(experiment, flag);
	return rule !== undefined && !rule.paused && bandit.versions.length < BANDIT.max_versions;
}
