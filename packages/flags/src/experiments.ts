/**
 * Saved experiments (API.md §5.39): PostHog's experiment objects
 * (`products/experiments/backend` at `019dfc5109`, its MIT model, service and
 * tests), kept in the project's flags object beside the Rules v2 rule each
 * reads, so an action and its flag write are one transaction.
 *
 * - **An experiment** reads one `experiment` rule of one flag, by the rule's
 *   server id; two may read the same rule, as PostHog's may share a flag.
 *   On another service's flag (`external`), it keeps no flag: its variants
 *   and their shares are its own, and only its dates move.
 * - **Its lifecycle** writes its rule as PostHog's writes its flag: launch
 *   turns the flag on and the rule unpaused, and takes the rule's
 *   **snapshot**; pause and resume set the rule's `paused`; ship rewrites the
 *   rule's weights to 100/0. End, reset and delete leave the flag alone.
 * - **Web experiments** are experiments of type `web`, as PostHog's are a
 *   proxy of its experiments: one table, one id sequence.
 * - **Shared metrics** are a live reference, PostHog's: an edit reaches
 *   every experiment linking one. **Holdouts** are a share of the project's
 *   people every rule naming one holds out.
 *
 * This file is the experiments' own checks and plans, pure: what a write
 * does to an experiment and to the flags it reads, or why it is refused, in
 * PostHog's words. `experimentdesk.ts` keeps them and writes the flags.
 */

import {
	type ArmPrior,
	type BanditDoc,
	type BanditScheduleOf,
	type BanditStep,
	versionOf,
} from "./bandit.ts";
import {
	type ArmStat,
	candidateProblem,
	plannedAdd,
	withCandidate,
	withStats,
} from "./optimizer.ts";
import type { ConfigProblem } from "./config.ts";
import { DEFAULT_STRICT_COUNTRIES } from "./contextual.ts";
import {
	isRouterRule,
	readRoutes,
	readTargets,
	ROUTER_CONTROL,
	routedKeys,
	routerConfig,
	routerRules,
	routesOf,
	targetsOf,
} from "./routers.ts";
import type { FlagFields, StoredFlag } from "./store.ts";
import type { FlagOwner } from "./surveys.ts";
import type {
	Config,
	CookielessTreatmentOf,
	Experiment as ExperimentRule,
	FlagValue,
} from "./types.ts";

export type Json = Record<string, unknown>;

/**
 * `product`, `web` (posthog-js changes the page, API.md §5.21), `slot`
 * (Plovent's: a Generative Slot's variants, its flag's values the slot's
 * props, checked against the deployed catalogue, §5.52), or `router`
 * (Plovent's: a variant for each audience the request names, against a
 * holdout, §5.62, `routers.ts`).
 */
export const EXPERIMENT_TYPES = ["product", "web", "slot", "router"] as const;
export type ExperimentType = (typeof EXPERIMENT_TYPES)[number];

/** PostHog's `Experiment.conclusion` choices. */
export const CONCLUSIONS = ["won", "lost", "inconclusive", "stopped_early", "invalid"] as const;
export type Conclusion = (typeof CONCLUSIONS)[number];

/**
 * How an experiment treats cookieless visitors (API.md §5.46): `control`,
 * the default, gives them its control and counts none of them; `visit_days`
 * splits them by their daily hash, each visitor's day one participant, for
 * goals reached that day; `visits` draws each visit's variant at random where
 * the project keeps visits (`consent_visit_countries`: the UK, France, the
 * Netherlands and Switzerland by default), keeps it in a session cookie
 * holding nothing but the experiment's id and the variant, and counts them as
 * `visit_days` does; elsewhere it gives them its control. `links`, a
 * router's alone (§5.62), draws a cookieless visitor's route at random and
 * carries it in the site's own links' `plv_rt`, nothing kept on the device,
 * wherever their client carries it.
 */
export const COOKIELESS_TREATMENTS = ["control", "visit_days", "visits", "links"] as const;
export type CookielessTreatment = (typeof COOKIELESS_TREATMENTS)[number];

/**
 * Whether a router carries a cookieless visitor's route in the site's own
 * links (§5.62, `cookieless: "links"`): a router saved so; never another
 * experiment.
 */
export function carriesLinks(experiment: {
	cookieless?: CookielessTreatment | undefined;
	type?: ExperimentType | undefined;
}): boolean {
	return experiment.type === "router" && experiment.cookieless === "links";
}

/**
 * How an experiment treats cookieless visitors now, whatever it was saved
 * with: `visit_days` is retired (2026-11-23), as it split visitors not yet
 * asked by a hash of their address and browser, which regulators read as
 * needing consent where it is asked, and is run as `visits`; a router keeps
 * no visit, so its `visits` (or `visit_days`) is `control`; and one saved
 * before any said is `control`.
 */
export function cookielessOf(experiment: {
	cookieless?: CookielessTreatment | undefined;
	type?: ExperimentType | undefined;
}): "control" | "visits" {
	const saved = experiment.cookieless ?? "control";
	if (saved === "control" || saved === "links" || experiment.type === "router") return "control";
	return "visits";
}

/** Where an experiment stands: PostHog's `status_label`, less `exposure_frozen`. */
export type ExperimentStatus = "draft" | "running" | "paused" | "stopped";

/** A variant and its share of the split, as the API writes and reads them: PostHog's `rollout_percentage`. */
export interface VariantShare {
	key: string;
	rollout_percentage: number;
}

/**
 * A metric as an experiment keeps it: the `experiment` question's `metric`
 * (API.md §5.18), with what names it — its `uuid`, the server's, a `name`
 * and a `goal` — and the `breakdowns` it is asked with.
 */
export interface MetricDoc {
	uuid: string;
	name?: string | null;
	/** PostHog's `goal`: whether more is better, which the significance event reads. */
	goal?: "increase" | "decrease";
	breakdowns?: Json[];
	type: "mean" | "funnel" | "ratio" | "retention";
	[field: string]: unknown;
}

/** An experiment's link to a shared metric: PostHog's `ExperimentToSavedMetric`, its metadata flat. */
export interface MetricLink {
	breakdown_limit?: number;
	breakdown_attribution?: "first_touch" | "last_touch" | "step";
	breakdown_attribution_step?: number;
	id: number;
	type: "primary" | "secondary";
	breakdowns?: Json[];
}

/**
 * The rule as it was split while the experiment ran: written at launch, and
 * by the experiment's own changes while it runs, never by ship or the flags
 * API. PostHog's planned `feature_flag_rule_snapshot`.
 */
export interface Snapshot {
	experiment_id: number;
	variants: { key: string; weight: number; value: FlagValue }[];
	rollout_percentage: number;
	holdout: { id: number; exclusion_percentage: number } | null;
	aggregation_group_type_index: number | null;
}

export interface StoredExperiment {
	/** One sequence per project, web experiments' too, never reused. */
	id: number;
	type: ExperimentType;
	name: string;
	description: string | null;
	/** Its flag; null on another service's flag. */
	feature_flag_id: number | null;
	/** Its flag's key as made, which does not change. */
	feature_flag_key: string;
	/** The server id of the rule it reads: PostHog's `feature_flag_rule_id`. Null on another service's flag. */
	flag_rule_id: string | null;
	external: boolean;
	/** On another service's flag: its variants and the share each is expected to have. */
	external_variants: VariantShare[] | null;
	/** On another service's flag: the group type it exposes, where it splits groups. */
	aggregation_group_type_index: number | null;
	/** A web experiment's variants: each key's share and its changes to the page (API.md §5.21). */
	web_variants: Record<string, Json> | null;
	holdout_id: number | null;
	start_date: number | null;
	end_date: number | null;
	archived: boolean;
	deleted: boolean;
	conclusion: Conclusion | null;
	conclusion_comment: string | null;
	metrics: MetricDoc[];
	metrics_secondary: MetricDoc[];
	saved_metrics: MetricLink[];
	primary_metrics_ordered_uuids: string[] | null;
	secondary_metrics_ordered_uuids: string[] | null;
	excluded_variants: string[] | null;
	exposure: Json | null;
	activation: Json | null;
	multiple_variants: "exclude" | "first_seen";
	/** Plovent's: how it treats cookieless visitors. Absent in one kept before, which is `control`. */
	cookieless?: CookielessTreatment;
	filter_test_accounts: boolean;
	stats: Json;
	baseline: string | null;
	only_matured: boolean;
	/**
	 * PostHog's running-time calculator state: `minimum_detectable_effect`, and
	 * `recommended_sample_size` and `recommended_running_time`, which Plovent
	 * keeps from its estimate at launch. Absent in one kept before, which is `{}`.
	 */
	running_time_calculation?: Json;
	/** Plovent's: days after which an undecided one is a final `inconclusive`; null for none. */
	max_duration_days?: number | null;
	exposure_cohort: number | null;
	tags: string[];
	/**
	 * Plovent's (API.md §5.45): the variants its guardrails cut while it ran,
	 * each with when and why. Whoever its split gives one is shown the
	 * control, unsplit and uncounted; those exposed to it before stay its own
	 * in the results. Absent in one kept before, which is none; one restored
	 * is kept, with when and by whom.
	 */
	cut_variants?: VariantCut[];
	/**
	 * Plovent's (API.md §5.54): the soak its ship started, the shipped variant
	 * served to everyone its rule reaches for `SOAK_DAYS` with its guardrails
	 * on before it may graduate. Absent before a ship, and in one shipped
	 * before soaks were kept.
	 */
	soak?: Soak;
	/**
	 * Plovent's (API.md §5.59): a bandit's settings and its split's versions,
	 * where its split moves toward its better variants (`bandit.ts`). Absent
	 * for a fixed split.
	 */
	bandit?: BanditDoc;
	/**
	 * Plovent's (API.md §5.62): a router's slot, where it routes one, and its
	 * target routes. Its routes are its flag's rules (`routesOf`).
	 */
	router?: { slot: string | null; targets: string[] };
	snapshot: Snapshot | null;
	version: number;
	created_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
	updated_at: number;
}

/** A variant cut by an experiment's guardrails (API.md §5.45). */
export interface VariantCut {
	key: string;
	/** When it was cut. */
	at: number;
	/** Why, in words: the guardrail's breach. */
	reason: string;
	/** When a person restored it, and who; null while it stays cut. */
	restored_at: number | null;
	restored_by: string | null;
}

/** How long a ship soaks before its flag may graduate (API.md §5.54): a week, guardrails on. */
export const SOAK_DAYS = 7;
const DAY_MS = 86_400_000;

/** A ship's soak: the variant shipped, and when its soak started and ends. */
export interface Soak {
	variant: string;
	started_at: number;
	ends_at: number;
}

/** The variants an experiment's guardrails cut that stay cut. */
export const cutVariantsOf = (experiment: Pick<StoredExperiment, "cut_variants">): string[] =>
	(experiment.cut_variants ?? []).filter((cut) => cut.restored_at === null).map((cut) => cut.key);

/** A shared metric: PostHog's `ExperimentSavedMetric`. */
export interface StoredSavedMetric {
	id: number;
	name: string;
	description: string | null;
	/** One metric, as an experiment keeps one, its `uuid` the server's. */
	metric: MetricDoc;
	tags: string[];
	created_at: number;
	created_by: string;
	updated_at: number;
}

/** A holdout: PostHog's `ExperimentHoldout`, its exclusion a share. */
export interface StoredHoldout {
	/** The holdout id every rule naming it carries. */
	id: number;
	name: string;
	description: string | null;
	exclusion_percentage: number;
	created_at: number;
	created_by: string;
	updated_at: number;
}

/** What a write sends of an experiment: the API's body, checked for its shape. */
export interface ExperimentFields {
	name?: string;
	description?: string | null;
	type?: ExperimentType;
	feature_flag_key?: string;
	/** Made only: which of an existing flag's experiment rules, where it has several. */
	experiment_id?: number;
	/** Made only: the flag is another service's. */
	external?: boolean;
	/** Made only, of a `slot` experiment or a `router`: the slot it renders (§5.52, §5.62), named on its rules' `metadata`. */
	slot?: string;
	/**
	 * A router's routes (§5.62, `readRoutes`): each `{key, name?, conditions,
	 * variant | variants}`. With `route_values`, each routed variant's value
	 * where it routes a slot, made by the API from the slot's live variants.
	 */
	routes?: Json[];
	route_values?: Record<string, FlagValue>;
	/** A router's target routes: where a request tagged by an ad is expected to land. */
	targets?: string[] | null;
	/**
	 * Each a key and its share; a `slot` experiment's each with its `value`
	 * too, made by the API from its props and checked against the catalogue.
	 */
	variants?: Json[];
	rollout_percentage?: number;
	aggregation_group_type_index?: number | null;
	holdout_id?: number | null;
	start_date?: number | null;
	end_date?: number | null;
	metrics?: Json[] | null;
	metrics_secondary?: Json[] | null;
	saved_metrics?: MetricLink[] | null;
	primary_metrics_ordered_uuids?: string[] | null;
	secondary_metrics_ordered_uuids?: string[] | null;
	excluded_variants?: string[] | null;
	exposure?: Json | null;
	activation?: Json | null;
	multiple_variants?: "exclude" | "first_seen";
	cookieless?: CookielessTreatment;
	filter_test_accounts?: boolean;
	stats?: Json | null;
	baseline?: string | null;
	only_matured?: boolean;
	running_time_calculation?: Json | null;
	max_duration_days?: number | null;
	conclusion?: Conclusion | null;
	conclusion_comment?: string | null;
	archived?: boolean;
	deleted?: boolean;
	tags?: string[];
	/**
	 * Plovent's (§5.59): its split adapts, as a bandit, with these settings
	 * (`{}` for the defaults), a draft's; null makes it a fixed split again.
	 * Once launched, only `{paused}`: a person stops it adapting, or lets it go on.
	 */
	bandit?: Json | null;
	/** Changed only: the version the writer read; another is a conflict. */
	version?: number | null;
	/** Changed only: a running experiment's flag config is written only when this says so. */
	update_feature_flag_params?: boolean;
}

/** Why a write was refused: what was sent (400), or what is there (409). */
export type ExperimentRefusal =
	| { status: 400; problems: ConfigProblem[] }
	| { status: 409; detail: string; extra?: Json };

/** A flag write an experiment's write takes: made with it, or changed. */
export type ExperimentFlagWrite =
	| { op: "create"; key: string; fields: FlagFields }
	| { op: "update"; id: number; fields: FlagFields };

/** What an experiment's write comes to: the experiment as it will be kept, and its flag writes. */
export interface ExperimentPlan {
	experiment: StoredExperiment;
	flags: ExperimentFlagWrite[];
}

/** What planning reads: the project as it is now. */
export interface ExperimentContext {
	now: number;
	by: string;
	/** The project's flags not deleted. */
	flags: readonly StoredFlag[];
	/** Every experiment, deleted ones too. */
	experiments: readonly StoredExperiment[];
	savedMetrics: readonly StoredSavedMetric[];
	holdouts: readonly StoredHoldout[];
	/** What else owns each flag it owns: surveys' and early access features'. */
	owners: ReadonlyMap<number, FlagOwner>;
	/** A new experiment's id, the project's next. */
	nextId: number;
	/** A new metric's uuid. */
	uuid: () => string;
}

// ---------------------------------------------------------------------------
// PostHog's words.

export const SAID = {
	alreadyLaunched: "Experiment has already been launched.",
	notLaunched: "Experiment has not been launched yet.",
	alreadyEnded: "Experiment has already ended.",
	alreadyPaused: "Experiment is already paused.",
	notPaused: "Experiment is not paused.",
	alreadyDraft: "Experiment is already in draft state.",
	alreadyArchived: "Experiment is already archived.",
	notEnded: "Experiment must be ended before it can be archived.",
	notArchived: "Experiment is not archived.",
	flagDeleted: "Experiment cannot be launched because its feature flag has been deleted.",
	tooFewVariants:
		"Feature flag must have at least 2 variants (a baseline and at least one test variant)",
	tooManyVariants: "Feature flag must have at most 20 variants",
	webControl: "Web experiments require a variant with key 'control'",
	slotControl:
		"Slot experiments require a variant with key 'control', the code's own Default with its own props",
	noLinkedFlag: "Experiment does not have a linked feature flag.",
	restoreFlagDeleted:
		"Cannot restore experiment: the linked feature flag has been deleted. Restore the feature flag first, then restore the experiment.",
	dates: "End date must be after start date",
	runningFlagConfig:
		"This experiment is running. To change its flag config, send update_feature_flag_params=true (or edit the feature flag directly).",
	runningVariants: "Can't update feature_flag_variants on Experiment",
	runningHoldout: "Can't update holdout on running Experiment",
	savedMetricMissing: "Saved metric does not exist or does not belong to this project",
	conflict: "This experiment changed since you loaded it. Review the latest changes and try again.",
	noExposureFlag: "Experiment does not have a feature flag",
	noExposureStart: "Experiment does not have a start date",
	hasExposureCohort: "Experiment already has an exposure cohort",
	notStarted: "Experiment has not been started yet",
} as const;

/** How PostHog names what owns a flag (`ownership.py`). */
const OWNER_LABELS: Record<FlagOwner, string> = {
	experiment: "an experiment",
	survey: "a survey",
	product_tour: "a product tour",
	early_access_feature: "an early access feature",
};

const FLAG_KEY = /^[A-Za-z0-9_-]{1,400}$/;
const VARIANT_KEY = /^[a-zA-Z0-9_-]+$/;
export const MIN_VARIANTS = 2;
export const MAX_VARIANTS = 20;

/** The variants a new flag splits people between unless sent: PostHog's `DEFAULT_VARIANTS`. */
export const DEFAULT_VARIANTS: readonly VariantShare[] = [
	{ key: "control", rollout_percentage: 50 },
	{ key: "test", rollout_percentage: 50 },
];

/** A refusal of what was sent, at one field. */
export const refusal = (attr: string, detail: string): { refused: ExperimentRefusal } => ({
	refused: { status: 400, problems: [{ code: "invalid", attr, detail }] },
});

const conflicted = (detail: string, extra?: Json): { refused: ExperimentRefusal } => ({
	refused: { status: 409, detail, ...(extra ? { extra } : {}) },
});

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Reading an experiment.

export const isLaunched = (e: Pick<StoredExperiment, "start_date">) => e.start_date !== null;
export const isRunning = (e: Pick<StoredExperiment, "start_date" | "end_date">) =>
	e.start_date !== null && e.end_date === null;
export const isStopped = (e: Pick<StoredExperiment, "start_date" | "end_date">) =>
	e.start_date !== null && e.end_date !== null;

/** The experiment rule an experiment reads, on its flag: by its server id, else, before it had one, by its own id. */
export function ruleOf(
	experiment: Pick<StoredExperiment, "id" | "flag_rule_id">,
	flag: StoredFlag | undefined,
): ExperimentRule | undefined {
	if (!flag) return undefined;
	const rules = flag.filters.rules.filter(
		(rule): rule is ExperimentRule => rule.rule_type === "experiment",
	);
	if (experiment.flag_rule_id !== null)
		return rules.find((rule) => rule.id === experiment.flag_rule_id);
	return rules.find((rule) => rule.experiment_id === experiment.id);
}

/** Where it stands: PostHog's `status_label`, its pause the rule's. */
export function experimentStatus(
	experiment: StoredExperiment,
	rule: ExperimentRule | undefined,
): ExperimentStatus {
	if (experiment.start_date === null) return "draft";
	if (experiment.end_date !== null) return "stopped";
	return rule?.paused === true ? "paused" : "running";
}

/** Its variants and their shares: its rule's, else as last split, else its own on another service's flag. */
export function variantsOf(
	experiment: StoredExperiment,
	rule: ExperimentRule | undefined,
): VariantShare[] {
	if (experiment.external) return structuredClone(experiment.external_variants ?? []);
	const variants = rule?.variants ?? experiment.snapshot?.variants ?? [];
	return variants.map((variant) => ({ key: variant.key, rollout_percentage: variant.weight }));
}

/**
 * The running experiments' treatment of cookieless visitors, by the id their
 * rule carries: what `/flags` reads (API.md §5.46). A draft, an ended one,
 * another service's flag's and a group experiment's are not here: those
 * split everyone as they come.
 */
export function cookielessTreatments(
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
): Record<string, CookielessTreatmentOf> {
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const treatments: Record<string, CookielessTreatmentOf> = {};
	for (const experiment of experiments) {
		if (experiment.deleted || experiment.external || !isRunning(experiment)) continue;
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (!flag || !rule || flag.filters.aggregation_group_type_index !== undefined) continue;
		const cut = cutVariantsOf(experiment);
		// As it runs now (`cookielessOf`): `visit_days` retired, a router keeping no visit.
		treatments[String(rule.experiment_id)] = {
			mode: carriesLinks(experiment) ? "links" : cookielessOf(experiment),
			control: baselineKeyOf(
				experiment.baseline,
				rule.variants.map((variant) => variant.key),
			),
			...(cut.length > 0 ? { cut } : {}),
		};
	}
	return treatments;
}

/**
 * The variants still cut of each experiment ended unshipped whose rule still
 * splits on its flag, by the id the rule carries (API.md §5.45): an end
 * leaves the flag splitting as it was, and a variant its guardrails cut stays
 * shown the control, no one else moved, until a person restores it, a ship
 * replaces the split or a reset makes it a draft. Kept apart from
 * `cookielessTreatments`, whose ids are the running experiments a strict
 * country's visitors are held in.
 */
export function endedCuts(
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
): Record<string, string[]> {
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const cuts: Record<string, string[]> = {};
	for (const experiment of experiments) {
		if (experiment.deleted || experiment.external || !isStopped(experiment)) continue;
		// A ship serves its variant to everyone the rule splits: nothing is left to cut.
		if (experiment.soak) continue;
		const cut = cutVariantsOf(experiment);
		if (cut.length === 0) continue;
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (!flag || !rule || flag.filters.aggregation_group_type_index !== undefined) continue;
		cuts[String(rule.experiment_id)] = cut;
	}
	return cuts;
}

/** The baseline: the one set, else `control` where there is one, else the first. PostHog's `get_baseline_variant_key`. */
export function baselineKeyOf(baseline: string | null, keys: readonly string[]): string {
	if (baseline) return baseline;
	if (keys.length === 0 || keys.includes("control")) return "control";
	return keys[0] as string;
}

// ---------------------------------------------------------------------------
// Variants, as sent.

/**
 * PostHog's `_normalized_flag_variants`: a `Control` in another case is
 * `control` where no variant is exactly `control`, and `split_percent` is
 * read as `rollout_percentage`, winning over it.
 */
export function normalizedVariants(variants: readonly Json[]): Json[] {
	const copied = structuredClone(variants) as Json[];
	if (!copied.some((variant) => variant.key === "control")) {
		const capitalized = copied.find(
			(variant) =>
				typeof variant.key === "string" &&
				variant.key !== "control" &&
				variant.key.toLowerCase() === "control",
		);
		if (capitalized) capitalized.key = "control";
	}
	for (const variant of copied) {
		if (Object.hasOwn(variant, "split_percent")) {
			variant.rollout_percentage = variant.split_percent;
			delete variant.split_percent;
		}
	}
	return copied;
}

/** PostHog's `experiment_eligibility_error`: 2 to 20 variants. */
export function eligibilityProblem(count: number): string | null {
	if (count < MIN_VARIANTS) return SAID.tooFewVariants;
	if (count > MAX_VARIANTS) return SAID.tooManyVariants;
	return null;
}

/**
 * Variants as sent, made shares: each a key and a share, in order. What a
 * flag refuses of them — a key it cannot have, shares that do not add up —
 * its own check says, of the variants.
 */
function sharesOf(
	sent: readonly Json[],
): { shares: VariantShare[] } | { refused: ExperimentRefusal } {
	const problem = eligibilityProblem(sent.length);
	if (problem) return refusal("variants", problem);
	const shares: VariantShare[] = [];
	for (const [index, variant] of normalizedVariants(sent).entries()) {
		const share = variant.rollout_percentage;
		if (typeof variant.key !== "string" || !VARIANT_KEY.test(variant.key)) {
			return refusal(`variants[${index}].key`, "Must be letters, digits, _ and -.");
		}
		if (typeof share !== "number" || !Number.isFinite(share) || share < 0 || share > 100) {
			return refusal(`variants[${index}].rollout_percentage`, "Must be a number from 0 to 100.");
		}
		shares.push({ key: variant.key, rollout_percentage: share });
	}
	if (new Set(shares.map((share) => share.key)).size !== shares.length) {
		return refusal("variants", "Variant keys must be unique.");
	}
	const total = shares.reduce((sum, share) => sum + Math.round(share.rollout_percentage * 100), 0);
	if (total !== 10_000) return refusal("variants", "The weights must add up to exactly 100.");
	return { shares };
}

/** A rule's variants from shares: each worth its key, as a web experiment's are, or the value sent for it (a slot experiment's). */
const ruleVariants = (shares: readonly VariantShare[], values?: ReadonlyMap<string, FlagValue>) =>
	shares.map((share) => ({
		key: share.key,
		weight: share.rollout_percentage,
		value: values?.get(share.key) ?? share.key,
	}));

/** The values sent with variants, by key, where sent (a slot experiment's, made by the API). */
function sentValues(sent: readonly Json[] | undefined): Map<string, FlagValue> | undefined {
	if (!sent) return undefined;
	const values = new Map<string, FlagValue>();
	for (const variant of normalizedVariants(sent)) {
		if (typeof variant.key === "string" && variant.value !== undefined)
			values.set(variant.key, variant.value as FlagValue);
	}
	return values.size > 0 ? values : undefined;
}

/**
 * The variants' values as an SDK reports them: a string as itself, a
 * boolean as `true` or `false`. A number or an object PostHog's SDKs report
 * as `true`, so no variant could be told by it: the question refuses them.
 */
function valuesProblem(rule: ExperimentRule, key: string): string | null {
	// A slot experiment's values are its props: told apart by the variant keys Plovent's
	// own clients report (`$feature_flag_variant`), the only ones that render a slot.
	if (typeof rule.metadata?.slot === "string") return null;
	const reported = rule.variants.map((variant) =>
		typeof variant.value === "string" || typeof variant.value === "boolean"
			? String(variant.value)
			: null,
	);
	if (reported.includes(null)) {
		return `the flag \`${key}\`'s variants' values are numbers or objects, which PostHog's SDKs report as \`true\`: an experiment cannot tell its variants apart`;
	}
	if (new Set(reported).size !== reported.length) {
		return `two of the flag \`${key}\`'s variants have one value, which PostHog's SDKs report alike: an experiment cannot tell them apart`;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Settings PostHog checks against the variants.

/**
 * PostHog's `_validate_excluded_variant_keys`: known variants, not the
 * baseline nor a holdout's, and a test variant left.
 */
export function excludedProblem(
	excluded: readonly string[] | null,
	keys: readonly string[],
	baseline: string,
): string | null {
	if (!excluded || excluded.length === 0) return null;
	const holdouts = excluded.filter((key) => key.startsWith("holdout-"));
	if (holdouts.length > 0) {
		return `cannot exclude holdout pseudo-variants: ${pyList([...holdouts].sort())}`;
	}
	if (excluded.includes(baseline)) return `baseline variant cannot be excluded ('${baseline}')`;
	const unknown = [...new Set(excluded.filter((key) => !keys.includes(key)))].sort();
	if (unknown.length > 0) return `unknown variants for this experiment: ${pyList(unknown)}`;
	if (!keys.some((key) => !excluded.includes(key) && key !== baseline)) {
		return "at least one test variant must remain in analysis";
	}
	return null;
}

/** Python's `str(list)` of strings: `['a', 'b']`. */
const pyList = (items: readonly string[]) => `[${items.map((item) => `'${item}'`).join(", ")}]`;

/** PostHog's `validate_stats_config` of the baseline: one of the variants. */
export function baselineProblem(baseline: string | null, keys: readonly string[]): string | null {
	if (!baseline || keys.length === 0 || keys.includes(baseline)) return null;
	return `Invalid baseline: '${baseline}'. Must be one of: ${[...keys].sort().join(", ")}`;
}

/**
 * PostHog's `_materialize_baseline_variant_key`: without `control`, the
 * baseline is the first variant, which a later reorder would move; so the
 * one in effect is kept. `current` is the order before a change.
 */
export function pinnedBaseline(
	baseline: string | null,
	keys: readonly string[],
	current?: readonly string[],
): string | null {
	if (baseline) return baseline;
	if (keys.length === 0 || keys.includes("control")) return baseline;
	const effective = baselineKeyOf(null, current && current.length > 0 ? current : keys);
	return keys.includes(effective) ? effective : baseline;
}

// ---------------------------------------------------------------------------
// Metrics.

/**
 * A copy of the metrics with a unique uuid each: one missing, empty, or
 * seen already — in the other list, or a linked shared metric's — gets a
 * new one. PostHog's `_assign_uuids_to_metrics`.
 */
export function withUuids(
	metrics: readonly Json[],
	seen: Set<string>,
	uuid: () => string,
): MetricDoc[] {
	return metrics.map((metric) => {
		const copied = structuredClone(metric) as MetricDoc;
		const sent = copied.uuid;
		if (typeof sent !== "string" || sent === "" || seen.has(sent)) copied.uuid = uuid();
		seen.add(copied.uuid);
		return copied;
	});
}

/** PostHog's `_dedupe_metric_ordering`: each uuid once, the first kept. */
export const dedupedOrdering = (value: readonly string[] | null | undefined) =>
	value === null || value === undefined ? (value ?? null) : [...new Set(value)];

/** The uuids of the shared metrics links name. */
function linkedUuids(
	links: readonly MetricLink[],
	saved: readonly StoredSavedMetric[],
): Set<string> {
	const byId = new Map(saved.map((metric) => [metric.id, metric]));
	return new Set(links.flatMap((link) => byId.get(link.id)?.metric.uuid ?? []));
}

/** Links checked: each names a shared metric of the project's, once. */
export function linksProblem(
	links: readonly MetricLink[] | null | undefined,
	saved: readonly StoredSavedMetric[],
): string | null {
	if (!links) return null;
	const byId = new Map(saved.map((metric) => [metric.id, metric.metric]));
	const named = links.map((link) => link.id);
	if (new Set(named).size !== named.length || named.some((id) => !byId.has(id))) {
		return SAID.savedMetricMissing;
	}
	for (const link of links) {
		const metric = byId.get(link.id);
		if (
			!link.breakdowns?.length ||
			metric?.type !== "funnel" ||
			link.breakdown_attribution !== "step"
		)
			continue;
		const step = link.breakdown_attribution_step;
		if (step === undefined || !Array.isArray(metric.steps) || step > metric.steps.length)
			return "Choose step zero for exposure or a step in the linked funnel";
	}
	return null;
}

/** PostHog's tags: trimmed, lower case, each once, in order. */
export function normalizedTags(tags: readonly string[]): string[] {
	return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== ""))];
}

// ---------------------------------------------------------------------------
// Its flag.

/** A new experiment's flag: one experiment rule for everyone, its variants each worth its key. */
export function experimentFlagFilters(
	experimentId: number,
	shares: readonly VariantShare[],
	rollout: number,
	holdout: StoredHoldout | null,
	groupIndex: number | null,
	slot?: { key: string; values: ReadonlyMap<string, FlagValue> | undefined },
): Json {
	return {
		version: 2,
		// A slot experiment's values are objects: its control's `{slot}`, each test variant's props.
		return_type: slot ? "object" : "string",
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: experimentId,
				paused: false,
				targeting: { properties: [] },
				...(slot ? { metadata: { slot: slot.key } } : {}),
				rollout_percentage: rollout,
				on_rollout_miss: "continue",
				assignment_algorithm: "sha1_60_v1",
				variants: ruleVariants(shares, slot?.values),
				...(holdout
					? { holdout: { id: holdout.id, exclusion_percentage: holdout.exclusion_percentage } }
					: {}),
			},
		],
		...(groupIndex === null ? {} : { aggregation_group_type_index: groupIndex }),
	};
}

/** The flag's filters with its rule changed by `change`; null where the rule is gone. */
function withRule(
	flag: StoredFlag,
	rule: ExperimentRule,
	change: (rule: ExperimentRule) => ExperimentRule,
): Config {
	return {
		...flag.filters,
		rules: flag.filters.rules.map((one) => (one === rule ? change(one) : one)),
	};
}

/** The rule's holdout set to this one, or taken off. */
function holdingOut(rule: ExperimentRule, holdout: StoredHoldout | null): ExperimentRule {
	const { holdout: _held, ...rest } = rule;
	if (!holdout) return rest as ExperimentRule;
	const seed = rule.holdout?.id === holdout.id ? rule.holdout.seed : undefined;
	return {
		...rest,
		holdout: {
			id: holdout.id,
			exclusion_percentage: holdout.exclusion_percentage,
			...(seed === undefined ? {} : { seed }),
		} as ExperimentRule["holdout"] & object,
	};
}

/** The rule as the experiment's results read it: its split, rollout, holdout and group type. */
export function snapshotOf(rule: ExperimentRule, flag: StoredFlag): Snapshot {
	return {
		experiment_id: rule.experiment_id,
		variants: rule.variants.map((variant) => ({ ...variant })),
		rollout_percentage: rule.rollout_percentage,
		holdout: rule.holdout
			? { id: rule.holdout.id, exclusion_percentage: rule.holdout.exclusion_percentage }
			: null,
		aggregation_group_type_index: flag.filters.aggregation_group_type_index ?? null,
	};
}

/** A refusal for a flag that lost this experiment's rule: the web experiments' words. */
const ruleGone = (experiment: StoredExperiment, flag: StoredFlag) =>
	conflicted(
		`The flag ${flag.key} no longer has this experiment's rule${experiment.flag_rule_id ? `, ${experiment.flag_rule_id}` : `, the experiment rule with experiment_id ${experiment.id}`}: give it back through the flags API, or make a new experiment.`,
	);

/** A refusal for an action that needs a flag this experiment does not keep. */
const externalFlag = (action: string) =>
	conflicted(
		`This experiment's flag is another service's, which this server does not keep: ${action} it there`,
	);

/**
 * The adoption checks of a flag already there, PostHog's `_ensure_feature_flag`
 * and `assert_flag_available_for`: not another product's, and an experiment
 * rule of 2 to 20 variants whose values an SDK reports apart.
 */
function adopted(
	flag: StoredFlag,
	ctx: ExperimentContext,
	experimentId: number | undefined,
): { rule: ExperimentRule } | { refused: ExperimentRefusal } {
	const owner = ctx.owners.get(flag.id);
	if (owner && owner !== "experiment") {
		return refusal(
			"feature_flag_key",
			`The feature flag ${flag.key} already belongs to ${OWNER_LABELS[owner]}. Pick a different flag, or edit this one where it is already used.`,
		);
	}
	const rules = flag.filters.rules.filter(
		(rule): rule is ExperimentRule => rule.rule_type === "experiment",
	);
	let rule: ExperimentRule | undefined;
	if (experimentId !== undefined) {
		rule = rules.find((one) => one.experiment_id === experimentId);
		if (!rule) {
			return refusal(
				"experiment_id",
				`the flag \`${flag.key}\` has no experiment rule with the id ${experimentId}`,
			);
		}
	} else if (rules.length > 1) {
		return refusal(
			"experiment_id",
			`the flag \`${flag.key}\` has ${rules.length} experiment rules: \`experiment_id\` names one`,
		);
	} else rule = rules[0];
	if (!rule) return refusal("feature_flag_key", SAID.tooFewVariants);
	const problem = eligibilityProblem(rule.variants.length) ?? valuesProblem(rule, flag.key);
	if (problem) return refusal("feature_flag_key", problem);
	return { rule };
}

// ---------------------------------------------------------------------------
// Making one.

const EMPTY: Omit<
	StoredExperiment,
	"id" | "type" | "name" | "feature_flag_key" | "created_at" | "created_by" | "updated_at"
> = {
	description: null,
	feature_flag_id: null,
	flag_rule_id: null,
	external: false,
	external_variants: null,
	aggregation_group_type_index: null,
	web_variants: null,
	holdout_id: null,
	start_date: null,
	end_date: null,
	archived: false,
	deleted: false,
	conclusion: null,
	conclusion_comment: null,
	metrics: [],
	metrics_secondary: [],
	saved_metrics: [],
	primary_metrics_ordered_uuids: null,
	secondary_metrics_ordered_uuids: null,
	excluded_variants: null,
	exposure: null,
	activation: null,
	multiple_variants: "exclude",
	cookieless: "visits",
	filter_test_accounts: true,
	stats: {},
	baseline: null,
	only_matured: false,
	exposure_cohort: null,
	tags: [],
	snapshot: null,
	version: 0,
};

/** A new experiment as stored, before its flag is: every field as sent, or its default. */
export function newExperiment(
	fields: ExperimentFields,
	ctx: Pick<ExperimentContext, "now" | "by" | "nextId">,
): StoredExperiment {
	return {
		...structuredClone(EMPTY),
		id: ctx.nextId,
		type: fields.type ?? "product",
		name: fields.name ?? "",
		feature_flag_key: fields.feature_flag_key ?? "",
		created_at: ctx.now,
		created_by: ctx.by,
		updated_at: ctx.now,
	};
}

/** The settings any write may send, as kept. */
function applySettings(experiment: StoredExperiment, fields: ExperimentFields): void {
	if (fields.name !== undefined) experiment.name = fields.name;
	if (fields.description !== undefined) experiment.description = fields.description;
	if (fields.start_date !== undefined) experiment.start_date = fields.start_date;
	if (fields.end_date !== undefined) experiment.end_date = fields.end_date;
	if (fields.primary_metrics_ordered_uuids !== undefined) {
		experiment.primary_metrics_ordered_uuids = dedupedOrdering(
			fields.primary_metrics_ordered_uuids,
		);
	}
	if (fields.secondary_metrics_ordered_uuids !== undefined) {
		experiment.secondary_metrics_ordered_uuids = dedupedOrdering(
			fields.secondary_metrics_ordered_uuids,
		);
	}
	if (fields.excluded_variants !== undefined)
		experiment.excluded_variants = fields.excluded_variants;
	if (fields.exposure !== undefined) experiment.exposure = fields.exposure;
	if (fields.activation !== undefined) experiment.activation = fields.activation;
	if (fields.multiple_variants !== undefined)
		experiment.multiple_variants = fields.multiple_variants;
	if (fields.cookieless !== undefined) experiment.cookieless = fields.cookieless;
	if (fields.filter_test_accounts !== undefined)
		experiment.filter_test_accounts = fields.filter_test_accounts;
	if (fields.stats !== undefined) experiment.stats = fields.stats ?? {};
	if (fields.baseline !== undefined) experiment.baseline = fields.baseline;
	if (fields.only_matured !== undefined) experiment.only_matured = fields.only_matured;
	if (fields.running_time_calculation !== undefined)
		experiment.running_time_calculation = fields.running_time_calculation ?? {};
	if (fields.max_duration_days !== undefined)
		experiment.max_duration_days = fields.max_duration_days;
	if (fields.conclusion !== undefined) experiment.conclusion = fields.conclusion;
	if (fields.conclusion_comment !== undefined)
		experiment.conclusion_comment = fields.conclusion_comment;
	if (fields.archived !== undefined) experiment.archived = fields.archived;
	if (fields.deleted !== undefined) experiment.deleted = fields.deleted;
	if (fields.tags !== undefined) experiment.tags = normalizedTags(fields.tags);
	if (fields.saved_metrics !== undefined) {
		experiment.saved_metrics = (fields.saved_metrics ?? []).map((link) => ({
			id: link.id,
			type: link.type ?? "primary",
			...(link.breakdown_attribution != null
				? { breakdown_attribution: link.breakdown_attribution }
				: {}),
			...(link.breakdown_attribution_step != null
				? { breakdown_attribution_step: link.breakdown_attribution_step }
				: {}),
			...(link.breakdown_limit != null ? { breakdown_limit: link.breakdown_limit } : {}),
			...(link.breakdowns && link.breakdowns.length > 0 ? { breakdowns: link.breakdowns } : {}),
		}));
	}
}

/** PostHog's `validate_experiment_date_range`. */
function datesProblem(start: number | null, end: number | null): string | null {
	return start !== null && end !== null && start >= end ? SAID.dates : null;
}

/** The variant settings checked against `keys`, and the baseline pinned where it must be. */
function checkedAgainstVariants(
	experiment: StoredExperiment,
	keys: readonly string[],
	current?: readonly string[],
): { refused: ExperimentRefusal } | null {
	const wrong = baselineProblem(experiment.baseline, keys);
	if (wrong) return refusal("baseline", wrong);
	experiment.baseline = pinnedBaseline(experiment.baseline, keys, current);
	const excluded = excludedProblem(
		experiment.excluded_variants,
		keys,
		baselineKeyOf(experiment.baseline, keys),
	);
	if (excluded) return refusal("excluded_variants", excluded);
	return null;
}

/**
 * `POST /v0/experiments`, PostHog's `create_experiment`: its flag adopted or
 * made, its metrics given uuids, its settings checked against the variants
 * its flag ends up with. Made with a start date, it is launched with it.
 */
export function planCreate(
	fields: ExperimentFields,
	ctx: ExperimentContext,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } {
	// An empty description unless sent, as PostHog's create makes one (`validated_data.get("description", "")`).
	const experiment = { ...newExperiment(fields, ctx), description: "" };
	applySettings(experiment, fields);
	const dates = datesProblem(experiment.start_date, experiment.end_date);
	if (dates) return refusal("end_date", dates);
	const links = linksProblem(fields.saved_metrics, ctx.savedMetrics);
	if (links) return refusal("saved_metrics", links);
	const seen = linkedUuids(experiment.saved_metrics, ctx.savedMetrics);
	experiment.metrics = withUuids(fields.metrics ?? [], seen, ctx.uuid);
	experiment.metrics_secondary = withUuids(fields.metrics_secondary ?? [], seen, ctx.uuid);
	const launched = experiment.start_date !== null;

	if (experiment.type === "slot" && (typeof fields.slot !== "string" || fields.slot === "")) {
		return refusal("slot", "A slot experiment names the slot it renders.");
	}
	if (experiment.type !== "slot" && experiment.type !== "router" && fields.slot !== undefined) {
		return refusal("slot", "Only a slot experiment renders a slot.");
	}
	if (experiment.type === "router") return planRouterCreate(experiment, fields, ctx, launched);
	for (const field of ["routes", "route_values", "targets"] as const) {
		if (fields[field] !== undefined) return refusal(field, "Only a router has routes.");
	}
	// One experiment a slot, not ended: decided here, in the flags object, so two writes at once
	// never both make one (§5.52).
	if (experiment.type === "slot") {
		const taken = ctx.experiments.find(
			(one) =>
				one.type === "slot" &&
				!one.deleted &&
				one.end_date === null &&
				ruleOf(
					one,
					ctx.flags.find((flag) => flag.id === one.feature_flag_id),
				)?.metadata?.slot === fields.slot,
		);
		if (taken) {
			return conflicted(
				`The slot \`${String(fields.slot)}\` already has an experiment not ended (${taken.id}): end it, or change its variants, first.`,
				{ experiment_id: taken.id },
			);
		}
	}
	if (fields.external) {
		if (experiment.type === "slot") {
			return refusal(
				"external",
				"A slot experiment runs on this server's flag, which the site renders from.",
			);
		}
		if (experiment.type === "web") {
			return refusal(
				"external",
				"A web experiment runs on this server's flag, which posthog-js reads.",
			);
		}
		for (const field of ["rollout_percentage", "holdout_id", "experiment_id"] as const) {
			if (fields[field] !== undefined && fields[field] !== null) {
				return refusal(
					field,
					"Another service's flag is split there: this server keeps none of its config.",
				);
			}
		}
		if (!fields.variants)
			return refusal("variants", "`variants` names an external flag's variants");
		const split = sharesOf(fields.variants);
		if ("refused" in split) return split;
		experiment.external = true;
		experiment.external_variants = split.shares;
		experiment.aggregation_group_type_index = fields.aggregation_group_type_index ?? null;
		const checked = checkedAgainstVariants(
			experiment,
			split.shares.map((share) => share.key),
		);
		if (checked) return checked;
		return { plan: { experiment, flags: [] } };
	}

	const key = experiment.feature_flag_key;
	if (!FLAG_KEY.test(key))
		return refusal("feature_flag_key", "a flag key is letters, digits, `_` and `-`");
	const existing = ctx.flags.find((flag) => flag.key === key);
	if (existing && experiment.type === "slot") {
		return refusal(
			"feature_flag_key",
			`A feature flag with key '${key}' already exists: a slot experiment makes its own flag, its values the slot's props. Pick a new key.`,
		);
	}
	if (existing) {
		for (const field of [
			"variants",
			"rollout_percentage",
			"aggregation_group_type_index",
			"holdout_id",
		] as const) {
			if (fields[field] !== undefined) {
				return refusal(
					field,
					`A feature flag with key '${key}' already exists; the experiment links to it as-is, so its config cannot be set here. Omit the flag's config to reuse the existing flag, or edit the flag directly.`,
				);
			}
		}
		const found = adopted(existing, ctx, fields.experiment_id);
		if ("refused" in found) return found;
		const { rule } = found;
		const keys = rule.variants.map((variant) => variant.key);
		if (experiment.type === "web" && !keys.includes("control"))
			return refusal("variants", SAID.webControl);
		const checked = checkedAgainstVariants(experiment, keys);
		if (checked) return checked;
		experiment.feature_flag_id = existing.id;
		experiment.flag_rule_id = rule.id;
		experiment.holdout_id = rule.holdout?.id ?? null;
		if (experiment.type === "web") experiment.web_variants = webVariantsOf(rule.variants);
		if (!launched) return { plan: { experiment, flags: [] } };
		// Made launched: launched with it, its flag on and its rule split.
		experiment.snapshot = snapshotOf({ ...rule, paused: false }, existing);
		const filters = withRule(existing, rule, (one) => ({ ...one, paused: false }));
		return {
			plan: {
				experiment,
				flags: [{ op: "update", id: existing.id, fields: { filters, active: true } }],
			},
		};
	}

	if (fields.experiment_id !== undefined) {
		return refusal(
			"experiment_id",
			"Names a rule of a flag already there: there is no flag with this key.",
		);
	}
	const split = sharesOf(fields.variants ?? DEFAULT_VARIANTS.map((share) => ({ ...share })));
	if ("refused" in split) return split;
	const keys = split.shares.map((share) => share.key);
	if (experiment.type === "web" && !keys.includes("control"))
		return refusal("variants", SAID.webControl);
	if (experiment.type === "slot" && !keys.includes("control"))
		return refusal("variants", SAID.slotControl);
	if (experiment.type === "slot" && (experiment.baseline ?? "control") !== "control")
		return refusal(
			"baseline",
			"A slot experiment's baseline is its control, the code's own Default.",
		);
	const holdout = holdoutNamed(fields.holdout_id ?? null, ctx);
	if (holdout && "refused" in holdout) return holdout;
	const checked = checkedAgainstVariants(experiment, keys);
	if (checked) return checked;
	const rollout = fields.rollout_percentage ?? 100;
	const filters = experimentFlagFilters(
		experiment.id,
		split.shares,
		rollout,
		holdout?.holdout ?? null,
		fields.aggregation_group_type_index ?? null,
		experiment.type === "slot"
			? { key: fields.slot as string, values: sentValues(fields.variants) }
			: undefined,
	);
	experiment.holdout_id = holdout?.holdout.id ?? null;
	if (experiment.type === "web") {
		experiment.web_variants = Object.fromEntries(
			split.shares.map((share) => [share.key, { rollout_percentage: share.rollout_percentage }]),
		);
	}
	return {
		plan: {
			experiment,
			flags: [
				{
					op: "create",
					key,
					fields: {
						name: `Feature Flag for Experiment ${experiment.name}`,
						filters,
						active: launched,
					},
				},
			],
		},
	};
}

/** A web experiment's variants from a rule's: each its share, as PostHog's `_apply_web_variants`. */
function webVariantsOf(variants: readonly { key: string; weight: number }[]): Record<string, Json> {
	return Object.fromEntries(
		variants.map((variant) => [variant.key, { rollout_percentage: variant.weight }]),
	);
}

/** The holdout `id` names, or DRF's refusal of an id that names none. */
function holdoutNamed(
	id: number | null,
	ctx: Pick<ExperimentContext, "holdouts">,
): { holdout: StoredHoldout } | { refused: ExperimentRefusal } | null {
	if (id === null) return null;
	const holdout = ctx.holdouts.find((one) => one.id === id);
	if (!holdout) return refusal("holdout_id", `Invalid pk "${id}" - object does not exist.`);
	return { holdout };
}

/**
 * Once made, its flag's key is said again only as it is: PostHog's
 * `Can't update keys` of `get_feature_flag_key`, and of `type`.
 */
function fixedKeysProblem(
	experiment: StoredExperiment,
	fields: ExperimentFields,
): { refused: ExperimentRefusal } | null {
	const fixed: string[] = [];
	if (
		fields.feature_flag_key !== undefined &&
		fields.feature_flag_key !== experiment.feature_flag_key
	) {
		fixed.push("feature_flag_key");
	}
	if (fields.type !== undefined && fields.type !== experiment.type) fixed.push("type");
	for (const field of ["experiment_id", "external"] as const) {
		if (fields[field] !== undefined) fixed.push(field);
	}
	if (fixed.length === 0) return null;
	fixed.sort();
	return refusal(fixed[0] as string, `Can't update keys: ${fixed.join(", ")} on Experiment`);
}

/** Whether a write sends any of its flag's config. */
const sendsFlagConfig = (fields: ExperimentFields) =>
	fields.variants !== undefined ||
	fields.rollout_percentage !== undefined ||
	fields.aggregation_group_type_index !== undefined;

/**
 * `PATCH /v0/experiments/{id}`, PostHog's `update_experiment`, but for its
 * three-way merge: `version`, where sent, must be the one kept. A draft's
 * flag config and holdout are written to its rule; a running one's only
 * with `update_feature_flag_params`, its variants' keys and holdout fixed.
 * A start date on a draft launches it.
 */
export function planUpdate(
	current: StoredExperiment,
	fields: ExperimentFields,
	ctx: ExperimentContext,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } {
	if (
		fields.version !== undefined &&
		fields.version !== null &&
		fields.version !== current.version
	) {
		return conflicted(SAID.conflict, { current_version: current.version });
	}
	const fixed = fixedKeysProblem(current, fields);
	if (fixed) return fixed;
	const flag =
		current.feature_flag_id === null
			? undefined
			: ctx.flags.find((one) => one.id === current.feature_flag_id);
	if (current.deleted && fields.deleted === false && !current.external && !flag) {
		return refusal("deleted", SAID.restoreFlagDeleted);
	}
	const experiment = structuredClone(current);
	applySettings(experiment, fields);
	if (experiment.type === "slot" && (experiment.baseline ?? "control") !== "control") {
		return refusal(
			"baseline",
			"A slot experiment's baseline is its control, the code's own Default.",
		);
	}
	if (fields.slot !== undefined) return refusal("slot", "Can't update keys: slot on Experiment");
	const launching = current.start_date === null && experiment.start_date !== null;
	const dates = datesProblem(experiment.start_date, experiment.end_date);
	if (dates) return refusal("end_date", dates);

	if (fields.saved_metrics !== undefined) {
		const links = linksProblem(fields.saved_metrics, ctx.savedMetrics);
		if (links) return refusal("saved_metrics", links);
	}
	// Uuids an inline metric may not take: the other list's, where only one is sent, and the
	// linked shared metrics'. A stored inline metric that took a newly linked one's gets a new one.
	const linked = linkedUuids(experiment.saved_metrics, ctx.savedMetrics);
	let primary = fields.metrics === undefined ? undefined : (fields.metrics ?? []);
	let secondary =
		fields.metrics_secondary === undefined ? undefined : (fields.metrics_secondary ?? []);
	if (fields.saved_metrics !== undefined) {
		if (primary === undefined && current.metrics.some((metric) => linked.has(metric.uuid))) {
			primary = current.metrics;
		}
		if (
			secondary === undefined &&
			current.metrics_secondary.some((metric) => linked.has(metric.uuid))
		) {
			secondary = current.metrics_secondary;
		}
	}
	const seen = new Set(linked);
	if (primary !== undefined && secondary === undefined) {
		for (const metric of current.metrics_secondary) seen.add(metric.uuid);
	}
	if (secondary !== undefined && primary === undefined) {
		for (const metric of current.metrics) seen.add(metric.uuid);
	}
	if (primary !== undefined) experiment.metrics = withUuids(primary, seen, ctx.uuid);
	if (secondary !== undefined) experiment.metrics_secondary = withUuids(secondary, seen, ctx.uuid);

	if (current.type === "router") {
		const routed = planRouterUpdate(current, experiment, fields, flag, ctx, launching);
		if ("refused" in routed) return routed;
		experiment.version = current.version + 1;
		experiment.updated_at = ctx.now;
		return { plan: { experiment, flags: routed.writes } };
	}
	for (const field of ["routes", "route_values", "targets"] as const) {
		if (fields[field] !== undefined) return refusal(field, "Only a router has routes.");
	}
	const writes: ExperimentFlagWrite[] = [];
	if (experiment.external) {
		if (fields.holdout_id !== undefined && fields.holdout_id !== null) {
			return refusal(
				"holdout_id",
				"Another service's flag is split there: this server keeps none of its config.",
			);
		}
		if (fields.rollout_percentage !== undefined) {
			return refusal(
				"rollout_percentage",
				"Another service's flag is split there: this server keeps none of its config.",
			);
		}
		let keys = (experiment.external_variants ?? []).map((share) => share.key);
		const before = keys;
		if (fields.variants !== undefined) {
			const split = sharesOf(fields.variants);
			if ("refused" in split) return split;
			if (
				isLaunched(current) &&
				!sameKeys(
					before,
					split.shares.map((share) => share.key),
				)
			) {
				return refusal("variants", SAID.runningVariants);
			}
			experiment.external_variants = split.shares;
			keys = split.shares.map((share) => share.key);
		}
		if (fields.aggregation_group_type_index !== undefined) {
			experiment.aggregation_group_type_index = fields.aggregation_group_type_index;
		}
		const checked = checkedAgainstVariants(experiment, keys, before);
		if (checked) return checked;
	} else {
		const rule = ruleOf(current, flag);
		const draft = !isLaunched(current);
		const configured = sendsFlagConfig(fields);
		const holdoutChanged =
			fields.holdout_id !== undefined && fields.holdout_id !== current.holdout_id;
		if (configured && !draft && !fields.update_feature_flag_params) {
			return refusal("variants", SAID.runningFlagConfig);
		}
		if (!draft && fields.holdout_id !== undefined && fields.holdout_id !== current.holdout_id) {
			return refusal("holdout_id", SAID.runningHoldout);
		}
		const before = rule?.variants.map((variant) => variant.key) ?? [];
		let keys = before;
		let filters: Config | undefined;
		let shares: VariantShare[] | undefined;
		if (fields.variants !== undefined) {
			const split = sharesOf(fields.variants);
			if ("refused" in split) return split;
			shares = split.shares;
			keys = shares.map((share) => share.key);
			if (!draft && !sameKeys(before, keys)) return refusal("variants", SAID.runningVariants);
			if (experiment.type === "web" && !keys.includes("control")) {
				return refusal("variants", SAID.webControl);
			}
			if (experiment.type === "slot" && !keys.includes("control")) {
				return refusal("variants", SAID.slotControl);
			}
		}
		const values = sentValues(fields.variants);
		const holdout = holdoutChanged ? holdoutNamed(fields.holdout_id ?? null, ctx) : undefined;
		if (holdout && "refused" in holdout) return holdout;
		if ((configured || holdoutChanged) && flag) {
			if (!rule) return ruleGone(current, flag);
			const changed = withRule(flag, rule, (one) => {
				let next: ExperimentRule = { ...one };
				if (shares) {
					// Kept in the order sent; a key it had keeps its value.
					next.variants = shares.map((share) => ({
						key: share.key,
						weight: share.rollout_percentage,
						value:
							values?.get(share.key) ??
							one.variants.find((variant) => variant.key === share.key)?.value ??
							share.key,
					}));
				}
				if (fields.rollout_percentage !== undefined)
					next.rollout_percentage = fields.rollout_percentage;
				if (holdoutChanged) next = holdingOut(next, holdout?.holdout ?? null);
				return next;
			});
			filters =
				fields.aggregation_group_type_index === undefined
					? changed
					: withGroup(changed, fields.aggregation_group_type_index);
		}
		if (holdoutChanged) experiment.holdout_id = holdout?.holdout.id ?? null;
		const recheck =
			fields.baseline !== undefined ||
			fields.excluded_variants !== undefined ||
			shares !== undefined ||
			launching;
		if (recheck) {
			const checked = checkedAgainstVariants(experiment, keys, before);
			if (checked) return checked;
		}
		let active: boolean | undefined;
		if (launching) {
			if (!flag) return refusal("start_date", SAID.flagDeleted);
			const launchRule = filters ? findRule(filters, rule) : rule;
			const problem = launchRule
				? (eligibilityProblem(launchRule.variants.length) ?? valuesProblem(launchRule, flag.key))
				: SAID.tooFewVariants;
			if (problem) return refusal("start_date", problem);
			const launchKeys = launchRule?.variants.map((variant) => variant.key) ?? [];
			if (experiment.type === "web" && !launchKeys.includes("control")) {
				return refusal("start_date", SAID.webControl);
			}
			filters = withRule(
				{ ...flag, filters: filters ?? flag.filters },
				launchRule as ExperimentRule,
				(one) => ({
					...one,
					paused: false,
				}),
			);
			active = true;
		}
		if (filters && flag) {
			const after = findRule(filters, rule);
			// A running experiment's own changes to its split are its snapshot's; a launch takes one.
			if (after && (launching || (!draft && experiment.end_date === null))) {
				experiment.snapshot = snapshotOf(after, { ...flag, filters });
			}
			writes.push({
				op: "update",
				id: flag.id,
				fields: { filters, ...(active === undefined ? {} : { active }) },
			});
		}
	}
	experiment.version = current.version + 1;
	experiment.updated_at = ctx.now;
	return { plan: { experiment, flags: writes } };
}

/** The flag's filters with its group type set, or taken off. */
function withGroup(filters: Config, index: number | null): Config {
	const { aggregation_group_type_index: _index, ...rest } = filters;
	return index === null ? (rest as Config) : { ...rest, aggregation_group_type_index: index };
}

/** The rule in changed filters that was `rule`: the same id. */
const findRule = (filters: Config, rule: ExperimentRule | undefined) =>
	rule
		? filters.rules.find(
				(one): one is ExperimentRule => one.rule_type === "experiment" && one.id === rule.id,
			)
		: undefined;

const sameKeys = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && b.every((key) => a.filter((one) => one === key).length === 1);

// ---------------------------------------------------------------------------
// Its lifecycle.

export type Lifecycle =
	| {
			action: "launch";
			/** Plovent's estimate as it launches, kept over its calculator state (API.md §5.39). */
			running_time_calculation?: Json;
			/**
			 * A bandit's triage priors as it launches (§5.59; triage's `triagePriors`), by
			 * variant: each test variant's without a prior of its own takes its own.
			 */
			triage_priors?: Record<string, { lift: number; n: number }>;
	  }
	| { action: "end"; conclusion?: Conclusion | null; conclusion_comment?: string | null }
	| { action: "pause" }
	| { action: "resume" }
	| { action: "reset" }
	| {
			action: "ship_variant";
			variant_key: string;
			release_to_everyone?: boolean;
			/** A variant its guardrails cut is shipped only where this says so (API.md §5.45). */
			acknowledge_cut?: boolean;
			conclusion?: Conclusion | null;
			conclusion_comment?: string | null;
	  }
	| { action: "archive"; disable_feature_flag?: boolean }
	| { action: "unarchive" }
	/**
	 * Plovent's (API.md §5.45): its guardrails cut these variants, each shown
	 * no one from now, their share given the control unsplit; at least one
	 * test variant stays. Its flag is not written: evaluation reads the cut.
	 */
	| { action: "cut_variants"; variant_keys: string[]; reason: string }
	/** Plovent's: a person restores variants its guardrails cut, split as before. */
	| { action: "restore_variants"; variant_keys: string[]; by: string }
	/**
	 * Plovent's (§5.59): a bandit's update writes a new version of its split,
	 * to its rule's weights; recorded as the system's.
	 */
	| {
			action: "bandit_version";
			weights: number[];
			reason: "update" | "retired" | "dropped" | "graduated";
			p_best?: number[];
			step: BanditStep;
			next_at: number | null;
			/** An optimizer's: the arms its drop rule retires, each cut as the guardrails cut. */
			drops?: Array<{ key: string; reason: string }>;
			/** An optimizer's: the arm whose confirmatory read starts with this version. */
			graduate?: string;
			/** An optimizer's: what the update read of each live arm, by key. */
			stats?: Record<string, ArmStat>;
	  }
	/**
	 * Plovent's (§5.59's optimizer): a slot variant proposed into a running
	 * optimizer, kept as a candidate, in its rule at no one's share in every
	 * version, so its gates can render it; its value written again where its
	 * key waits already.
	 */
	| { action: "optimizer_candidate"; variant_key: string; value: FlagValue }
	/**
	 * Plovent's: a candidate enters an optimizer's split, a version written
	 * with its entry share; its triage prior, where triage gave one.
	 */
	| { action: "add_arm"; variant_key: string; prior?: ArmPrior };

/**
 * Why a ship of a variant its guardrails cut, and no person restored, is not
 * made as sent: a variant cut for breaching a guardrail goes to everyone only
 * where its shipper says they know (`acknowledge_cut`); null where it may go.
 */
export function shipCutProblem(
	experiment: Pick<StoredExperiment, "cut_variants">,
	change: { variant_key: string; acknowledge_cut?: boolean },
): string | null {
	if (change.acknowledge_cut === true) return null;
	const cut = (experiment.cut_variants ?? []).find(
		(one) => one.key === change.variant_key && one.restored_at === null,
	);
	if (!cut) return null;
	return `Its guardrails cut the variant '${cut.key}' at ${new Date(cut.at).toISOString()}: ${cut.reason} Shipping it serves it to everyone its rule targets: send \`acknowledge_cut: true\` to ship it all the same.`;
}

/**
 * A lifecycle action, as PostHog's service takes it (`launch_experiment`,
 * `end_experiment`, `pause_experiment`, `resume_experiment`,
 * `reset_experiment`, `ship_variant`, `archive_experiment`,
 * `unarchive_experiment`), each in its words; its flag written as above.
 */
export function planLifecycle(
	current: StoredExperiment,
	change: Lifecycle,
	ctx: ExperimentContext,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } {
	const experiment = structuredClone(current);
	experiment.version = current.version + 1;
	experiment.updated_at = ctx.now;
	const flag =
		current.feature_flag_id === null
			? undefined
			: ctx.flags.find((one) => one.id === current.feature_flag_id);
	const rule = ruleOf(current, flag);
	const plan = (flags: ExperimentFlagWrite[] = []) => ({ plan: { experiment, flags } });
	if (current.type === "router") {
		const routed = routerLifecycle(current, experiment, change, flag, ctx);
		if (routed !== null) return routed;
	}
	switch (change.action) {
		case "launch": {
			if (isLaunched(current)) return refusal("start_date", SAID.alreadyLaunched);
			experiment.start_date = ctx.now;
			if (change.running_time_calculation) {
				experiment.running_time_calculation = {
					...current.running_time_calculation,
					...change.running_time_calculation,
				};
			}
			if (current.external) {
				const keys = (current.external_variants ?? []).map((share) => share.key);
				const checked = checkedAgainstVariants(experiment, keys);
				if (checked) return checked;
				return plan();
			}
			if (!flag) return refusal("start_date", SAID.flagDeleted);
			const problem = rule
				? (eligibilityProblem(rule.variants.length) ?? valuesProblem(rule, flag.key))
				: SAID.tooFewVariants;
			if (problem) return refusal("start_date", problem);
			const keys = (rule as ExperimentRule).variants.map((variant) => variant.key);
			if (current.type === "web" && !keys.includes("control"))
				return refusal("start_date", SAID.webControl);
			const checked = checkedAgainstVariants(experiment, keys);
			if (checked) return checked;
			const filters = withRule(flag, rule as ExperimentRule, (one) => ({ ...one, paused: false }));
			experiment.snapshot = snapshotOf({ ...(rule as ExperimentRule), paused: false }, flag);
			return plan([{ op: "update", id: flag.id, fields: { filters, active: true } }]);
		}
		case "end": {
			if (!isLaunched(current)) return refusal("end_date", SAID.notLaunched);
			if (isStopped(current)) return refusal("end_date", SAID.alreadyEnded);
			experiment.end_date = ctx.now;
			experiment.conclusion = change.conclusion ?? null;
			experiment.conclusion_comment = change.conclusion_comment ?? null;
			return plan();
		}
		case "pause":
		case "resume": {
			if (!isLaunched(current)) return refusal("start_date", SAID.notLaunched);
			if (isStopped(current)) return refusal("end_date", SAID.alreadyEnded);
			if (current.external) return externalFlag(change.action);
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			const pausing = change.action === "pause";
			if (rule.paused === pausing) {
				return refusal("status", pausing ? SAID.alreadyPaused : SAID.notPaused);
			}
			const filters = withRule(flag, rule, (one) => ({ ...one, paused: pausing }));
			return plan([{ op: "update", id: flag.id, fields: { filters } }]);
		}
		case "reset": {
			if (!isLaunched(current)) return refusal("start_date", SAID.alreadyDraft);
			experiment.start_date = null;
			experiment.end_date = null;
			experiment.archived = false;
			experiment.conclusion = null;
			experiment.conclusion_comment = null;
			experiment.snapshot = null;
			// A draft again splits as its rule says: what its guardrails cut was of the run.
			delete experiment.cut_variants;
			delete experiment.soak;
			return plan();
		}
		case "cut_variants": {
			if (!isRunning(current))
				return refusal("status", "Only a running experiment's variants are cut.");
			if (current.external) return externalFlag("cut a variant");
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			if (flag.filters.aggregation_group_type_index !== undefined) {
				return refusal("variant_keys", "A group experiment's variants are not cut: pause it.");
			}
			const keys = rule.variants.map((variant) => variant.key);
			const control = baselineKeyOf(current.baseline, keys);
			const already = cutVariantsOf(current);
			const asked = [...new Set(change.variant_keys)].filter((key) => !already.includes(key));
			for (const key of asked) {
				if (!keys.includes(key)) {
					return refusal("variant_keys", `Variant '${key}' not found on feature flag.`);
				}
				if (key === control) return refusal("variant_keys", "The control is never cut.");
			}
			if (asked.length === 0) return refusal("variant_keys", "Those variants are cut already.");
			const left = keys.filter((key) => key !== control && !already.includes(key));
			if (left.every((key) => asked.includes(key))) {
				return refusal(
					"variant_keys",
					"Cutting them would leave no test variant: pause or end the experiment instead.",
				);
			}
			experiment.cut_variants = [
				...(current.cut_variants ?? []),
				...asked.map((key) => ({
					key,
					at: ctx.now,
					reason: change.reason.slice(0, 500),
					restored_at: null,
					restored_by: null,
				})),
			];
			return plan();
		}
		case "restore_variants": {
			const cut = cutVariantsOf(current);
			const asked = [...new Set(change.variant_keys)];
			for (const key of asked) {
				if (!cut.includes(key)) return refusal("variant_keys", `Variant '${key}' is not cut.`);
			}
			if (asked.length === 0) return refusal("variant_keys", "Name the variants to restore.");
			experiment.cut_variants = (current.cut_variants ?? []).map((one) =>
				one.restored_at === null && asked.includes(one.key)
					? { ...one, restored_at: ctx.now, restored_by: change.by }
					: one,
			);
			return plan();
		}
		case "ship_variant": {
			if (!isLaunched(current)) return refusal("start_date", SAID.notLaunched);
			if (current.external) return externalFlag("ship a variant");
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			if (!rule.variants.some((variant) => variant.key === change.variant_key)) {
				return refusal("variant_key", `Variant '${change.variant_key}' not found on feature flag.`);
			}
			const cutProblem = shipCutProblem(current, change);
			if (cutProblem) return refusal("acknowledge_cut", cutProblem);
			let shipped: ExperimentRule = {
				...rule,
				variants: rule.variants.map((variant) => ({
					...variant,
					weight: variant.key === change.variant_key ? 100 : 0,
				})),
			};
			let rules = flag.filters.rules.map((one) => (one === rule ? shipped : one));
			if (change.release_to_everyone) {
				// Everyone, at 100%, before the rest: PostHog's catch-all first, the holdout kept.
				shipped = { ...shipped, targeting: { properties: [] }, rollout_percentage: 100 };
				rules = [shipped, ...flag.filters.rules.filter((one) => one !== rule)];
			}
			if (isRunning(current)) experiment.end_date = ctx.now;
			// Its soak starts now, a ship of another variant starting it again (§5.54).
			experiment.soak = {
				variant: change.variant_key,
				started_at: ctx.now,
				ends_at: ctx.now + SOAK_DAYS * DAY_MS,
			};
			if (change.conclusion !== undefined && change.conclusion !== null) {
				experiment.conclusion = change.conclusion;
			}
			if (change.conclusion_comment !== undefined && change.conclusion_comment !== null) {
				experiment.conclusion_comment = change.conclusion_comment;
			}
			return plan([{ op: "update", id: flag.id, fields: { filters: { ...flag.filters, rules } } }]);
		}
		case "archive": {
			if (current.archived) return refusal("archived", SAID.alreadyArchived);
			if (!isStopped(current)) return refusal("archived", SAID.notEnded);
			experiment.archived = true;
			// Its flag off where asked and on, unless another live experiment uses it: there is no flag archive here.
			const shared = ctx.experiments.some(
				(one) =>
					one.id !== current.id &&
					current.feature_flag_id !== null &&
					one.feature_flag_id === current.feature_flag_id &&
					!one.deleted &&
					!one.archived,
			);
			if (change.disable_feature_flag && flag?.active && !shared) {
				return plan([{ op: "update", id: flag.id, fields: { active: false } }]);
			}
			return plan();
		}
		case "unarchive": {
			if (!current.archived) return refusal("archived", SAID.notArchived);
			experiment.archived = false;
			return plan();
		}
		case "bandit_version": {
			const bandit = experiment.bandit;
			if (!bandit) return refusal("bandit", "This experiment is no bandit.");
			if (!isRunning(current)) return refusal("status", "Only a running bandit's split moves.");
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			const total = change.weights.reduce((sum, one) => sum + Math.round(one * 100), 0);
			if (change.weights.length !== rule.variants.length || total !== 10_000) {
				return refusal("weights", "A version gives each of its rule's variants a share, to 100.");
			}
			const keys = rule.variants.map((variant) => variant.key);
			const control = baselineKeyOf(current.baseline, keys);
			const drops = (change.drops ?? []).filter(
				(one) => keys.includes(one.key) && one.key !== control,
			);
			const version = versionOf(
				bandit,
				{
					weights: change.weights,
					reason: change.reason,
					...(change.p_best ? { p_best: change.p_best } : {}),
				},
				ctx.now,
			);
			if (drops.length > 0) version.dropped = drops.map((one) => one.key);
			if (change.graduate) version.graduated = change.graduate;
			experiment.bandit = {
				...bandit,
				versions: [...bandit.versions, version],
				last: change.step,
				next_at: change.next_at,
				...(bandit.optimizer
					? {
							optimizer: withStats(
								bandit.optimizer,
								change.stats ?? {},
								drops,
								change.graduate ? { key: change.graduate, version: version.version } : null,
								ctx.now,
							),
						}
					: {}),
			};
			// A dropped arm is cut as the guardrails cut one: its people see the control from now,
			// its windows ended here for the analysis (§5.45).
			const already = cutVariantsOf(current);
			const cutting = drops.filter((one) => !already.includes(one.key));
			if (cutting.length > 0) {
				experiment.cut_variants = [
					...(current.cut_variants ?? []),
					...cutting.map((one) => ({
						key: one.key,
						at: ctx.now,
						reason: one.reason.slice(0, 500),
						restored_at: null,
						restored_by: null,
					})),
				];
			}
			const filters = withRule(flag, rule, (one) => ({
				...one,
				variants: one.variants.map((variant, i) => ({
					...variant,
					weight: change.weights[i] as number,
				})),
			}));
			return plan([{ op: "update", id: flag.id, fields: { filters } }]);
		}
		case "optimizer_candidate": {
			const optimizer = experiment.bandit?.optimizer;
			if (!optimizer || !experiment.bandit) {
				return refusal("bandit", "This experiment is no optimizer: a proposal adds to a draft.");
			}
			if (!isLaunched(current) || isStopped(current)) {
				return refusal("status", "Only a running or paused optimizer takes a candidate.");
			}
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			const keys = rule.variants.map((variant) => variant.key);
			const control = baselineKeyOf(current.baseline, keys);
			const retired = [...cutVariantsOf(current), ...(current.excluded_variants ?? [])];
			const problem = candidateProblem(
				optimizer,
				keys,
				control,
				change.variant_key,
				retired,
				ctx.now,
			);
			if (problem) return refusal("variant", problem);
			experiment.bandit = {
				...experiment.bandit,
				optimizer: withCandidate(optimizer, change.variant_key, ctx.now),
			};
			// In its rule at no one's share: every version gives it none until it is added.
			const filters = withRule(flag, rule, (one) => ({
				...one,
				variants: keys.includes(change.variant_key)
					? one.variants.map((variant) =>
							variant.key === change.variant_key ? { ...variant, value: change.value } : variant,
						)
					: [...one.variants, { key: change.variant_key, weight: 0, value: change.value }],
			}));
			// Its snapshot's variants are those its results and checks read: the candidate among them.
			const after = findRule(filters, rule);
			if (after) experiment.snapshot = snapshotOf(after, { ...flag, filters });
			return plan([{ op: "update", id: flag.id, fields: { filters } }]);
		}
		case "add_arm": {
			const bandit = experiment.bandit;
			if (!bandit?.optimizer) return refusal("bandit", "This experiment is no optimizer.");
			if (!isRunning(current)) return refusal("status", "Only a running optimizer adds an arm.");
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			if (!rule) return ruleGone(current, flag);
			if (rule.paused) return refusal("status", "Its rule is paused: resume it first.");
			const keys = rule.variants.map((variant) => variant.key);
			const control = baselineKeyOf(current.baseline, keys);
			const retired = [...cutVariantsOf(current), ...(current.excluded_variants ?? [])];
			const added = plannedAdd(bandit, keys, control, change.variant_key, retired, ctx.now);
			if ("problem" in added) return refusal("variant_key", added.problem);
			const version = versionOf(bandit, { weights: added.weights, reason: "added" }, ctx.now);
			version.added = change.variant_key;
			experiment.bandit = {
				...bandit,
				versions: [...bandit.versions, version],
				optimizer: added.optimizer,
				// Triage's prior (API.md §5.57), where it gave one: summed with the new arm's neutral 20.
				priors: change.prior
					? [
							...bandit.priors.filter((one) => one.key !== change.variant_key),
							{ ...change.prior, key: change.variant_key },
						]
					: bandit.priors,
			};
			const filters = withRule(flag, rule, (one) => ({
				...one,
				variants: one.variants.map((variant, i) => ({
					...variant,
					weight: added.weights[i] as number,
				})),
			}));
			const after = findRule(filters, rule);
			if (after) experiment.snapshot = snapshotOf(after, { ...flag, filters });
			return plan([{ op: "update", id: flag.id, fields: { filters } }]);
		}
	}
}

/**
 * The bandits' weights versions, by the id their rule carries (API.md
 * §5.59), which evaluation splits each person by: a running bandit's, and
 * an ended one's not shipped, whose rule still splits as its last version
 * did and whose people keep their variants. A draft's, another service's
 * flag's and a group experiment's are none.
 */
export function banditSchedules(
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
	/** The project's strict-consent countries, where no one is scored by a policy (`strictCountriesOf`). */
	strict: readonly string[] = DEFAULT_STRICT_COUNTRIES,
): Record<string, BanditScheduleOf> {
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const schedules: Record<string, BanditScheduleOf> = {};
	for (const experiment of experiments) {
		const bandit = experiment.bandit;
		if (!bandit || bandit.versions.length === 0) continue;
		if (experiment.deleted || experiment.external || !isLaunched(experiment) || experiment.soak) {
			continue;
		}
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (!flag || !rule || flag.filters.aggregation_group_type_index !== undefined) continue;
		const keys = rule.variants.map((variant) => variant.key);
		schedules[String(rule.experiment_id)] = {
			keys,
			versions: bandit.versions.map((one) => ({
				version: one.version,
				from: one.from,
				weights: keys.map((_, i) => one.weights[i] ?? 0),
			})),
			// Its contextual policy's kept versions, which score whom it may.
			...(bandit.contextual
				? {
						contextual: {
							holdout: bandit.contextual.holdout_share,
							uniform: bandit.contextual.uniform_share,
							strict: [...strict],
							versions: bandit.contextual.versions,
						},
					}
				: {}),
		};
	}
	return schedules;
}

// ---------------------------------------------------------------------------
// Copying one.

/**
 * `POST …/duplicate`, PostHog's `clone_experiment` within the project: a
 * draft named `<name> (Copy)`, then `(Copy) 1` and on, with new metric
 * uuids, its ordering remapped, its links kept. Without a key it shares its
 * source's rule; with a new one, a flag is made with its source's split,
 * rollout and group type; with one already there, that flag is adopted.
 */
export function planDuplicate(
	source: StoredExperiment,
	options: { feature_flag_key?: string; name?: string },
	ctx: ExperimentContext,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } {
	if (options.feature_flag_key !== undefined && options.feature_flag_key.trim() === "") {
		return refusal("feature_flag_key", "This field may not be blank.");
	}
	let name = options.name;
	if (!name) {
		const base = `${source.name} (Copy)`;
		const taken = new Set(ctx.experiments.filter((one) => !one.deleted).map((one) => one.name));
		name = base;
		for (let n = 1; taken.has(name); n++) name = `${base} ${n}`;
	}
	const remap = new Map<string, string>();
	const regenerated = (metrics: readonly MetricDoc[]) =>
		metrics.map((metric) => {
			const uuid = ctx.uuid();
			remap.set(metric.uuid, uuid);
			return { ...structuredClone(metric), uuid };
		});
	const metrics = regenerated(source.metrics);
	const secondary = regenerated(source.metrics_secondary);
	const remapped = (ordering: string[] | null) =>
		ordering === null ? null : ordering.map((uuid) => remap.get(uuid) ?? uuid);
	const fields: ExperimentFields = {
		name,
		description: source.description,
		type: source.type,
		feature_flag_key: options.feature_flag_key ?? source.feature_flag_key,
		metrics,
		metrics_secondary: secondary,
		saved_metrics: source.saved_metrics.length > 0 ? structuredClone(source.saved_metrics) : null,
		primary_metrics_ordered_uuids: remapped(source.primary_metrics_ordered_uuids),
		secondary_metrics_ordered_uuids: remapped(source.secondary_metrics_ordered_uuids),
		exposure: source.exposure,
		activation: source.activation,
		multiple_variants: source.multiple_variants,
		cookieless: carriesLinks(source) ? "links" : cookielessOf(source),
		filter_test_accounts: source.filter_test_accounts,
		stats: source.stats,
		baseline: source.baseline,
		only_matured: source.only_matured,
		// PostHog's copy keeps its calculator state, as Plovent keeps its limit.
		running_time_calculation: structuredClone(source.running_time_calculation ?? {}),
		max_duration_days: source.max_duration_days ?? null,
		tags: [],
	};
	const flag =
		source.feature_flag_id === null
			? undefined
			: ctx.flags.find((one) => one.id === source.feature_flag_id);
	const rule = ruleOf(source, flag);
	// Its own uuids are new: none needs another.
	const keep = () => {
		throw new Error("a duplicate's metrics have their uuids");
	};
	if (source.external) {
		const planned = planCreate(
			{
				...fields,
				external: true,
				variants: (source.external_variants ?? []) as unknown as Json[],
				aggregation_group_type_index: source.aggregation_group_type_index,
			},
			{ ...ctx, uuid: keep },
		);
		return planned;
	}
	const sharing =
		flag !== undefined &&
		(options.feature_flag_key === undefined ||
			options.feature_flag_key === source.feature_flag_key);
	if (sharing) {
		const planned = planCreate(
			{
				...fields,
				feature_flag_key: flag?.key ?? source.feature_flag_key,
				...(rule ? { experiment_id: rule.experiment_id } : {}),
			},
			{ ...ctx, uuid: keep },
		);
		if ("refused" in planned) return planned;
		// The same rule as its source's, by its server id, wherever it moves.
		if (rule) planned.plan.experiment.flag_rule_id = rule.id;
		return planned;
	}
	const existing = ctx.flags.find((one) => one.key === fields.feature_flag_key);
	if (existing) return planCreate(fields, { ...ctx, uuid: keep });
	// A slot experiment's copy renders the same slot with the same values, checked again as it launches.
	const slot = rule && typeof rule.metadata?.slot === "string" ? rule.metadata.slot : undefined;
	return planCreate(
		{
			...fields,
			...(slot === undefined ? {} : { slot }),
			variants: (slot === undefined
				? variantsOf(source, rule)
				: variantsOf(source, rule).map((share) => ({
						...share,
						value: rule?.variants.find((variant) => variant.key === share.key)?.value,
					}))) as unknown as Json[],
			rollout_percentage: rule?.rollout_percentage ?? source.snapshot?.rollout_percentage ?? 100,
			aggregation_group_type_index: flag?.filters.aggregation_group_type_index ?? null,
		},
		{ ...ctx, uuid: keep },
	);
}

// ---------------------------------------------------------------------------
// Its exposure cohort.

/** Filters with their groups flattened, PostHog's `property_groups.flat`: each filter, whatever group held it. */
function flatFilters(filters: unknown): Json[] {
	if (!Array.isArray(filters)) return [];
	return filters.flatMap((one): Json[] => {
		if (typeof one !== "object" || one === null) return [];
		const group = one as Json;
		if (Array.isArray(group.any)) return flatFilters(group.any);
		if (Array.isArray(group.all)) return flatFilters(group.all);
		return [group];
	});
}

/**
 * `POST …/exposure_cohort`, PostHog's `create_exposure_cohort`: a dynamic
 * cohort of those who performed its exposure since its start — the flag's
 * `$feature_flag_called`, or its custom exposure's event or action with
 * that exposure's event filters, flattened. PostHog drops its person,
 * cohort and other filters, as here; it keeps an element or HogQL filter,
 * which a cohort here cannot hold, so one is refused rather than dropped.
 */
export function exposureCohortOf(
	experiment: StoredExperiment,
):
	| { cohort: { name: string; description: string; filters: Json } }
	| { refused: ExperimentRefusal } {
	if (!experiment.external && experiment.feature_flag_id === null)
		return refusal("feature_flag_key", SAID.noExposureFlag);
	if (experiment.start_date === null) return refusal("start_date", SAID.noExposureStart);
	if (experiment.exposure_cohort !== null)
		return refusal("exposure_cohort", SAID.hasExposureCohort);
	const exposure = experiment.exposure;
	let key: string | number = "$feature_flag_called";
	let eventType: "events" | "actions" = "events";
	let eventFilters: unknown[] = [
		{
			key: "$feature_flag",
			value: [experiment.feature_flag_key],
			operator: "exact",
			type: "event",
		},
	];
	if (
		exposure &&
		(typeof exposure.action === "number" ||
			(typeof exposure.event === "string" && exposure.event !== ""))
	) {
		if (typeof exposure.action === "number") {
			key = exposure.action;
			eventType = "actions";
		} else key = exposure.event as string;
		const flat = flatFilters(exposure.filters);
		const unheld = flat.find((filter) => filter.type === "sql" || filter.type === "element");
		if (unheld) {
			return refusal(
				"exposure.filters",
				`An exposure cohort holds its exposure's event property filters only: its ${String(unheld.type)} filter cannot be one here`,
			);
		}
		eventFilters = structuredClone(flat.filter((filter) => filter.type === "event"));
	}
	return {
		cohort: {
			name: `Users exposed to experiment "${experiment.name}"`,
			description: "",
			filters: {
				properties: {
					type: "OR",
					values: [
						{
							type: "OR",
							values: [
								{
									type: "behavioral",
									value: "performed_event",
									key,
									negation: false,
									event_type: eventType,
									event_filters: eventFilters,
									explicit_datetime: new Date(experiment.start_date).toISOString(),
								},
							],
						},
					],
				},
			},
		},
	};
}

// ---------------------------------------------------------------------------
// Shared metrics and holdouts.

export interface SavedMetricFields {
	name?: string;
	description?: string | null;
	metric?: Json;
	tags?: string[];
}

/** Another shared metric with this name, as names compare, without regard to case. */
function savedMetricNameTaken(
	name: string | undefined,
	saved: readonly StoredSavedMetric[],
	id?: number,
): { refused: ExperimentRefusal } | null {
	if (name === undefined) return null;
	const other = saved.find((one) => one.id !== id && one.name.toLowerCase() === name.toLowerCase());
	return other ? conflicted(`shared metric ${other.id} has the name ${other.name} already`) : null;
}

/**
 * A shared metric made, PostHog's `create_saved_metric`: its metric's uuid
 * the server's, a promoted inline metric's replaced, so the two never read
 * each other's points.
 */
export function planSavedMetric(
	fields: SavedMetricFields,
	ctx: {
		now: number;
		by: string;
		id: number;
		uuid: () => string;
		saved: readonly StoredSavedMetric[];
	},
): { metric: StoredSavedMetric } | { refused: ExperimentRefusal } {
	const taken = savedMetricNameTaken(fields.name, ctx.saved);
	if (taken) return taken;
	return {
		metric: {
			id: ctx.id,
			name: fields.name ?? "",
			description: fields.description ?? null,
			metric: { ...(structuredClone(fields.metric ?? {}) as MetricDoc), uuid: ctx.uuid() },
			tags: normalizedTags(fields.tags ?? []),
			created_at: ctx.now,
			created_by: ctx.by,
			updated_at: ctx.now,
		},
	};
}

/**
 * A shared metric changed, PostHog's `update_saved_metric`: its uuid kept,
 * one sent that is not it refused.
 */
export function planSavedMetricChange(
	current: StoredSavedMetric,
	fields: SavedMetricFields,
	ctx: { now: number; saved: readonly StoredSavedMetric[] },
): { metric: StoredSavedMetric } | { refused: ExperimentRefusal } {
	const taken = savedMetricNameTaken(fields.name, ctx.saved, current.id);
	if (taken) return taken;
	const next = structuredClone(current);
	if (fields.metric !== undefined) {
		const sent = fields.metric.uuid;
		if (sent !== undefined && sent !== current.metric.uuid) {
			return refusal("metric.uuid", "Saved metric UUID cannot be changed");
		}
		next.metric = { ...(structuredClone(fields.metric) as MetricDoc), uuid: current.metric.uuid };
	}
	if (fields.name !== undefined) next.name = fields.name;
	if (fields.description !== undefined) next.description = fields.description;
	if (fields.tags !== undefined) next.tags = normalizedTags(fields.tags);
	const changed = JSON.stringify(next) !== JSON.stringify(current);
	if (changed) next.updated_at = ctx.now;
	return { metric: next };
}

export interface HoldoutFields {
	name?: string;
	description?: string | null;
	exclusion_percentage?: number;
}

/**
 * The flag writes a holdout's change takes: every rule naming it held out
 * by its new share, or, deleted, by none. PostHog's approval action, which
 * rewrites every linked flag and the holdout in one transaction.
 */
export function holdoutFlagWrites(
	holdoutId: number,
	exclusion: number | null,
	flags: readonly StoredFlag[],
): ExperimentFlagWrite[] {
	const writes: ExperimentFlagWrite[] = [];
	for (const flag of flags) {
		let touched = false;
		const rules = flag.filters.rules.map((rule) => {
			if (rule.rule_type !== "experiment" || rule.holdout?.id !== holdoutId) return rule;
			touched = true;
			if (exclusion === null) {
				const { holdout: _gone, ...rest } = rule;
				return rest as ExperimentRule;
			}
			return { ...rule, holdout: { ...rule.holdout, exclusion_percentage: exclusion } };
		});
		if (touched)
			writes.push({ op: "update", id: flag.id, fields: { filters: { ...flag.filters, rules } } });
	}
	return writes;
}

/** The id a new holdout takes: past every holdout id kept and every one a rule names, so it holds out new people. */
export function nextHoldoutId(last: number, flags: readonly StoredFlag[]): number {
	let highest = last;
	for (const flag of flags) {
		for (const rule of flag.filters.rules) {
			if (rule.rule_type === "experiment" && rule.holdout)
				highest = Math.max(highest, rule.holdout.id);
		}
	}
	return highest + 1;
}

/** The experiments a holdout's change or delete reaches: those whose rule names it. */
export function holdingExperiments(
	holdoutId: number,
	experiments: readonly StoredExperiment[],
): StoredExperiment[] {
	return experiments.filter((experiment) => experiment.holdout_id === holdoutId);
}

/** Whether a value is a JSON object: for the API's metric bodies. */
export const isJsonObject = isObject;

// ---------------------------------------------------------------------------
// Routers (§5.62, `routers.ts`): an experiment whose flag is its routes.

/** Why a router refuses a field an experiment takes. */
const routerFixed = (field: string) =>
	refusal(field, `A router's split is its routes and its holdout: no \`${field}\`.`);

/** The router's split as its results read it: the holdout's share for the control, the rest evenly. */
function routerSnapshot(
	experimentId: number,
	config: Config,
	holdout: { id: number; exclusion_percentage: number },
): Snapshot {
	const routes = routesOf(config);
	const keys = routedKeys(routes);
	const rest = (100 - holdout.exclusion_percentage) / Math.max(keys.length, 1);
	const values = new Map(
		config.rules.flatMap((rule) =>
			rule.rule_type === "experiment"
				? rule.variants.map((one) => [one.key, one.value] as const)
				: [],
		),
	);
	return {
		experiment_id: experimentId,
		variants: [
			{
				key: ROUTER_CONTROL,
				weight: holdout.exclusion_percentage,
				value: values.get(ROUTER_CONTROL) ?? ROUTER_CONTROL,
			},
			...keys.map((key) => ({ key, weight: rest, value: values.get(key) ?? key })),
		],
		rollout_percentage:
			config.rules[0]?.rule_type === "experiment" ? config.rules[0].rollout_percentage : 100,
		holdout: { id: holdout.id, exclusion_percentage: holdout.exclusion_percentage },
		aggregation_group_type_index: null,
	};
}

/** The slot experiment, or the router, not ended that already routes or splits `slot`. */
function slotTaken(
	slot: string,
	ctx: Pick<ExperimentContext, "experiments" | "flags">,
	type: ExperimentType,
	except?: number,
): StoredExperiment | undefined {
	return ctx.experiments.find(
		(one) =>
			one.id !== except &&
			one.type === type &&
			!one.deleted &&
			one.end_date === null &&
			(type === "router"
				? one.router?.slot === slot
				: ruleOf(
						one,
						ctx.flags.find((flag) => flag.id === one.feature_flag_id),
					)?.metadata?.slot === slot),
	);
}

/**
 * `POST /v0/experiments` of `type: "router"`, as `POST /v0/routers` sends
 * it: its routes checked, its holdout named, its flag made of them. One
 * router a slot, not ended.
 */
function planRouterCreate(
	experiment: StoredExperiment,
	fields: ExperimentFields,
	ctx: ExperimentContext,
	launched: boolean,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } {
	for (const field of [
		"external",
		"variants",
		"experiment_id",
		"aggregation_group_type_index",
		"bandit",
	] as const) {
		const sent = fields[field];
		if (sent !== undefined && sent !== null && sent !== false) return routerFixed(field);
	}
	const read = readRoutes(fields.routes);
	if ("problem" in read) return refusal(read.problem.attr, read.problem.detail);
	const targets = readTargets(fields.targets);
	if ("problem" in targets) return refusal(targets.problem.attr, targets.problem.detail);
	const holdout = holdoutNamed(fields.holdout_id ?? null, ctx);
	if (!holdout) {
		return refusal(
			"holdout_id",
			"A router keeps a holdout: name one, or let `POST /v0/routers` make it of `holdout_percentage`.",
		);
	}
	if ("refused" in holdout) return holdout;
	if (holdout.holdout.exclusion_percentage <= 0) {
		return refusal("holdout_id", "A router's holdout holds someone out: more than 0%.");
	}
	if ((experiment.baseline ?? ROUTER_CONTROL) !== ROUTER_CONTROL) {
		return refusal("baseline", "A router's baseline is its holdout, the control.");
	}
	const key = experiment.feature_flag_key;
	if (!FLAG_KEY.test(key))
		return refusal("feature_flag_key", "a flag key is letters, digits, `_` and `-`");
	if (ctx.flags.some((flag) => flag.key === key)) {
		return refusal(
			"feature_flag_key",
			`A feature flag with key '${key}' already exists: a router makes its own flag, its rules its routes. Pick a new key.`,
		);
	}
	const slot = typeof fields.slot === "string" && fields.slot !== "" ? fields.slot : null;
	if (slot !== null) {
		const taken = slotTaken(slot, ctx, "router");
		if (taken) {
			return conflicted(
				`The slot \`${slot}\` already has a router not ended (${taken.id}): add a route to it, or end it, first.`,
				{ experiment_id: taken.id },
			);
		}
	}
	const made = routerConfig(read.routes, {
		experimentId: experiment.id,
		slot,
		targets: targets.targets,
		values: new Map(Object.entries(fields.route_values ?? {})),
		holdout: holdout.holdout,
		rollout: fields.rollout_percentage ?? 100,
		paused: false,
	});
	if ("missing" in made) {
		return refusal(
			"routes",
			`The variant \`${made.missing}\` is none of the slot's live variants: a router routes to a variant its slot experiment has.`,
		);
	}
	experiment.router = { slot, targets: targets.targets };
	experiment.holdout_id = holdout.holdout.id;
	const checked = checkedAgainstVariants(experiment, [ROUTER_CONTROL, ...routedKeys(read.routes)]);
	if (checked) return checked;
	if (launched) experiment.snapshot = routerSnapshot(experiment.id, made.config, holdout.holdout);
	return {
		plan: {
			experiment,
			flags: [
				{
					op: "create",
					key,
					fields: {
						name: `Router ${experiment.name}`,
						filters: made.config as unknown as Json,
						active: launched,
					} as unknown as FlagFields,
				},
			],
		},
	};
}

/**
 * `PATCH` of a router: its routes, targets, rollout, holdout (a draft's),
 * or its routed variants' values, each written to its flag's rules, a route
 * keeping its rule (its id and seed) by its key. A launch by its start date
 * unpauses every route.
 */
function planRouterUpdate(
	current: StoredExperiment,
	experiment: StoredExperiment,
	fields: ExperimentFields,
	flag: StoredFlag | undefined,
	ctx: ExperimentContext,
	launching: boolean,
): { writes: ExperimentFlagWrite[] } | { refused: ExperimentRefusal } {
	for (const field of ["variants", "aggregation_group_type_index", "bandit"] as const) {
		const sent = fields[field];
		if (sent !== undefined && sent !== null) return routerFixed(field);
	}
	if (fields.baseline !== undefined && (fields.baseline ?? ROUTER_CONTROL) !== ROUTER_CONTROL) {
		return refusal("baseline", "A router's baseline is its holdout, the control.");
	}
	const holdoutChanged =
		fields.holdout_id !== undefined && fields.holdout_id !== current.holdout_id;
	if (holdoutChanged && isLaunched(current)) return refusal("holdout_id", SAID.runningHoldout);
	const changes =
		fields.routes !== undefined ||
		fields.targets !== undefined ||
		fields.route_values !== undefined ||
		fields.rollout_percentage !== undefined ||
		holdoutChanged ||
		launching;
	if (!changes) return { writes: [] };
	if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
	const rules = routerRules(flag.filters);
	const first = rules[0];
	let routes = routesOf(flag.filters).map(({ rule_id: _id, ...route }) => route);
	if (fields.routes !== undefined) {
		const read = readRoutes(fields.routes);
		if ("problem" in read) return refusal(read.problem.attr, read.problem.detail);
		routes = read.routes;
	}
	let targets = current.router?.targets ?? targetsOf(flag.filters);
	if (fields.targets !== undefined) {
		const read = readTargets(fields.targets);
		if ("problem" in read) return refusal(read.problem.attr, read.problem.detail);
		targets = read.targets;
	}
	let holdout = first?.holdout
		? { id: first.holdout.id, exclusion_percentage: first.holdout.exclusion_percentage }
		: ctx.holdouts.find((one) => one.id === current.holdout_id);
	if (holdoutChanged) {
		const named = holdoutNamed(fields.holdout_id ?? null, ctx);
		if (!named) return refusal("holdout_id", "A router keeps a holdout.");
		if ("refused" in named) return named;
		holdout = named.holdout;
	}
	if (!holdout) return refusal("holdout_id", "A router keeps a holdout.");
	const values = new Map<string, FlagValue>(
		rules.flatMap((rule) => rule.variants.map((one) => [one.key, one.value] as const)),
	);
	for (const [key, value] of Object.entries(fields.route_values ?? {})) values.set(key, value);
	const slot = current.router?.slot ?? null;
	const made = routerConfig(
		routes,
		{
			experimentId: first?.experiment_id ?? current.id,
			slot,
			targets,
			values,
			holdout,
			rollout: fields.rollout_percentage ?? first?.rollout_percentage ?? 100,
			paused: launching ? false : (first?.paused ?? false),
		},
		flag.filters,
	);
	if ("missing" in made) {
		return refusal(
			"routes",
			`The variant \`${made.missing}\` is none of the slot's live variants: a router routes to a variant its slot experiment has.`,
		);
	}
	experiment.router = { slot, targets };
	if (holdoutChanged) experiment.holdout_id = holdout.id;
	const checked = checkedAgainstVariants(experiment, [ROUTER_CONTROL, ...routedKeys(routes)]);
	if (checked) return checked;
	if (launching || (isLaunched(current) && experiment.end_date === null)) {
		experiment.snapshot = routerSnapshot(experiment.id, made.config, holdout);
	}
	return {
		writes: [
			{
				op: "update",
				id: flag.id,
				fields: {
					filters: made.config as unknown as Json,
					...(launching ? { active: true } : {}),
				} as unknown as FlagFields,
			},
		],
	};
}

/**
 * A router's lifecycle where it differs from an experiment's: its launch,
 * pause and resume write every route; a ship, a cut and a bandit's version
 * are an experiment's alone. Null for an action it takes as any does.
 */
function routerLifecycle(
	current: StoredExperiment,
	experiment: StoredExperiment,
	change: Lifecycle,
	flag: StoredFlag | undefined,
	ctx: ExperimentContext,
): { plan: ExperimentPlan } | { refused: ExperimentRefusal } | null {
	const plan = (flags: ExperimentFlagWrite[] = []) => ({ plan: { experiment, flags } });
	const everyRoute = (paused: boolean): Config | null =>
		flag
			? {
					...flag.filters,
					rules: flag.filters.rules.map((rule) =>
						isRouterRule(rule) ? { ...rule, paused } : rule,
					),
				}
			: null;
	switch (change.action) {
		case "launch": {
			if (isLaunched(current)) return refusal("start_date", SAID.alreadyLaunched);
			if (!flag) return refusal("start_date", SAID.flagDeleted);
			const filters = everyRoute(false) as Config;
			const first = routerRules(filters)[0];
			if (!first?.holdout) return refusal("start_date", "A router keeps a holdout.");
			experiment.start_date = ctx.now;
			if (change.running_time_calculation) {
				experiment.running_time_calculation = {
					...current.running_time_calculation,
					...change.running_time_calculation,
				};
			}
			experiment.snapshot = routerSnapshot(first.experiment_id, filters, first.holdout);
			return plan([{ op: "update", id: flag.id, fields: { filters, active: true } }]);
		}
		case "pause":
		case "resume": {
			if (!isLaunched(current)) return refusal("start_date", SAID.notLaunched);
			if (isStopped(current)) return refusal("end_date", SAID.alreadyEnded);
			if (!flag) return refusal("feature_flag_key", SAID.noLinkedFlag);
			const pausing = change.action === "pause";
			const rules = routerRules(flag.filters);
			if (rules.length > 0 && rules.every((rule) => rule.paused === pausing)) {
				return refusal("status", pausing ? SAID.alreadyPaused : SAID.notPaused);
			}
			return plan([
				{ op: "update", id: flag.id, fields: { filters: everyRoute(pausing) as Config } },
			]);
		}
		case "ship_variant":
			return refusal(
				"variant_key",
				"A router routes each audience to its own variant: nothing ships. End it, or graduate a route's variant in the code.",
			);
		case "cut_variants":
		case "bandit_version":
		case "optimizer_candidate":
		case "add_arm":
			return refusal("status", "A router's variants are its routes': change a route instead.");
		default:
			return null;
	}
}
