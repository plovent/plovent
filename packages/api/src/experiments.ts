/**
 * Experiments (API.md §5.18): PostHog's `ExperimentQuery` and
 * `ExperimentExposureQuery` (`products/experiments/backend/hogql_queries/` at
 * `6e7cc9f`), as two questions: `experiment`, one metric's results; and
 * `experiment_exposures`, who saw which variant, day by day, and whether the
 * split looks right. `@plovent/query`'s `experiments.ts` builds their SQL,
 * `experiment-stats.ts` runs their statistics.
 *
 * An experiment is its flag's: the variants and their split are its
 * experiment rule's, unless the question names them, and a group flag's
 * experiment exposes groups. Its start is the question's `window.from`; its
 * end its `to`, or now. PostHog keeps the experiment as an object; here, as
 * every question, it is asked whole.
 */

import type { Experiment as ExperimentRule, FlagDefinition, FlagValue } from "@plovent/flags";
import {
	aggregateAcrossBreakdowns,
	baselineOf,
	type BuildOptions,
	COOKIELESS_SEGMENT,
	cutPeriods,
	type CutSpan,
	DEFAULT_CUPED_LOOKBACK_DAYS,
	type DifferenceType,
	DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	effectiveSamples,
	type ExperimentArm,
	type ExperimentMetric,
	type ExperimentScope,
	type ExperimentSource,
	experimentExposuresQuery,
	experimentAnswer,
	banditAnswer,
	BANDIT_EPOCH,
	contextualCellsQuery,
	maturityReadingOf,
	readContextualCells,
	withoutEpochs,
	experimentQuery,
	HOLDOUT_ARM,
	matchedScope,
	matchedVariants,
	MEASUREMENT_ARM,
	type MetricKind,
	MULTIPLE_VARIANT_KEY,
	type Outliers,
	type Property,
	readExperimentRows,
	readMatchedRows,
	sampleRatioMismatch,
	SESSION_MATHS,
	type SplitStratum,
	type StatsSettings,
	stratifiedSampleRatioMismatch,
	type TimeWindow,
	UNIT_SECONDS,
	type VariantSums,
	withinVisitDay,
} from "@plovent/query";
import { namedOf, withAction } from "./actions.ts";
import { invalid } from "./errors.ts";
import { askable, expressionOf, readOwnFilters } from "./filters.ts";
import { groupTypeAt } from "./groups.ts";
import {
	type Answering,
	answerAll,
	type Outcome,
	outcomeMeta,
	type Setting,
	settingOf,
} from "./question.ts";
import type { ExperimentExposuresQuestion, ExperimentQuestion, TrendQuestion } from "./schema.ts";
import { type Clock, instantOf } from "./time.ts";

type Scoped = ExperimentQuestion | ExperimentExposuresQuestion;

/** The variants asked, the split the flag gives them, and the flag's group type. */
interface Arms {
	arms: ExperimentArm[];
	/** Each variant's share of the split, where the flag says; else an even split. */
	weights: Record<string, number> | null;
	group_index?: number;
	/** The flag's experiment rule's id: exposures naming another experiment are not this one's. */
	experiment_id?: number;
}

/** The flag's experiment rule: the one asked, or its only one. */
function ruleOf(flag: FlagDefinition, experimentId: number | undefined): ExperimentRule | null {
	const rules = flag.filters.rules.filter(
		(rule): rule is ExperimentRule => rule.rule_type === "experiment",
	);
	if (experimentId !== undefined) {
		const rule = rules.find((one) => one.experiment_id === experimentId);
		if (!rule) {
			throw invalid(
				"invalid_value",
				`the flag \`${flag.key}\` has no experiment rule with the id ${experimentId}`,
				"experiment_id",
			);
		}
		return rule;
	}
	if (rules.length > 1) {
		throw invalid(
			"missing_field",
			`the flag \`${flag.key}\` has ${rules.length} experiment rules: \`experiment_id\` names one`,
			"experiment_id",
		);
	}
	return rules[0] ?? null;
}

/**
 * What an SDK reports for a variant's value in `$feature_flag_response`, as
 * text: a string as itself and a boolean as `true` or `false`. A number or
 * an object PostHog's SDKs report as a payload, with `true`, and the Rules v2
 * contract's first event release lets a response be only a boolean or a
 * non-empty string: no report tells such a variant, null. Its variant key
 * does, which a client speaking the contract sends as `$feature_flag_variant`.
 */
function reportedAs(value: FlagValue): string | null {
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return String(value);
	return null;
}

/**
 * Each variant as an arm: its key, and what reports it, where a report tells
 * it from the others. Equal-valued variants stay apart through their keys,
 * as the Rules v2 contract has them ("Equal-valued arms remain separate
 * analytical identities through their variant keys"): an exposure carrying
 * only their shared value is none of theirs.
 */
function armsFromVariants(variants: readonly { key: string; value: FlagValue }[]): ExperimentArm[] {
	const reported = variants.map((variant) => reportedAs(variant.value));
	const counts = new Map<string, number>();
	for (const value of reported) {
		if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
	}
	return variants.map((variant, i) => {
		const value = reported[i] ?? null;
		return { key: variant.key, value: value !== null && counts.get(value) === 1 ? value : null };
	});
}

/** The split asked: a share for each variant, in its order, adding up to 100. */
function weightsOf(keys: readonly string[], shares: readonly number[]): Record<string, number> {
	if (shares.length !== keys.length) {
		throw invalid(
			"invalid_value",
			`\`weights\` gives ${shares.length} shares for ${keys.length} variants: one each`,
			"weights",
		);
	}
	const total = shares.reduce((sum, share) => sum + share, 0);
	if (Math.abs(total - 100) > 0.01) {
		throw invalid("invalid_value", `\`weights\` add up to ${total}, not 100`, "weights");
	}
	return Object.fromEntries(keys.map((key, i) => [key, shares[i] ?? 0]));
}

/**
 * The variants asked, less those excluded, as PostHog's runner takes the
 * flag's (`excluded_variants`): their split too.
 */
function armsOf(question: Scoped, flag: FlagDefinition | null | undefined): Arms {
	const all = allArmsOf(question, flag);
	const excluded = question.excluded_variants;
	if (!excluded) return all;
	for (const key of excluded) {
		if (!all.arms.some((arm) => arm.key === key)) {
			throw invalid("invalid_value", `\`${key}\` is none of the variants`, "excluded_variants");
		}
	}
	const arms = all.arms.filter((arm) => !excluded.includes(arm.key));
	if (arms.length === 0) {
		throw invalid("invalid_value", "every variant is excluded", "excluded_variants");
	}
	const weights = all.weights
		? Object.fromEntries(Object.entries(all.weights).filter(([key]) => !excluded.includes(key)))
		: null;
	return { ...all, arms, weights };
}

function allArmsOf(question: Scoped, stored: FlagDefinition | null | undefined): Arms {
	// The global holdout's cohorts are its arms, whatever the flag splits (§5.55).
	if (question.global_holdout) {
		const keys = [HOLDOUT_ARM, MEASUREMENT_ARM];
		if (question.variants && question.variants.join("\u0000") !== keys.join("\u0000")) {
			throw invalid(
				"invalid_value",
				"the global holdout's arms are `holdout` and `measurement`, in that order",
				"variants",
			);
		}
		if (question.external || question.aggregation_group_type_index !== undefined) {
			throw invalid(
				"invalid_value",
				"the global holdout draws people by their distinct id: not another service's flag, nor groups",
				"global_holdout",
			);
		}
		// Their keys are their values: no flag's answer is read, so a custom exposure tells them.
		return {
			arms: keys.map((key) => ({ key, value: key })),
			weights: { [HOLDOUT_ARM]: 50, [MEASUREMENT_ARM]: 50 },
		};
	}
	if (question.external && !question.variants) {
		throw invalid("missing_field", "`variants` names an external flag's variants", "variants");
	}
	// Another service's flag: this deployment's of the same key is not read.
	const flag = question.external ? null : stored;
	const rule = flag ? ruleOf(flag, question.experiment_id) : null;
	const group_index =
		question.aggregation_group_type_index ?? flag?.filters.aggregation_group_type_index;
	const groups = group_index === undefined ? {} : { group_index };
	if (question.variants) {
		const keys = question.variants;
		if (new Set(keys).size !== keys.length) {
			throw invalid("invalid_value", "each variant is named once", "variants");
		}
		const own = rule?.variants;
		const same = own && own.length === keys.length && own.every((v, i) => v.key === keys[i]);
		return {
			// The flag's own variants, by their keys: reported by their values, as the flag serves them.
			arms: same ? armsFromVariants(own) : keys.map((key) => ({ key, value: key })),
			weights: question.weights
				? weightsOf(keys, question.weights)
				: same
					? Object.fromEntries(own.map((v) => [v.key, v.weight]))
					: null,
			...groups,
			...(rule ? { experiment_id: rule.experiment_id } : {}),
		};
	}
	if (question.weights) {
		throw invalid(
			"missing_field",
			"`weights` are `variants`' shares: name the variants",
			"variants",
		);
	}
	if (!rule) {
		throw invalid(
			"missing_field",
			flag
				? `the flag \`${flag.key}\` has no experiment rule: \`variants\` names the variants`
				: "`variants` names the variants, where this deployment keeps no such flag",
			"variants",
		);
	}
	return {
		arms: armsFromVariants(rule.variants),
		weights: Object.fromEntries(rule.variants.map((variant) => [variant.key, variant.weight])),
		...groups,
		experiment_id: rule.experiment_id,
	};
}

/**
 * Whether exposures are flag calls, which carry their variant's key where a
 * client speaks the Rules v2 contract: `$feature_flag_called`, or PostHog's
 * `$experiment_exposure`, named or by default. Any other event tells its
 * variant only by `$feature/<flag>`, the flag's value.
 */
function exposedByFlagCalls(question: Scoped): boolean {
	const event = question.exposure?.event;
	return (
		question.exposure === undefined ||
		event === "$feature_flag_called" ||
		event === "$experiment_exposure"
	);
}

/**
 * The experiment's start and end, both included, as PostHog compares them:
 * an instant as itself, a date as its whole day; the end now unless said.
 */
function windowOfExperiment(
	question: Scoped,
	clock: Clock,
): { from: Date; to: Date; ended: boolean } {
	const { from, to } = question.window;
	if (from === undefined) {
		throw invalid("missing_field", "`window.from` is the experiment's start", "window.from");
	}
	const start = instantOf(from, "from", clock, "window.from");
	let end = clock.now;
	if (to !== undefined) {
		const after = instantOf(to, "to", clock, "window.to");
		// A date ends where the next day starts; an instant is itself.
		end = after === instantOf(to, "from", clock, "window.to") ? after : after - 1;
	}
	if (start > end) {
		throw invalid("invalid_value", "`window.from` must be before `window.to`", "window");
	}
	return { from: new Date(start), to: new Date(end), ended: to !== undefined };
}

/** An event, an action or any event, and its filters, as a step or exposure. */
function specOf(
	given: {
		event?: string | null;
		action?: number;
		filters?: TrendQuestion["filters"];
		properties?: TrendQuestion["filters"];
	},
	at: string,
	setting: Setting,
) {
	const named = namedOf(given, at, setting.clock, setting.actions, setting.context);
	const own = readOwnFilters(given, at, setting.clock, setting.context);
	return { event: named.event, ...withAction(named, own) };
}

function scopeOf(
	question: Scoped,
	setting: Setting,
	answering: Answering,
	arms: Arms,
	matured: boolean,
): ExperimentScope {
	const { from, to } = windowOfExperiment(question, setting.clock);
	// PostHog leaves activation off with a custom exposure; this API refuses the two.
	if (question.activation && question.exposure) {
		throw invalid(
			"invalid_value",
			"an activation follows the flag's own exposure: no `exposure` with it",
			"activation",
		);
	}
	// A custom exposure reads the flag's value, `$feature/<flag>`, which tells no
	// number or object variant, nor two sharing a value: only a flag call's key does.
	const untold = arms.arms.filter((arm) => arm.value === null).map((arm) => arm.key);
	if (untold.length > 0 && !exposedByFlagCalls(question)) {
		throw invalid(
			"invalid_value",
			`a custom exposure reads \`$feature/${question.flag}\`, the flag's value, which cannot tell ${untold.map((key) => `\`${key}\``).join(", ")} from the other variants: their values are numbers, objects, or shared. Use the flag's own exposure, \`$feature_flag_called\`, whose variant key tells them`,
			"exposure",
		);
	}
	return {
		flag: question.flag,
		arms: arms.arms,
		...(arms.experiment_id === undefined ? {} : { experiment_id: arms.experiment_id }),
		// A router's (§5.62): one route's rules, and its routed variants pooled as one arm.
		...(question.rule_ids === undefined ? {} : { rule_ids: question.rule_ids }),
		...(question.merged === undefined ? {} : { merged: question.merged }),
		from,
		to,
		...(question.exposure ? { exposure: specOf(question.exposure, "exposure", setting) } : {}),
		...(question.activation
			? { activation: specOf(question.activation, "activation", setting) }
			: {}),
		multiple_variants: question.multiple_variants ?? "exclude",
		...cookielessScope(question, arms, answering),
		...(unmatchedAlone(question), {}),
		...(question.rollout_misses_as === undefined
			? {}
			: {
					rollout_misses: rolloutMissesOf(question, arms),
					...(question.rollout_misses_unmatched ? { rollout_misses_unmatched: true } : {}),
				}),
		...(setting.filters ? { tests: setting.filters } : {}),
		...(arms.group_index === undefined
			? {}
			: {
					group: groupTypeAt(
						arms.group_index,
						"aggregation_group_type_index",
						answering.groupTypes,
					),
				}),
		...("breakdowns" in question && question.breakdowns
			? { breakdowns: breakdownsOf(question.breakdowns, answering) }
			: {}),
		...cutScope(question, arms, answering, setting.clock),
		...holdoutScope(question, answering, setting.clock, from, to),
		...banditScope(question, answering, setting.clock),
		matured,
		now: new Date(setting.clock.now),
	};
}

/**
 * The spans each variant was cut by its guardrails (§5.45): as the question
 * says, each one of its variants; else as the saved experiment whose rule it
 * reads keeps them, those of its variants. None for an estimate, whose one
 * arm is no variant.
 */
function cutScope(
	question: Scoped,
	arms: Arms,
	answering: Answering,
	clock: Clock,
): { cut?: Record<string, CutSpan[]> } {
	const keys = new Set(arms.arms.map((arm) => arm.key));
	const cut: Record<string, CutSpan[]> = {};
	const add = (key: string, from: number, to: number | null) => {
		(cut[key] ??= []).push({ from: new Date(from), to: to === null ? null : new Date(to) });
	};
	if (question.cut_variants !== undefined) {
		for (const [i, one] of question.cut_variants.entries()) {
			const at = `cut_variants[${i}]`;
			if (!keys.has(one.key)) {
				throw invalid("invalid_value", `\`${one.key}\` is none of the variants`, `${at}.key`);
			}
			const from = instantOf(one.at, "from", clock, `${at}.at`);
			const given = one.restored_at;
			const to =
				given === undefined || given === null
					? null
					: instantOf(given, "from", clock, `${at}.restored_at`);
			if (to !== null && to < from) {
				throw invalid("invalid_value", "a variant is restored after its cut", `${at}.restored_at`);
			}
			add(one.key, from, to);
		}
	} else {
		for (const one of answering.experimentCut ?? []) {
			if (keys.has(one.key)) add(one.key, one.at, one.restored_at);
		}
	}
	return Object.keys(cut).length > 0 ? { cut } : {};
}

/**
 * A bandit's versions (§5.59): as the question says them, each its weights
 * in `variants`' order (the flag's rule's, without); else as the saved
 * experiment whose rule it reads keeps them. None for a fixed split.
 */
function banditScope(
	question: Scoped,
	answering: Answering,
	clock: Clock,
): Pick<ExperimentScope, "bandit_epochs"> {
	if (question.bandit_epochs !== undefined) {
		if (question.global_holdout) {
			throw invalid(
				"invalid_value",
				"the global holdout's cohorts are no bandit's: no `bandit_epochs` with it",
				"bandit_epochs",
			);
		}
		const keys = allArmsOf(question, answering.flag).arms.map((arm) => arm.key);
		let last = Number.NEGATIVE_INFINITY;
		const epochs = question.bandit_epochs.map((epoch, i) => {
			const at = `bandit_epochs[${i}]`;
			if (epoch.weights.length !== keys.length) {
				throw invalid(
					"invalid_value",
					`\`weights\` gives ${epoch.weights.length} shares for ${keys.length} variants: one each`,
					`${at}.weights`,
				);
			}
			const total = epoch.weights.reduce((sum, one) => sum + one, 0);
			if (Math.abs(total - 100) > 0.01) {
				throw invalid("invalid_value", `\`weights\` add up to ${total}, not 100`, `${at}.weights`);
			}
			if ((i === 0) !== (epoch.from === null)) {
				throw invalid(
					"invalid_value",
					"the first version's `from` is null, and only the first's",
					`${at}.from`,
				);
			}
			const from = epoch.from === null ? null : instantOf(epoch.from, "from", clock, `${at}.from`);
			if (from !== null && from <= last) {
				throw invalid(
					"invalid_value",
					"versions start in order, each after the last",
					`${at}.from`,
				);
			}
			if (from !== null) last = from;
			const graduated = (epoch.graduated ?? []).filter((key) => keys.includes(key));
			return {
				from: from === null ? null : new Date(from),
				weights: Object.fromEntries(keys.map((key, k) => [key, epoch.weights[k] ?? 0])),
				...(graduated.length > 0 ? { graduated } : {}),
			};
		});
		return { bandit_epochs: epochs };
	}
	const saved = answering.experimentBandit;
	if (!saved || saved.length === 0 || question.global_holdout) return {};
	return {
		bandit_epochs: saved.map((one) => ({
			from: one.from === null ? null : new Date(one.from),
			weights: { ...one.weights },
			...(one.graduated ? { graduated: [...one.graduated] } : {}),
		})),
	};
}

/**
 * The global holdout's part in a question (§5.55): its cohorts, where it
 * compares them; else the rounds that held people out over its window, as
 * the question says, or as the project kept them, so whom a round held out
 * is no one's exposure in any variant.
 */
function holdoutScope(
	question: Scoped,
	answering: Answering,
	clock: Clock,
	from: Date,
	to: Date,
): Pick<ExperimentScope, "holdout_cohorts" | "held_out"> {
	if (question.global_holdout) {
		if (question.cut_variants && question.cut_variants.length > 0) {
			throw invalid(
				"invalid_value",
				"the global holdout's cohorts are not cut: no `cut_variants` with it",
				"cut_variants",
			);
		}
		return { holdout_cohorts: question.global_holdout };
	}
	const rounds =
		question.held_out === undefined
			? (answering.heldOut ?? [])
			: question.held_out.map((round, i) => ({
					salt: round.salt,
					size: round.size,
					from: instantOf(round.from, "from", clock, `held_out[${i}].from`),
					to:
						round.to === undefined || round.to === null
							? null
							: instantOf(round.to, "from", clock, `held_out[${i}].to`),
				}));
	// Only those that ran in its window hold anyone out of it.
	const over = rounds
		.filter(
			(round) => round.from <= to.getTime() && (round.to === null || round.to > from.getTime()),
		)
		.map((round) => ({
			salt: round.salt,
			size: round.size,
			from: new Date(round.from),
			to: round.to === null ? null : new Date(round.to),
		}));
	return over.length > 0 ? { held_out: over } : {};
}

/** The answer's word of each span a variant was cut: its window ended at the cut, and resumed at its restore. */
function cutSaid(scope: ExperimentScope) {
	const said = Object.entries(scope.cut ?? {}).flatMap(([key, spans]) =>
		spans.map((span) => ({
			key,
			window_ended_at: span.from.toISOString(),
			window_resumed_at: span.to === null ? null : span.to.toISOString(),
		})),
	);
	return said.length > 0 ? { cut_variants: said } : {};
}

/**
 * How the question treats cookieless visitors: as it says, else as the saved
 * experiment whose rule it reads does, as that experiment's own results do;
 * never a group experiment's, whose groups are split as they come.
 */
function cookielessScope(
	question: Scoped,
	arms: Arms,
	answering: Answering,
): { cookieless?: CookielessMode } {
	if (question.cookieless !== undefined) return { cookieless: cookielessOf(question, arms) };
	const saved = answering.experimentCookieless;
	return saved !== undefined && arms.group_index === undefined ? { cookieless: saved } : {};
}

/** How the question treats cookieless visitors: not with a group experiment, whose groups are split as they come. */
function cookielessOf(question: Scoped, arms: Arms): CookielessMode {
	if (arms.group_index !== undefined) {
		throw invalid(
			"invalid_value",
			"a group experiment splits groups, whatever their visitors said: no `cookieless` with it",
			"cookieless",
		);
	}
	return question.cookieless as CookielessMode;
}

/** How an experiment treats cookieless visitors (§5.46). */
type CookielessMode = "control" | "visit_days" | "visits";

/**
 * Whether cookieless visit days are counted beside the stable visitors:
 * split by their daily id (`visit_days`), or drawn and kept for each visit
 * where the project keeps visits (`visits`), counted by their daily id alike.
 */
export const countsVisitDays = (mode: CookielessMode | undefined): boolean =>
	mode === "visit_days" || mode === "visits";

/** Calls no rule matched are counted as misses only where misses are an arm. */
function unmatchedAlone(question: Scoped): void {
	if (question.rollout_misses_unmatched && question.rollout_misses_as === undefined) {
		throw invalid(
			"invalid_value",
			"`rollout_misses_unmatched` is with `rollout_misses_as`: the variant the misses are counted in",
			"rollout_misses_unmatched",
		);
	}
}

/** The arm a rollout's misses are counted in: one of the variants, with the flag's own exposure. */
function rolloutMissesOf(question: Scoped, arms: Arms): string {
	const key = question.rollout_misses_as as string;
	if (!question.variants || !arms.arms.some((arm) => arm.key === key)) {
		throw invalid(
			"invalid_value",
			"`rollout_misses_as` names one of `variants`",
			"rollout_misses_as",
		);
	}
	if (question.exposure) {
		throw invalid(
			"invalid_value",
			"a rollout's misses are flag calls: no custom `exposure` with `rollout_misses_as`",
			"rollout_misses_as",
		);
	}
	return key;
}

/** The breakdowns' properties: an event's, a person's, or a group's of the type its index names. */
function breakdownsOf(
	given: NonNullable<ExperimentQuestion["breakdowns"]>,
	answering: Answering,
): Property[] {
	return given.map((breakdown, i): Property => {
		const attr = `breakdowns[${i}]`;
		if (breakdown.type === "group") {
			const group_type = groupTypeAt(
				breakdown.group_type_index,
				`${attr}.group_type_index`,
				answering.groupTypes,
			);
			return { type: "group", key: breakdown.property, group_type };
		}
		const property: Property = { type: breakdown.type ?? "event", key: breakdown.property };
		askable(property, `${attr}.property`);
		return property;
	});
}

type SourceInput = Extract<ExperimentQuestion["metric"], { type: "mean" }>["source"];

function sourceOf(
	given: SourceInput,
	at: string,
	setting: Setting,
	answering: Answering,
): ExperimentSource {
	const math = given.math ?? "total";
	const property = given.math_property;
	// PostHog reads `$session_duration` as a session's without being told.
	const session =
		given.math_property_type === "session_properties" ||
		(given.math_property_type === undefined && property === "$session_duration");
	if (session) {
		if (at !== "metric.source") {
			throw invalid(
				"invalid_value",
				"a session property is a mean's: a ratio's sides are of events",
				`${at}.math_property_type`,
			);
		}
		const mathOk = ["sum", "avg", "min", "max"].includes(math);
		if (!mathOk || !property || !SESSION_MATHS.has(property)) {
			throw invalid(
				"invalid_value",
				`a session's math is \`sum\`, \`avg\`, \`min\` or \`max\` of \`${[...SESSION_MATHS].join("`, `")}\`, as PostHog's is`,
				mathOk ? `${at}.math_property` : `${at}.math`,
			);
		}
	} else if (given.math_property_type !== undefined && property === undefined) {
		throw invalid(
			"invalid_value",
			"`math_property_type` is of `math_property`",
			`${at}.math_property_type`,
		);
	}
	if (["sum", "avg", "min", "max"].includes(math)) {
		if (property === undefined && math !== "sum") {
			throw invalid(
				"missing_field",
				`\`${math}\` is of an event property: \`math_property\``,
				`${at}.math_property`,
			);
		}
	} else if (property !== undefined) {
		throw invalid("invalid_value", `\`${math}\` reads no property`, `${at}.math_property`);
	}
	if ((math === "unique_group") !== (given.math_group_type_index !== undefined)) {
		throw invalid(
			"invalid_value",
			"`unique_group` counts the groups of `math_group_type_index`, and it alone takes one",
			`${at}.math_group_type_index`,
		);
	}
	if ((math === "sql") !== (given.math_sql !== undefined)) {
		throw invalid(
			"invalid_value",
			"`sql` is the aggregate `math_sql`, and it alone takes one",
			`${at}.math_sql`,
		);
	}
	return {
		...specOf(given, at, setting),
		math,
		...(property === undefined ? {} : { property }),
		...(session ? { session: true } : {}),
		...(given.math_group_type_index === undefined
			? {}
			: {
					group: groupTypeAt(
						given.math_group_type_index,
						`${at}.math_group_type_index`,
						answering.groupTypes,
					),
				}),
		...(given.math_sql === undefined ? {} : sqlOf(given.math_sql, `${at}.math_sql`)),
	};
}

/**
 * A math in SQL: an aggregate over an exposed one's events; or, as PostHog
 * takes an expression with none, a value each event has, summed.
 */
function sqlOf(text: string, attr: string): Pick<ExperimentSource, "sql" | "sql_value"> {
	let value: ExperimentSource["sql"];
	try {
		value = expressionOf(text, "value", attr);
	} catch {
		return { sql: expressionOf(text, "aggregate", attr) };
	}
	return { sql: value, sql_value: true };
}

function outliersOf(given: {
	lower_bound_percentile?: number | undefined;
	upper_bound_percentile?: number | undefined;
	ignore_zeros?: boolean | undefined;
}): Outliers | undefined {
	if (given.lower_bound_percentile === undefined && given.upper_bound_percentile === undefined) {
		return undefined;
	}
	return {
		...(given.lower_bound_percentile === undefined ? {} : { lower: given.lower_bound_percentile }),
		...(given.upper_bound_percentile === undefined ? {} : { upper: given.upper_bound_percentile }),
		...(given.ignore_zeros ? { ignore_zeros: true } : {}),
	};
}

/** A conversion window in seconds, PostHog's: a month 30 days; 0 for none. */
const windowSeconds = (given: { value: number; unit: keyof typeof UNIT_SECONDS } | undefined) =>
	given ? given.value * UNIT_SECONDS[given.unit] : 0;

function metricOf(
	question: ExperimentQuestion,
	setting: Setting,
	answering: Answering,
): { metric: ExperimentMetric; kind: MetricKind } {
	const given = question.metric;
	const window_s = windowSeconds(given.conversion_window);
	switch (given.type) {
		case "mean": {
			const source = sourceOf(given.source, "metric.source", setting, answering);
			const outliers = outliersOf(given);
			if (given.threshold !== undefined) {
				if (source.math !== "total" && source.math !== "sum") {
					throw invalid(
						"invalid_value",
						"a threshold is of a count or a sum: `total` or `sum`",
						"metric.threshold",
					);
				}
				if (outliers) {
					throw invalid("invalid_value", "a threshold takes no percentiles", "metric.threshold");
				}
			}
			if (given.ignore_zeros && given.upper_bound_percentile === undefined) {
				throw invalid(
					"invalid_value",
					"`ignore_zeros` is of the upper percentile",
					"metric.ignore_zeros",
				);
			}
			return {
				metric: {
					kind: "mean",
					source,
					window_s,
					...(outliers ? { outliers } : {}),
					...(given.threshold === undefined ? {} : { threshold: given.threshold }),
				},
				kind: { kind: "mean", threshold: given.threshold !== undefined },
			};
		}
		case "funnel": {
			const mode = question.breakdowns?.length ? question.breakdown_attribution : undefined;
			const step = question.breakdown_attribution_step;
			if (mode === "step" && (step === undefined || step > given.steps.length)) {
				throw invalid(
					"invalid_value",
					"Choose step zero for exposure or a step in the funnel",
					"breakdown_attribution_step",
				);
			}
			return {
				metric: {
					kind: "funnel",
					steps: given.steps.map((step, i) => specOf(step, `metric.steps[${i}]`, setting)),
					order: given.order ?? "ordered",
					...(mode === "step"
						? { attribution: step }
						: mode === "last_touch"
							? { attribution: mode }
							: {}),
					window_s,
				},
				kind: { kind: "funnel" },
			};
		}
		case "ratio": {
			const numerator_outliers = given.numerator_outlier_handling
				? outliersOf(given.numerator_outlier_handling)
				: undefined;
			const denominator_outliers = given.denominator_outlier_handling
				? outliersOf(given.denominator_outlier_handling)
				: undefined;
			return {
				metric: {
					kind: "ratio",
					numerator: sourceOf(given.numerator, "metric.numerator", setting, answering),
					denominator: sourceOf(given.denominator, "metric.denominator", setting, answering),
					window_s,
					...(numerator_outliers ? { numerator_outliers } : {}),
					...(denominator_outliers ? { denominator_outliers } : {}),
				},
				kind: { kind: "ratio" },
			};
		}
		case "retention": {
			const { retention_window: window } = given;
			if (window.start > window.end) {
				throw invalid(
					"invalid_value",
					"a retention window starts before it ends",
					"metric.retention_window",
				);
			}
			const start =
				given.start === "exposure" ? "exposure" : specOf(given.start, "metric.start", setting);
			const handling = given.start_handling ?? "first_seen";
			if (start === "exposure" && (window_s > 0 || handling !== "first_seen")) {
				throw invalid(
					"invalid_value",
					"a retention started by the exposure takes no conversion window, and its first exposure",
					"metric.start",
				);
			}
			return {
				metric: {
					kind: "retention",
					start,
					completion: specOf(given.completion, "metric.completion", setting),
					retention: window,
					start_handling: handling,
					window_s,
					zone: setting.zone.name,
				},
				kind: { kind: "retention" },
			};
		}
	}
}

/**
 * CUPED, where asked: of a mean without a threshold, of no session
 * property, or an ordered funnel without activation, PostHog's
 * `_metric_supports_cuped` and its builder's. PostHog leaves it off for another
 * metric; this API refuses it.
 */
function withCuped(
	question: ExperimentQuestion,
	asked: { metric: ExperimentMetric; kind: MetricKind },
): { metric: ExperimentMetric; kind: MetricKind } {
	const cuped = question.stats?.cuped;
	if (!cuped?.enabled) return asked;
	const { metric } = asked;
	if (
		!(metric.kind === "mean" && metric.threshold === undefined && !metric.source.session) &&
		!(metric.kind === "funnel" && metric.order === "ordered" && !question.activation)
	) {
		throw invalid(
			"invalid_value",
			"CUPED adjusts a mean without a threshold, of no session property, or an ordered funnel without activation",
			"stats.cuped",
		);
	}
	const lookback_days = cuped.lookback_days ?? DEFAULT_CUPED_LOOKBACK_DAYS;
	return {
		metric: { ...metric, cuped: { lookback_days } },
		kind: { ...asked.kind, cuped: true },
	};
}

/** The statistics asked, checked: each method's own settings. */
function statsOf(question: ExperimentQuestion): StatsSettings {
	const stats = question.stats ?? {};
	const method = stats.method ?? "bayesian";
	if (method === "bayesian") {
		for (const field of ["alpha", "sequential", "sequential_tuning_parameter"] as const) {
			if (stats[field] !== undefined) {
				throw invalid(
					"invalid_value",
					`\`${field}\` is the frequentist method's`,
					`stats.${field}`,
				);
			}
		}
	} else if (stats.ci_level !== undefined) {
		throw invalid(
			"invalid_value",
			"`ci_level` is the Bayesian method's: `alpha` is its",
			"stats.ci_level",
		);
	}
	return {
		method,
		ci_level: stats.ci_level ?? 0.95,
		alpha: stats.alpha ?? 0.05,
		difference_type: (stats.difference ?? "relative") as DifferenceType,
		sequential: stats.sequential ?? false,
		tuning_parameter: stats.sequential_tuning_parameter ?? DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	};
}

/**
 * An `experiment` question read as `askExperiment` reads it, nothing asked:
 * a saved experiment's metric, exposure and statistics are checked so on
 * every write (§5.39). Throws what asking it would.
 */
export function checkExperiment(question: ExperimentQuestion, answering: Answering): void {
	const setting = settingOf(question, answering);
	const arms = armsOf(question, answering.flag);
	scopeOf(question, setting, answering, arms, question.only_matured === true);
	withCuped(question, metricOf(question, setting, answering));
	statsOf(question);
}

/** `experiment`: one metric's results, each variant against the baseline. */
export async function askExperiment(question: ExperimentQuestion, answering: Answering) {
	const setting = settingOf(question, answering);
	const arms = armsOf(question, answering.flag);
	const scope = scopeOf(question, setting, answering, arms, question.only_matured === true);
	const { metric, kind } = withCuped(question, metricOf(question, setting, answering));
	const keys = arms.arms.map((arm) => arm.key);
	const baseline = baselineOf(question.baseline, keys);
	if (!keys.includes(baseline)) {
		throw invalid("invalid_value", `\`${baseline}\` is none of the variants`, "baseline");
	}
	const stats = statsOf(question);
	const window: TimeWindow = { from: scope.from, to: scope.to };
	// Plovent's (§5.45): each variant cut, or compared with a baseline cut, is compared with it
	// over the windows both were live in, each pair read by a plan of its own.
	const matched = matchedVariants(scope, baseline);
	const policy = contextualOf(question, scope, metric, keys);
	const [outcome, ...rest] = await answerAll(
		[
			{ build: (given) => experimentQuery(scope, metric, given), window },
			...matched.map((variant) => ({
				build: (given: BuildOptions) =>
					experimentQuery(matchedScope(scope, baseline, variant), metric, given),
				window,
			})),
			// A contextual policy's training cells, where asked (§5.59's contextual).
			...(policy
				? [
						{
							build: (given: BuildOptions) => contextualCellsQuery(policy, given),
							window: { from: scope.from, to: scope.to },
						},
					]
				: []),
		],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("an experiment's plan answered nothing");
	const pairs = policy ? rest.slice(0, -1) : rest;
	const cells = policy ? rest.at(-1) : undefined;
	const meta = withPairsMeta(outcomeMeta(outcome, setting.zone), pairs, matched, setting);
	if (outcome.dry) return { kind: "experiment", results: null, meta };
	const byEpoch = [
		...readExperimentRows(scope, metric, outcome.answered.result.rows),
		...pairs.flatMap((pair, i) =>
			pair.dry
				? []
				: readMatchedRows(scope, metric, pair.answered.result.rows, baseline, matched[i] as string),
		),
	];
	// A bandit's rows by version, each version added for the answer a fixed split's reads (§5.59).
	const rows = scope.bandit_epochs ? withoutEpochs(byEpoch) : byEpoch;
	const cookieless = scope.cookieless
		? { mode: scope.cookieless, counted: withinVisitDay(metric) }
		: undefined;
	const answered = experimentAnswer(
		kind,
		rows,
		keys,
		baseline,
		stats,
		cookieless,
		matched,
		// How much of its sample has had its metric's window, where it has one (§5.18).
		maturityReadingOf(metric, scope),
		question.breakdown_limit,
	);
	return {
		kind: "experiment",
		results: {
			// A bandit's statistics of its means by version against the baseline's (§5.59).
			...(scope.bandit_epochs
				? banditAnswer(answered, kind, byEpoch, keys, stats, cookieless, matched, {
						graduated: graduatedOf(scope.bandit_epochs),
						holdout: (scope.held_out?.length ?? 0) > 0,
					})
				: answered),
			// Plovent's (§5.45): where a variant's window ended at its cut, and resumed.
			...cutSaid(scope),
			// Plovent's (§5.59's contextual): what a contextual policy's training reads.
			...(policy && cells && !cells.dry
				? {
						contextual: {
							cells: readContextualCells(cells.answered.result.rows),
							most: policy.most,
							truncated: cells.answered.result.rows.length >= policy.most,
						},
					}
				: {}),
		},
		meta,
	};
}

/** The most cells a training reads: its query's rows, the busiest. */
const POLICY_CELLS_MOST = 20_000;

/**
 * What a question's `contextual` asks of a policy's cells (§5.59's
 * contextual): a funnel of one step's conversions in the metric's window,
 * over the lookback's first calls of the experiment's own rule. Null where
 * it asks none; refused where its metric or its flag cannot give them.
 */
function contextualOf(
	question: ExperimentQuestion,
	scope: ExperimentScope,
	metric: ExperimentMetric,
	keys: readonly string[],
): Parameters<typeof contextualCellsQuery>[0] | null {
	if (question.contextual === undefined) return null;
	if (metric.kind !== "funnel" || metric.steps.length !== 1 || !(metric.window_s > 0)) {
		throw invalid(
			"invalid_value",
			"a contextual policy learns one conversion in its window: `contextual` reads a funnel of one step with a `conversion_window`",
			"contextual",
		);
	}
	if (scope.experiment_id === undefined || scope.group !== undefined || scope.exposure?.event) {
		if (scope.exposure?.event && scope.exposure.event !== "$feature_flag_called") {
			throw invalid(
				"invalid_value",
				"a contextual policy's calls are its flag's own: no custom `exposure` with `contextual`",
				"contextual",
			);
		}
		if (scope.experiment_id === undefined || scope.group !== undefined) {
			throw invalid(
				"invalid_value",
				"`contextual` reads one experiment's own rule of a person flag: name its `experiment_id`",
				"contextual",
			);
		}
	}
	const now = scope.now.getTime();
	const from = Math.max(scope.from.getTime(), now - question.contextual.lookback_days * 86_400_000);
	return {
		flag: scope.flag,
		experiment_id: scope.experiment_id,
		arms: keys,
		goal: metric.steps[0] as (typeof metric.steps)[number],
		window_s: metric.window_s,
		started: scope.from,
		from: new Date(from),
		now: new Date(Math.min(scope.to.getTime(), now)),
		...(scope.tests ? { tests: scope.tests } : {}),
		most: POLICY_CELLS_MOST,
	};
}

/** Each graduated arm's first version: where its confirmatory read starts, by key. */
function graduatedOf(epochs: ExperimentScope["bandit_epochs"]): Record<string, number> {
	const from: Record<string, number> = {};
	for (const [i, epoch] of (epochs ?? []).entries()) {
		for (const key of epoch.graduated ?? []) from[key] ??= i;
	}
	return from;
}

/**
 * An answer's meta with its matched plans' (§5.45): what they read and would
 * cost added to the main plan's, each one's SQL beside it, and cached only
 * where every plan was.
 */
function withPairsMeta(
	meta: Record<string, unknown>,
	pairs: readonly Outcome[],
	matched: readonly string[],
	setting: Setting,
): Record<string, unknown> {
	if (pairs.length === 0) return meta;
	const metas = pairs.map((pair) => outcomeMeta(pair, setting.zone));
	const sum = (field: string, of: (one: Record<string, unknown>) => unknown) => {
		const values = [meta, ...metas].map(of).filter((one) => typeof one === "number");
		return values.length > 0 ? { [field]: values.reduce((a, b) => a + b, 0) } : {};
	};
	const estimates = [meta, ...metas].map(
		(one) => one.estimate as Record<string, number> | undefined,
	);
	return {
		...meta,
		cached: [meta, ...metas].every((one) => one.cached === true),
		...sum("scanned_bytes", (one) => one.scanned_bytes),
		...sum("files_scanned", (one) => one.files_scanned),
		...(estimates.every((one) => one !== undefined)
			? {
					estimate: Object.fromEntries(
						["bytes", "billed_bytes", "cost_usd", "files"].map((field) => [
							field,
							estimates.reduce((total, one) => total + Number(one?.[field] ?? 0), 0),
						]),
					),
				}
			: {}),
		matched_windows: metas.map((one, i) => ({ variant: matched[i], sql: one.sql })),
	};
}

/** The one arm an estimate's eligible traffic is counted in. */
export const ELIGIBLE_ARM = "eligible";

/** What an estimate reads of its eligible traffic: their units, and the metric's sums over them. */
export interface EligibleAnswer {
	/** Each eligible unit once, the metric over its events as the experiment would read it; null for a dry run's. */
	sums: VariantSums | null;
	meta: ReturnType<typeof outcomeMeta>;
}

/**
 * An `experiment` question's exposure and metric, read as an estimate reads
 * them (API.md §5.39): everyone it would expose in its window as one arm,
 * whatever any flag answered them — `everyone` in `@plovent/query`'s scope —
 * and the metric over each of them from their first exposure, as the
 * experiment would read it once it runs. Only the visitors its verdict
 * counts are counted: cookieless ones not, where it holds them in its
 * control; their visit days too, where it splits them and its metric is
 * reached within a day. Its variants are not read.
 */
export async function askEligible(
	question: ExperimentQuestion,
	answering: Answering,
): Promise<EligibleAnswer> {
	const setting = settingOf(question, answering);
	// A group experiment's eligible are its groups, as it would expose them.
	const group = question.aggregation_group_type_index;
	const arms: Arms = {
		arms: [{ key: ELIGIBLE_ARM, value: ELIGIBLE_ARM }],
		weights: null,
		...(group === undefined ? {} : { group_index: group }),
	};
	const scope = { ...scopeOf(question, setting, answering, arms, false), everyone: ELIGIBLE_ARM };
	const { metric } = metricOf(question, setting, answering);
	const window: TimeWindow = { from: scope.from, to: scope.to };
	const [outcome] = await answerAll(
		[{ build: (given) => experimentQuery(scope, metric, given), window }],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("an estimate's plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { sums: null, meta };
	const counted = withinVisitDay(metric);
	const rows = readExperimentRows(scope, metric, outcome.answered.result.rows).filter(
		(row) => row.segment !== "cookieless" || (countsVisitDays(scope.cookieless) && counted),
	);
	const [sums] = aggregateAcrossBreakdowns(rows);
	return {
		sums: sums ?? { key: ELIGIBLE_ARM, number_of_samples: 0, sum: 0, sum_squares: 0 },
		meta,
	};
}

/** PostHog's auto-even split: `[50, 50]`, `[34, 33, 33]`. */
function evenSplit(n: number): number[] {
	const base = Math.floor(100 / n);
	return Array.from({ length: n }, (_, i) => base + (i < 100 - base * n ? 1 : 0));
}

/**
 * `experiment_exposures`: each day's exposures, cumulative, by variant; the
 * split's check. Those first exposed bot-marked are none of them, as no
 * result counts them: they are counted apart, by variant, and the split
 * checked with them too, so a check that passes only once they are left out
 * says the leaving out is uneven.
 */
export async function askExperimentExposures(
	question: ExperimentExposuresQuestion,
	answering: Answering,
) {
	const setting = settingOf(question, answering);
	const arms = armsOf(question, answering.flag);
	const scope = scopeOf(question, setting, answering, arms, false);
	const { ended } = windowOfExperiment(question, setting.clock);
	const window: TimeWindow = { from: scope.from, to: scope.to };
	const [outcome] = await answerAll(
		[{ build: (given) => experimentExposuresQuery(scope, setting.zone.name, given), window }],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("an experiment's exposures' plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "experiment_exposures", results: null, meta };
	// Every day from the start's to the end's, in the zone, for every variant seen or asked.
	const zone = setting.zone;
	const days = zone
		.periods(
			{ from: scope.from.getTime(), to: scope.to.getTime() + 1 },
			"day",
			setting.clock.weekStart,
		)
		.map((at) => zone.iso(at).slice(0, 10));
	const counts = new Map<string, Map<string, number>>();
	// Of a sampled project, each variant's weights squared: what the split's check counts its draws by.
	const squares = new Map<string, number>();
	// Held in the control, cookieless visit days are none of the split's: counted apart.
	const segments = { stable: 0, cookieless: 0 };
	// And by variant, each segment's own: what was exposed of each.
	const bySegment: Record<"stable" | "cookieless", Record<string, number>> = {
		stable: {},
		cookieless: {},
	};
	// Those first exposed bot-marked, whom no result counts, by variant; and the weights squared with them.
	const bots = new Map<string, number>();
	const squaresWithBots = new Map<string, number>();
	// Where variants were cut, the same of each stretch between cuts and restores, by when each
	// first came to the flag: the split's check is of each against its live variants' shares.
	// A bandit's, each stretch again by the version its people were split by (§5.59).
	const epochs = scope.bandit_epochs ?? [null];
	const periods = cutPeriods(scope).flatMap((period) =>
		epochs.map((epoch, version) => ({
			...period,
			...(epoch ? { version, shares: epoch.weights } : {}),
		})),
	);
	const stretches = periods.map(() => ({
		exposed: new Map<string, number>(),
		squares: new Map<string, number>(),
		bots: new Map<string, number>(),
		squaresWithBots: new Map<string, number>(),
	}));
	const add = (map: Map<string, number>, key: string, n: number) =>
		map.set(key, (map.get(key) ?? 0) + n);
	for (const row of outcome.answered.result.rows) {
		const variant = String(row.variant);
		const exposed = Number(row.exposed_count ?? 0);
		const bot = Number(row.bot ?? 0) === 1;
		const visit = scope.cookieless !== undefined && row[COOKIELESS_SEGMENT] === "cookieless";
		if (scope.cookieless !== undefined && variant !== MULTIPLE_VARIANT_KEY && !bot) {
			const segment = visit ? "cookieless" : "stable";
			segments[segment] += exposed;
			bySegment[segment][variant] = (bySegment[segment][variant] ?? 0) + exposed;
		}
		if (visit && scope.cookieless === "control") continue;
		const squared = Number(row.weight_sum_squares ?? exposed);
		squaresWithBots.set(variant, (squaresWithBots.get(variant) ?? 0) + squared);
		const stretch =
			stretches[Number(row.period ?? 0) * epochs.length + Number(row[BANDIT_EPOCH] ?? 0)] ??
			stretches[0];
		if (stretch) {
			add(stretch.squaresWithBots, variant, squared);
			add(bot ? stretch.bots : stretch.exposed, variant, exposed);
			if (!bot) add(stretch.squares, variant, squared);
		}
		if (bot) {
			bots.set(variant, (bots.get(variant) ?? 0) + exposed);
			continue;
		}
		squares.set(variant, (squares.get(variant) ?? 0) + squared);
		const day = zone.iso(Number(row.day) * 1000).slice(0, 10);
		const byDay = counts.get(variant) ?? new Map<string, number>();
		byDay.set(day, (byDay.get(day) ?? 0) + exposed);
		counts.set(variant, byDay);
	}
	const variants = [
		...scope.arms.map((arm) => arm.key),
		...[...counts.keys()].filter(
			(key) => key !== MULTIPLE_VARIANT_KEY && !scope.arms.some((arm) => arm.key === key),
		),
		...(counts.has(MULTIPLE_VARIANT_KEY) ? [MULTIPLE_VARIANT_KEY] : []),
	];
	const timeseries = variants.map((variant) => {
		let total = 0;
		const byDay = counts.get(variant);
		return {
			variant,
			days,
			exposure_counts: days.map((day) => {
				total += byDay?.get(day) ?? 0;
				return total;
			}),
		};
	});
	const total_exposures = Object.fromEntries(
		timeseries.map((series) => [series.variant, series.exposure_counts.at(-1) ?? 0]),
	);
	const shares =
		arms.weights ??
		Object.fromEntries(scope.arms.map((arm, i) => [arm.key, evenSplit(scope.arms.length)[i] ?? 0]));
	const observed = Object.fromEntries(
		Object.entries(total_exposures).filter(([key]) => key !== MULTIPLE_VARIANT_KEY),
	);
	const excluded = Object.fromEntries([
		...scope.arms.map((arm) => [arm.key, 0] as const),
		...bots.entries(),
	]);
	// And with the bots left in, as they were exposed before any was left out.
	const observedWithBots = Object.fromEntries(
		Object.entries(observed).map(([key, n]) => [key, n + (excluded[key] ?? 0)]),
	);
	// The check is of draws, each kept one once (`effectiveSamples`); the exposures where none was sampled.
	const drawnOf = (counted: Record<string, number>, squared: ReadonlyMap<string, number>) =>
		Object.keys(counted).some((key) => (squared.get(key) ?? 0) !== (counted[key] ?? 0))
			? Object.fromEntries(
					Object.entries(counted).map(([key, n]) => [
						key,
						effectiveSamples({
							number_of_samples: n,
							...(squared.has(key) ? { weight_sum_squares: squared.get(key) as number } : {}),
						}),
					]),
				)
			: counted;
	const drawn = drawnOf(observed, squares);
	// Each stretch's live variants, their exposed and their shares; those of a variant not live
	// in the stretch they came in, shown it only after a restore, none of the check (§5.45).
	const strataOf = (withBots: boolean): SplitStratum[] =>
		periods.map((period, i) => {
			const stretch = stretches[i] as (typeof stretches)[number];
			const counted = Object.fromEntries(
				period.live.map((key) => [
					key,
					(stretch.exposed.get(key) ?? 0) + (withBots ? (stretch.bots.get(key) ?? 0) : 0),
				]),
			);
			return {
				observed: counted,
				percentages: Object.fromEntries(
					period.live.map((key) => [key, (period.shares ?? shares)[key] ?? 0]),
				),
				drawn: drawnOf(counted, withBots ? stretch.squaresWithBots : stretch.squares),
			};
		});
	const cut = periods.length > 1 || scope.bandit_epochs !== undefined;
	const strata = cut ? strataOf(false) : [];
	// PostHog's bias risk: while it runs, an uneven split losing more than 0.1% to `$multiple`.
	const split = scope.arms.map((arm) => shares[arm.key] ?? 0);
	const even = evenSplit(split.length).every((share, i) => share === split[i]);
	const all = Object.values(total_exposures).reduce((sum, count) => sum + count, 0);
	const multiple = total_exposures[MULTIPLE_VARIANT_KEY] ?? 0;
	const percentage = all > 0 ? (multiple / all) * 100 : 0;
	const bias_risk =
		!ended && scope.multiple_variants === "exclude" && !even && percentage > 0.1
			? { multiple_variant_percentage: percentage }
			: null;
	return {
		kind: "experiment_exposures",
		results: {
			timeseries,
			total_exposures,
			sample_ratio_mismatch: cut
				? stratifiedSampleRatioMismatch(strata)
				: sampleRatioMismatch(observed, shares, drawn),
			// Where variants were cut, each stretch the check reads apart (§5.45).
			...(cut
				? {
						split_periods: periods.map((period, i) => {
							const stretch = stretches[i] as (typeof stretches)[number];
							const stratum = strata[i] as SplitStratum;
							let left = 0;
							for (const [key, n] of stretch.exposed) {
								if (key !== MULTIPLE_VARIANT_KEY && !period.live.includes(key)) left += n;
							}
							return {
								from: period.from?.toISOString() ?? null,
								to: period.to?.toISOString() ?? null,
								variants: period.live,
								exposures: stratum.observed,
								draws: stratum.drawn ?? stratum.observed,
								left_out: left,
								...(period.shares
									? {
											version: period.version,
											shares: Object.fromEntries(
												period.live.map((key) => [key, period.shares?.[key] ?? 0]),
											),
										}
									: {}),
							};
						}),
					}
				: {}),
			bias_risk,
			// Those left out as bots, and the split's check before they were (§5.18).
			bots: {
				excluded,
				sample_ratio_mismatch_with_bots: cut
					? stratifiedSampleRatioMismatch(strataOf(true))
					: sampleRatioMismatch(
							observedWithBots,
							shares,
							drawnOf(observedWithBots, squaresWithBots),
						),
			},
			// As a saved experiment's results say it: what is counted, held out, and each segment's.
			...(scope.cookieless === "control"
				? {
						cookieless: {
							mode: "control",
							units: "stable",
							held_out: segments.cookieless,
							exposed: segments,
							segments: bySegment,
						},
					}
				: scope.cookieless !== undefined && countsVisitDays(scope.cookieless)
					? {
							cookieless: {
								mode: scope.cookieless,
								units: "stable_and_visit_days",
								exposed: segments,
								segments: bySegment,
							},
						}
					: {}),
		},
		meta,
	};
}

/**
 * An experiment question's scope, and its metric where it has one, as its
 * results read them: what a variant's recordings and heatmap (§5.18,
 * `variantviews.ts`) read who is in each variant by, and converted by.
 */
export function readExperimentScope(
	question: ExperimentExposuresQuestion,
	answering: Answering,
	metric?: ExperimentQuestion["metric"],
): { scope: ExperimentScope; metric?: ExperimentMetric; setting: Setting } {
	const setting = settingOf(question, answering);
	const arms = armsOf(question, answering.flag);
	const scope = scopeOf(question, setting, answering, arms, false);
	if (metric === undefined) return { scope, setting };
	const asked = { ...question, kind: "experiment" as const, metric };
	return { scope, metric: metricOf(asked, setting, answering).metric, setting };
}
