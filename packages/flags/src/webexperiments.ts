/**
 * PostHog's web experiments (`posthog/api/web_experiment.py` at `6e7cc9f`;
 * API.md §5.21): an experiment posthog-js runs on the page itself, each
 * variant a list of changes to elements, kept with the project's flags.
 *
 * PostHog's is an `Experiment` row of type `web` tied to a multivariate
 * flag; here its flag is Rules v2, one `experiment` rule named by the
 * experiment's id, whose variants are the experiment's, each worth its key,
 * so posthog-js reads the variant from the flag as it does from PostHog's.
 * Off until it launches, as PostHog's is; its results are the `experiment`
 * question's (§5.18), whose exposures are the `$feature_flag_called` events
 * posthog-js sends as it reads the flag.
 *
 * Checked as PostHog's `WebExperimentsAPISerializer.validate` checks one, in
 * its words; launched and ended as PostHog's experiments API launches and
 * ends one (`products/experiments/backend/experiment_service.py`).
 */

import type { ConfigProblem } from "./config.ts";
import type { StoredExperiment } from "./experiments.ts";
import { slugify } from "./features.ts";
import type { FlagFields, StoredFlag } from "./store.ts";
import { drfIso, randomHex, truthy } from "./surveys.ts";
import type { Config, Experiment as ExperimentRule } from "./types.ts";

type Json = Record<string, unknown>;

export interface StoredWebExperiment {
	/** An integer, one sequence per project, never reused: posthog-js previews name it. */
	id: number;
	name: string;
	/** Each variant by key: its share, its changes to the page, and whatever else was sent. */
	variants: Record<string, Json>;
	feature_flag_id: number;
	/** Its flag's key as made, which does not change: a deleted flag's is served tombstoned. */
	feature_flag_key: string;
	start_date: number | null;
	end_date: number | null;
	created_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
	/** The server id of the rule it reads (API.md §5.39); before it had one, the rule its id names. */
	flag_rule_id?: string | null;
	/** Archived or deleted through `/v0/experiments`: posthog-js no longer reads it. */
	archived?: boolean;
	deleted?: boolean;
}

/**
 * A web experiment as `/v0/web_experiments` and posthog-js read it: a saved
 * experiment of type `web` (API.md §5.39), as PostHog's `WebExperiment` is a
 * proxy of its `Experiment`.
 */
export function webViewOf(experiment: StoredExperiment): StoredWebExperiment {
	return {
		id: experiment.id,
		name: experiment.name,
		variants: structuredClone(experiment.web_variants ?? {}),
		feature_flag_id: experiment.feature_flag_id ?? 0,
		feature_flag_key: experiment.feature_flag_key,
		start_date: experiment.start_date,
		end_date: experiment.end_date,
		created_at: experiment.created_at,
		created_by: experiment.created_by,
		flag_rule_id: experiment.flag_rule_id,
		archived: experiment.archived,
		deleted: experiment.deleted,
	};
}

export interface WebExperimentFields {
	name?: string;
	variants?: unknown;
	/**
	 * Its flag's share enrolled, where the write is a limited credential's:
	 * the agent policy's first rung (API.md §5.45). Everyone otherwise, as
	 * PostHog's. Not a field the API takes.
	 */
	rollout_percentage?: number;
}

export type WebExperimentStatus = "draft" | "running" | "stopped";

/** PostHog's experiment status, from its dates. */
export function webExperimentStatus(experiment: StoredWebExperiment): WebExperimentStatus {
	if (experiment.start_date === null) return "draft";
	return experiment.end_date === null ? "running" : "stopped";
}

/** The longest flag key: PostHog's column's, and the flags API's. */
const FLAG_KEY_LENGTH = 400;

/** What PostHog refuses in a change's text or markup: `_XSS_PATTERNS`, the first match said. */
const XSS_PATTERNS: Array<[RegExp, string]> = [
	[/<script[^>]*>/i, "contains disallowed <script> tags"],
	[/<\/script>/i, "contains disallowed </script> tags"],
	[/\son\w+\s*=/i, "contains disallowed event handlers (onclick, onerror, etc.)"],
	[/javascript\s*:/i, "contains disallowed javascript: protocol"],
	[/data\s*:\s*text\/html/i, "contains disallowed data:text/html"],
	[/<iframe[^>]*>/i, "contains disallowed <iframe> tags"],
	[/<(object|embed)[^>]*>/i, "contains disallowed <object> or <embed> tags"],
];

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `validate`: the variants every write sends, a control among them, each
 * with a share, and each change of a variant not the control with a
 * selector and no script in its text or markup. Changes that are not a list
 * PostHog fails on, and posthog-js too: refused.
 */
export function variantsProblem(variants: unknown): string | null {
	if (variants === undefined || variants === null) return "Experiment does not have any variants";
	if (!isObject(variants)) {
		// An empty one is asked for its control, as Python asks `"control" in []`.
		return truthy(variants)
			? "Experiment variants should be a dictionary of keys -> transforms"
			: "Experiment should contain a control variant";
	}
	if (!Object.hasOwn(variants, "control")) return "Experiment should contain a control variant";
	for (const [name, variant] of Object.entries(variants)) {
		const share = isObject(variant) ? variant.rollout_percentage : undefined;
		if (share === undefined || share === null) {
			return `Experiment variant '${name}' does not have any rollout percentage`;
		}
		if (name === "control") continue;
		const transforms = (variant as Json).transforms ?? [];
		if (!Array.isArray(transforms))
			return `Experiment variant '${name}' transforms should be a list`;
		for (const [index, transform] of transforms.entries()) {
			if (!isObject(transform) || transform.selector === undefined || transform.selector === null) {
				return `Experiment transform [$${index}] variant '${name}' does not have a valid selector`;
			}
			for (const field of ["text", "html"]) {
				const value = transform[field];
				if (typeof value !== "string") continue;
				const hit = XSS_PATTERNS.find(([pattern]) => pattern.test(value));
				if (hit) return `Transform ${field} in variant '${name}' ${hit[1]}`;
			}
		}
	}
	return null;
}

/** The flag's variants, from the experiment's, in its order: each its key, its share, and its key as its value. */
const ruleVariants = (variants: Record<string, Json>) =>
	Object.entries(variants).map(([key, variant]) => ({
		key,
		weight: variant.rollout_percentage,
		value: key,
	}));

/** A new web experiment's flag: everyone in, unless a limited credential makes it, split by its variants. */
export function webExperimentFilters(
	id: number,
	variants: Record<string, Json>,
	rollout = 100,
): Json {
	return {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: id,
				paused: false,
				targeting: { properties: [] },
				rollout_percentage: rollout,
				on_rollout_miss: "continue",
				assignment_algorithm: "sha1_60_v1",
				variants: ruleVariants(variants),
			},
		],
	};
}

/** `get_feature_flag_name`: Django's slug of the name, and ten hex digits. */
export function webExperimentFlagKey(name: string): string {
	return slugify(
		`${name.replaceAll(" ", "-").toLowerCase()}-web-experiment-feature-${randomHex()}`,
	);
}

/** The flag's rule for this experiment: the experiment rule its id names. */
export function experimentRule(
	flag: StoredFlag | undefined,
	experimentId: number,
): ExperimentRule | undefined {
	return flag?.filters.rules.find(
		(rule): rule is ExperimentRule =>
			rule.rule_type === "experiment" && rule.experiment_id === experimentId,
	);
}

/** The rule a web experiment reads: by its server id, else the one its id names. */
function webRule(
	flag: StoredFlag | undefined,
	experiment: Pick<StoredWebExperiment, "id" | "flag_rule_id">,
): ExperimentRule | undefined {
	if (experiment.flag_rule_id) {
		return flag?.filters.rules.find(
			(rule): rule is ExperimentRule =>
				rule.rule_type === "experiment" && rule.id === experiment.flag_rule_id,
		);
	}
	return experimentRule(flag, experiment.id);
}

export type WebExperimentFlagWrite =
	| { op: "create"; key: string; fields: FlagFields }
	| { op: "update"; id: number; fields: FlagFields };

export interface WebExperimentPlan {
	experiment: StoredWebExperiment;
	flag: WebExperimentFlagWrite | null;
}

export type WebExperimentRefusal =
	| { status: 400; problems: ConfigProblem[] }
	| { status: 409; detail: string };

const problem = (attr: string, detail: string) => ({
	refused: {
		status: 400 as const,
		problems: [{ code: "invalid" as ConfigProblem["code"], attr, detail }],
	},
});

/** What the flags API's refusals read of an experiment, saved or web. */
export type FlagReader = Pick<StoredWebExperiment, "id" | "name" | "start_date" | "end_date"> & {
	feature_flag_id: number | null;
	deleted?: boolean;
};

/** How PostHog names running experiments in a refusal: `"Name" (ID: 7)`. */
const namedExperiment = (experiment: FlagReader) => `"${experiment.name}" (ID: ${experiment.id})`;

/** The variant keys of a flag's experiment rules, each once, in order. */
const experimentKeys = (config: Config) => [
	...new Set(
		config.rules.flatMap((rule) =>
			rule.rule_type === "experiment" ? rule.variants.map((variant) => variant.key) : [],
		),
	),
];

/**
 * PostHog's flag serializer's refusal of a change that drops a variant a
 * running experiment reads, from any of the flag's experiment rules. Null
 * while none of them runs, or none goes.
 */
function droppedVariantsRefusal(
	before: Config,
	after: Config,
	running: readonly FlagReader[],
	attr: string,
): WebExperimentRefusal | null {
	if (running.length === 0) return null;
	const kept = new Set(experimentKeys(after));
	const dropped = experimentKeys(before).filter((key) => !kept.has(key));
	if (dropped.length === 0) return null;
	return problem(
		attr,
		`Cannot remove variant(s) ${dropped.map((key) => `'${key}'`).join(", ")} from a feature flag that is linked to running experiment(s): ${running.map(namedExperiment).join(", ")}. Please stop the experiment(s) before removing variants.`,
	).refused;
}

/** The running experiments whose flag this is, not deleted: PostHog's `experiment_set.filter(deleted=False)`, running. */
const runningOn = (flag: StoredFlag, experiments: readonly FlagReader[]) =>
	experiments.filter(
		(experiment) =>
			experiment.feature_flag_id === flag.id &&
			experiment.deleted !== true &&
			experiment.start_date !== null &&
			experiment.end_date === null,
	);

/**
 * A write through the flags API to a running experiment's flag — a saved
 * one's or a web one's — that PostHog's flag serializer refuses: deleting
 * it, or, its filters as checked, dropping a variant. Draft and ended ones'
 * flags are free.
 */
export function webExperimentFlagRefusal(
	flag: StoredFlag,
	experiments: readonly FlagReader[],
	change: { deleting: true } | { filters: Config | undefined },
): WebExperimentRefusal | null {
	const running = runningOn(flag, experiments);
	if (running.length === 0) return null;
	if ("deleting" in change) {
		return problem(
			"key",
			`Cannot delete a feature flag that is linked to running experiment(s): ${running.map(namedExperiment).join(", ")}. Please stop the experiment(s) before deleting the flag.`,
		).refused;
	}
	if (change.filters === undefined) return null;
	return droppedVariantsRefusal(flag.filters, change.filters, running, "filters");
}

export interface WebExperimentContext {
	current: StoredWebExperiment | null;
	/** The project's flags not deleted. */
	flags: readonly StoredFlag[];
	now: number;
	by: string;
	/** A new experiment's id, the project's next. */
	id: number;
}

/**
 * A create or a change, planned. Every write sends the variants, checked.
 * Made, it is a draft, with its flag, off. Changed, its flag's experiment
 * rule takes the variants and their shares, as PostHog's `update` rewrites
 * the flag's; the rest of the flag is kept. A deleted flag is left as it is.
 */
export function planWebExperiment(
	fields: WebExperimentFields,
	ctx: WebExperimentContext,
): { plan: WebExperimentPlan } | { refused: WebExperimentRefusal } {
	const wrong = variantsProblem(fields.variants);
	if (wrong) return problem("variants", wrong);
	const variants = fields.variants as Record<string, Json>;
	const { current } = ctx;
	if (!current) {
		const name = fields.name as string;
		const key = webExperimentFlagKey(name);
		if (key.length > FLAG_KEY_LENGTH) {
			return problem(
				"name",
				`Too long for its flag's key, made from it, which would be longer than ${FLAG_KEY_LENGTH} characters.`,
			);
		}
		return {
			plan: {
				experiment: {
					id: ctx.id,
					name,
					variants,
					feature_flag_id: 0,
					feature_flag_key: key,
					start_date: null,
					end_date: null,
					created_at: ctx.now,
					created_by: ctx.by,
				},
				flag: {
					op: "create",
					key,
					fields: {
						name: `Feature Flag for Experiment ${name}`,
						filters: webExperimentFilters(ctx.id, variants, fields.rollout_percentage),
						active: false,
					},
				},
			},
		};
	}
	const experiment: StoredWebExperiment = { ...structuredClone(current), variants };
	if (fields.name !== undefined) experiment.name = fields.name;
	const flag = ctx.flags.find((one) => one.id === current.feature_flag_id);
	if (!flag) return { plan: { experiment, flag: null } };
	const rule = webRule(flag, current);
	if (!rule) {
		return {
			refused: {
				status: 409,
				detail: `The flag ${flag.key} no longer has this experiment's rule, the experiment rule with experiment_id ${current.id}: give it back through the flags API, or make a new web experiment.`,
			},
		};
	}
	const rules = flag.filters.rules.map((one) =>
		one === rule ? { ...one, variants: ruleVariants(variants) } : one,
	);
	const filters = { ...flag.filters, rules } as Config;
	const dropped = droppedVariantsRefusal(
		flag.filters,
		filters,
		runningOn(flag, [current]),
		"variants",
	);
	if (dropped) return { refused: dropped };
	return {
		plan: { experiment, flag: { op: "update", id: flag.id, fields: { filters } } },
	};
}

/**
 * A launch or an end, as PostHog's experiments API launches and ends one: a
 * draft starts now, its flag on; a running one ends now, its flag left as it
 * is, so people keep the variant they have.
 */
export function planWebExperimentLifecycle(
	current: StoredWebExperiment,
	change: "launch" | "end",
	flags: readonly StoredFlag[],
	now: number,
): { plan: WebExperimentPlan } | { refused: WebExperimentRefusal } {
	const status = webExperimentStatus(current);
	const experiment = structuredClone(current);
	if (change === "end") {
		if (status === "draft") return problem("end_date", "Experiment has not been launched yet.");
		if (status === "stopped") return problem("end_date", "Experiment has already ended.");
		experiment.end_date = now;
		return { plan: { experiment, flag: null } };
	}
	if (status !== "draft") return problem("start_date", "Experiment has already been launched.");
	const flag = flags.find((one) => one.id === current.feature_flag_id);
	if (!flag) {
		return problem(
			"start_date",
			"Experiment cannot be launched because its feature flag has been deleted.",
		);
	}
	const keys = webRule(flag, current)?.variants.map((variant) => variant.key) ?? [];
	if (keys.length < 2) {
		return problem(
			"start_date",
			"Feature flag must have at least 2 variants (a baseline and at least one test variant)",
		);
	}
	if (!keys.includes("control")) {
		return problem("start_date", "Web experiments require a variant with key 'control'");
	}
	experiment.start_date = now;
	return {
		plan: { experiment, flag: { op: "update", id: flag.id, fields: { active: true } } },
	};
}

/** Its flag's key as PostHog gives it: a deleted flag's tombstoned, which no flag can have. */
const flagKeyOf = (experiment: StoredWebExperiment, flag: StoredFlag | undefined) =>
	flag ? flag.key : `${experiment.feature_flag_key}:deleted:${experiment.feature_flag_id}`;

/**
 * Its variants as PostHog gives them (`_get_corrected_variants`): its
 * flag's, in the flag's order, each with the flag's share and whatever else
 * the experiment keeps of it; as kept where the flag has none.
 */
function correctedVariants(experiment: StoredWebExperiment, flag: StoredFlag | undefined): Json {
	const rule = webRule(flag, experiment);
	if (!rule || rule.variants.length === 0) return experiment.variants;
	return Object.fromEntries(
		rule.variants.map((variant) => {
			const kept = experiment.variants[variant.key];
			const { rollout_percentage: _share, ...rest } = isObject(kept) ? kept : {};
			return [variant.key, { rollout_percentage: variant.weight, ...rest }];
		}),
	);
}

/** A web experiment as PostHog's `WebExperimentsAPISerializer` gives one. */
export function webExperimentJson(
	experiment: StoredWebExperiment,
	flags: ReadonlyMap<number, StoredFlag>,
	iso: (ms: number) => string = drfIso,
): Json {
	const flag = flags.get(experiment.feature_flag_id);
	return {
		id: experiment.id,
		name: experiment.name,
		created_at: iso(experiment.created_at),
		feature_flag_key: flagKeyOf(experiment, flag),
		variants: correctedVariants(experiment, flag),
	};
}

/** Newest first, as PostHog orders them: by when made, then by id. */
export const newestExperimentFirst = (a: StoredWebExperiment, b: StoredWebExperiment) =>
	b.created_at - a.created_at || b.id - a.id;

/**
 * What posthog-js reads from `/api/web_experiments`: the drafts and running
 * experiments, newest first, none archived or deleted
 * (`posthog/api/web_experiment.py`).
 */
export function sdkWebExperiments(
	experiments: readonly StoredWebExperiment[],
	flags: readonly StoredFlag[],
): Json[] {
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	return experiments
		.filter(
			(experiment) =>
				webExperimentStatus(experiment) !== "stopped" &&
				experiment.archived !== true &&
				experiment.deleted !== true,
		)
		.sort(newestExperimentFirst)
		.map((experiment) => webExperimentJson(experiment, byId));
}
