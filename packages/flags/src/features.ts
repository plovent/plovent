/**
 * PostHog's early access features (`products/early_access_features/backend`
 * at `6e7cc9f`; API.md §5.20): a feature people can opt into, kept with the
 * project's flags, each tied to one boolean person flag.
 *
 * PostHog marks such a flag `feature_enrollment: true`, a Rules v1 field its
 * flags service checks before every condition: a person whose
 * `$feature_enrollment/<flag key>` is true gets the flag, one who set it to
 * anything else does not, and everyone else gets the flag's conditions.
 * Rules v2 has no such field, here or in PostHog's own v2 engine, so the
 * same is two rules first in the flag (`enrollmentRules`), which it gains
 * when the feature reaches a stage people can opt into and loses when it
 * leaves one. A person opted in or out is answered by those rules, with
 * Rules v2's `targeting_match`, where PostHog answers `super_condition_value`.
 *
 * Checked, and its flag written, as PostHog's `EarlyAccessFeatureSerializer`
 * does (`api.py:138-554`), in its words.
 */

import type { ConfigProblem } from "./config.ts";
import type { FlagFields, StoredFlag } from "./store.ts";
import { type FlagOwner, truthy } from "./surveys.ts";

export const FEATURE_STAGES = [
	"draft",
	"concept",
	"alpha",
	"beta",
	"general-availability",
	"archived",
] as const;
export type FeatureStage = (typeof FEATURE_STAGES)[number];

/** The stages where those opted in get the flag: PostHog's `ActiveStage`. */
export const ACTIVE_STAGES: ReadonlySet<FeatureStage> = new Set([
	"alpha",
	"beta",
	"general-availability",
]);

/** The person property posthog-js sets as someone opts in or out: `$feature_enrollment/<flag key>`. */
export const FEATURE_ENROLLMENT = "$feature_enrollment";

type Json = Record<string, unknown>;

export interface StoredFeature {
	/** A time-ordered UUID, as PostHog's `UUIDTModel`. */
	id: string;
	name: string;
	description: string;
	stage: FeatureStage;
	/** A URL, or empty. */
	documentation_url: string;
	payload: unknown;
	/** The flag it gates, which it was linked to or made with when made. */
	feature_flag_id: number | null;
	created_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
}

/** What a feature is made from, or changed by. Absent leaves a field as it is. */
export interface FeatureFields {
	name?: string;
	description?: string;
	stage?: FeatureStage;
	documentation_url?: string;
	payload?: unknown;
	/** Only when it is made. */
	feature_flag_id?: number | null;
	/** On a move to general availability: everyone gets it, whether or not they opted in. */
	rollout_to_all?: boolean;
}

/**
 * Django's `slugify`, which PostHog makes a feature's flag key with: letters
 * as their ASCII bases, lower case; nothing but letters, digits, `_`, `-`
 * and spaces; spaces and dashes run together into one `-`; no `-` or `_` at
 * either end.
 */
export function slugify(value: string): string {
	// Python's `.encode("ascii", "ignore")`: whatever is not ASCII goes.
	const ascii = [...value.normalize("NFKD")].filter((char) => char.charCodeAt(0) < 128).join("");
	return ascii
		.toLowerCase()
		.replace(/[^\w\s-]/g, "")
		.replace(/[-\s]+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "");
}

/** Whether a rule is one of a feature's: its metadata says so. */
const isEnrollmentRule = (rule: unknown) =>
	typeof rule === "object" &&
	rule !== null &&
	(rule as { metadata?: { feature_enrollment?: unknown } }).metadata?.feature_enrollment === true;

/**
 * The rules that answer for whoever opted in or out, first in the flag:
 * true for `$feature_enrollment/<key>` true, as posthog-js sets it, or the
 * text `true`, as PostHog's matcher also takes; false for any other value
 * it holds.
 */
export function enrollmentRules(key: string): Json[] {
	const property = `${FEATURE_ENROLLMENT}/${key}`;
	return [
		{
			rule_type: "targeted_release",
			description: "Opted in to its early access feature",
			metadata: { feature_enrollment: true },
			targeting: {
				properties: [{ type: "person", key: property, operator: "exact", value: ["true"] }],
			},
			value: true,
		},
		{
			rule_type: "targeted_release",
			description: "Opted out of its early access feature",
			metadata: { feature_enrollment: true },
			targeting: {
				properties: [{ type: "person", key: property, operator: "is_set", value: "is_set" }],
			},
			value: false,
		},
	];
}

/** Whether a flag answers opt-ins: its first rules are a feature's. */
export function enrolls(filters: unknown): boolean {
	const rules = (filters as { rules?: unknown[] } | null)?.rules;
	return Array.isArray(rules) && rules.some(isEnrollmentRule);
}

/**
 * A flag's `filters` with opting in answered first, or not at all:
 * PostHog's `set_feature_enrollment`. `release`, where given, replaces the
 * rest of its rules, as a move to general availability for everyone does.
 */
export function withEnrollment(
	filters: Json,
	key: string,
	enrolled: boolean,
	release?: Json[],
): Json {
	const rules = Array.isArray(filters.rules) ? filters.rules : [];
	const rest = release ?? rules.filter((rule) => !isEnrollmentRule(rule));
	return { ...filters, rules: [...(enrolled ? enrollmentRules(key) : []), ...rest] };
}

/** A new feature's flag: PostHog's, one condition of nobody at 0%, for its owner to widen. */
export function newFeatureFilters(key: string, active: boolean): Json {
	return withEnrollment(
		{
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					rule_type: "percentage_rollout",
					targeting: { properties: [] },
					value: true,
					rollout_percentage: 0,
					on_rollout_miss: "continue",
					assignment_algorithm: "sha1_60_v1",
				},
			],
		},
		key,
		active,
	);
}

/** Everyone, as general availability for all leaves the flag: PostHog's one group at 100%. */
const EVERYONE: Json[] = [
	{ rule_type: "targeted_release", targeting: { properties: [] }, value: true },
];

const problem = (attr: string, detail: string, code: ConfigProblem["code"] = "invalid") => ({
	refused: { status: 400 as const, problems: [{ code, attr, detail }] },
});

export type FeatureRefusal =
	| { status: 400; problems: ConfigProblem[] }
	| { status: 409; detail: string };

/** A write to a feature's flag: made with it, or changed. */
export type FeatureFlagWrite =
	| { op: "create"; key: string; fields: FlagFields }
	| { op: "update"; id: number; fields: FlagFields };

export interface FeaturePlan {
	feature: StoredFeature;
	flag: FeatureFlagWrite | null;
}

export interface FeatureContext {
	current: StoredFeature | null;
	/** The project's features, the current one among them. */
	features: readonly StoredFeature[];
	/** The project's flags, not deleted. */
	flags: readonly StoredFlag[];
	/** What owns each flag that something does: surveys' and features'. */
	owners: ReadonlyMap<number, FlagOwner>;
	now: number;
	by: string;
	id: string;
}

const OWNER_LABELS: Record<FlagOwner, string> = {
	experiment: "an experiment",
	survey: "a survey",
	product_tour: "a product tour",
	early_access_feature: "an early access feature",
};

/** A URL as DRF's `URLField` takes one: http, https, ftp or ftps, with a host. */
function isUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return ["http:", "https:", "ftp:", "ftps:"].includes(url.protocol) && url.hostname !== "";
	} catch {
		return false;
	}
}

/**
 * A create or a change, planned: checked as PostHog's serializers check it,
 * and its flag's write: made with it where it names none, or opting in
 * answered first as its stage moves to one people can opt into, and no
 * longer as it moves to one they cannot.
 */
export function planFeature(
	fields: FeatureFields,
	ctx: FeatureContext,
): { plan: FeaturePlan } | { refused: FeatureRefusal } {
	const { current, flags } = ctx;
	if (fields.documentation_url && !isUrl(fields.documentation_url)) {
		return problem("documentation_url", "Enter a valid URL.");
	}
	if (fields.documentation_url !== undefined && fields.documentation_url.length > 800) {
		return problem("documentation_url", "Ensure this field has no more than 800 characters.");
	}
	if (!current && fields.payload === null) return problem("payload", "This field may not be null.");

	if (!current) {
		const stage = fields.stage as FeatureStage;
		const active = ACTIVE_STAGES.has(stage);
		const feature: StoredFeature = {
			id: ctx.id,
			name: fields.name as string,
			description: fields.description ?? "",
			stage,
			documentation_url: fields.documentation_url ?? "",
			payload: fields.payload ?? {},
			feature_flag_id: null,
			created_at: ctx.now,
			created_by: ctx.by,
		};
		const linkedId = fields.feature_flag_id;
		if (linkedId) {
			const flag = flags.find((one) => one.id === linkedId);
			if (!flag) return problem("feature_flag_id", "Feature Flag with this ID does not exist");
			if (ctx.features.some((one) => one.feature_flag_id === flag.id)) {
				return problem(
					"feature_flag_id",
					`Linked feature flag ${flag.key} already has a feature attached to it.`,
				);
			}
			const owner = ctx.owners.get(flag.id);
			if (owner && owner !== "early_access_feature") {
				return problem(
					"feature_flag_id",
					`The feature flag ${flag.key} already belongs to ${OWNER_LABELS[owner]}. Pick a different flag, or edit this one where it is already used.`,
				);
			}
			if (flag.filters.aggregation_group_type_index !== undefined) {
				return problem(
					"feature_flag_id",
					"Group-based feature flags are not supported for Early Access Features.",
				);
			}
			// Rules v2's variants: values of another type than on or off, or an experiment's split.
			if (
				flag.filters.return_type !== "boolean" ||
				flag.filters.rules.some((rule) => rule.rule_type === "experiment")
			) {
				return problem(
					"feature_flag_id",
					"Multivariate feature flags are not supported for Early Access Features.",
				);
			}
			feature.feature_flag_id = flag.id;
			// Only a stage people can opt into touches a flag that was there.
			const write: FeatureFlagWrite | null = active
				? {
						op: "update",
						id: flag.id,
						fields: { filters: withEnrollment(flag.filters as unknown as Json, flag.key, true) },
					}
				: null;
			return { plan: { feature, flag: write } };
		}
		const key = slugify(feature.name);
		if (!key) {
			return problem(
				"name",
				"A feature flag key can't be built from this name. Rename this feature using letters (a-z) or numbers, or link an existing flag instead.",
			);
		}
		const taken = flags.find((one) => one.key === key);
		if (taken) {
			const remedy = ctx.owners.has(taken.id)
				? "Rename this feature."
				: "Rename this feature, or link the existing flag instead.";
			return problem("name", `A feature flag with the key '${key}' already exists. ${remedy}`);
		}
		return {
			plan: {
				feature,
				flag: {
					op: "create",
					key,
					fields: {
						name: `Feature Flag for Early Access Feature ${feature.name}`,
						filters: newFeatureFilters(key, active),
						active: true,
					},
				},
			},
		};
	}

	const feature: StoredFeature = { ...structuredClone(current) };
	if (fields.name !== undefined) feature.name = fields.name;
	if (fields.description !== undefined) feature.description = fields.description;
	if (fields.documentation_url !== undefined) feature.documentation_url = fields.documentation_url;
	if (fields.payload !== undefined) feature.payload = truthy(fields.payload) ? fields.payload : {};
	const before = current.stage;
	const after = fields.stage;
	if (after !== undefined) feature.stage = after;
	const flag = flags.find((one) => one.id === current.feature_flag_id);
	let write: FeatureFlagWrite | null = null;
	if (flag) {
		const filters = flag.filters as unknown as Json;
		if (
			after !== undefined &&
			before !== after &&
			after === "general-availability" &&
			fields.rollout_to_all
		) {
			write = {
				op: "update",
				id: flag.id,
				fields: { filters: withEnrollment(filters, flag.key, false, EVERYONE) },
			};
		} else if (after !== undefined && !ACTIVE_STAGES.has(before) && ACTIVE_STAGES.has(after)) {
			write = {
				op: "update",
				id: flag.id,
				fields: { filters: withEnrollment(filters, flag.key, true) },
			};
		} else if (after !== undefined && !ACTIVE_STAGES.has(after) && enrolls(filters)) {
			// Even unchanged, as PostHog's, though a flag already without them is left alone.
			write = {
				op: "update",
				id: flag.id,
				fields: { filters: withEnrollment(filters, flag.key, false) },
			};
		}
	}
	return { plan: { feature, flag: write } };
}

/** A feature's flag, its opting in no longer answered: what a feature's deletion leaves of it. */
export function unenrolledWrite(
	feature: StoredFeature,
	flags: readonly StoredFlag[],
): FeatureFlagWrite | null {
	const flag = flags.find((one) => one.id === feature.feature_flag_id);
	if (!flag || !enrolls(flag.filters)) return null;
	return {
		op: "update",
		id: flag.id,
		fields: { filters: withEnrollment(flag.filters as unknown as Json, flag.key, false) },
	};
}

/**
 * The features posthog-js lists, as PostHog's
 * `MinimalEarlyAccessFeatureSerializer` gives each, at any stage: the
 * endpoint keeps the stages asked. No owner is kept here, so none is named.
 */
export function sdkFeatures(
	features: readonly StoredFeature[],
	flags: readonly StoredFlag[],
): Json[] {
	const keyOf = new Map(flags.map((flag) => [flag.id, flag.key]));
	return [...features]
		.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((feature) => ({
			id: feature.id,
			name: feature.name,
			description: feature.description,
			stage: feature.stage,
			documentationUrl: feature.documentation_url,
			flagKey:
				feature.feature_flag_id === null ? null : (keyOf.get(feature.feature_flag_id) ?? null),
			payload: truthy(feature.payload) ? feature.payload : {},
			assignee: null,
		}));
}
