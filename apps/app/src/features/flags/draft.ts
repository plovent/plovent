/**
 * A flag as its form holds it, and the Rules v2 config it writes (FLAGS.md
 * §5): every field as text while it's typed, read into the API's shapes and
 * checked where the form can tell, so a mistake is said beside its field
 * before the API is asked. What the form can't tell (a cohort that isn't
 * there, a regular expression RE2 refuses) the API says, in its words.
 *
 * A rule kept from the flag keeps its id, so its seed and who it assigns
 * stay as they were; a rule whose kind changes is a new one, as the API
 * reads it.
 */

import type { FlagEdit, FlagInput, FlagObject } from "../../lib/api.ts";
import type { Rule } from "./rules.ts";

export type Returns = "boolean" | "string" | "number" | "object";
export type RuleKind = Rule["rule_type"];
export type ConditionType = "person" | "group" | "cohort" | "flag";

/** The operators the form offers, as `rules.ts` says them. */
export const OPERATOR_CHOICES = [
	{ value: "exact", label: "is" },
	{ value: "is_not", label: "is not" },
	{ value: "icontains", label: "contains" },
	{ value: "not_icontains", label: "doesn't contain" },
	{ value: "starts_with", label: "starts with" },
	{ value: "ends_with", label: "ends with" },
	{ value: "regex", label: "matches" },
	{ value: "not_regex", label: "doesn't match" },
	{ value: "gt", label: ">" },
	{ value: "gte", label: "≥" },
	{ value: "lt", label: "<" },
	{ value: "lte", label: "≤" },
	{ value: "is_set", label: "is set" },
	{ value: "is_not_set", label: "is not set" },
	{ value: "is_date_before", label: "is before" },
	{ value: "is_date_after", label: "is after" },
	{ value: "semver_eq", label: "is version" },
	{ value: "semver_gt", label: "is a version above" },
	{ value: "semver_lt", label: "is a version below" },
] as const;
export type Operator = (typeof OPERATOR_CHOICES)[number]["value"];

const UNARY = new Set<string>(["is_set", "is_not_set"]);
const NUMERIC = new Set<string>(["gt", "gte", "lt", "lte"]);
const LISTED = new Set<string>(["exact", "is_not"]);

export interface ConditionDraft {
	type: ConditionType;
	/** A property's name; a flag's key; unused for a cohort. */
	key: string;
	operator: Operator;
	/** A property's value, a cohort's id, or a flag's value (`true`, `false` or a variant). */
	value: string;
	negation: boolean;
	/** A group condition's group type, `""` for the flag's own. */
	groupType: string;
	/**
	 * A kept condition's value as the flag has it, and the text the form made
	 * of it: sent back as it was while its operator and text are untouched, so
	 * a kept `"Acme, Inc."` stays one value, not a list of two.
	 */
	kept?: { operator: Operator; text: string; value: unknown } | undefined;
}

export interface VariantDraft {
	key: string;
	weight: string;
	/** Its value: the key itself where left empty and the flag returns text. */
	value: string;
}

export interface RuleDraft {
	/** The kept rule this edits, where it's one: its id, seed and the rest go back with it. */
	kept?: Rule;
	kind: RuleKind;
	conditions: ConditionDraft[];
	value: string;
	rollout: string;
	onMiss: "continue" | "return_default";
	variants: VariantDraft[];
}

export interface FlagDraft {
	key: string;
	name: string;
	returnType: Returns;
	defaultValue: string;
	active: boolean;
	runtime: "all" | "client" | "server";
	/** `""` for people; else the group type a group flag assigns. */
	groupType: string;
	rules: RuleDraft[];
}

/** A value said as the form holds it. */
const textOf = (value: unknown): string =>
	value === null || value === undefined
		? ""
		: typeof value === "string"
			? value
			: JSON.stringify(value);

export const newCondition = (): ConditionDraft => ({
	type: "person",
	key: "",
	operator: "exact",
	value: "",
	negation: false,
	groupType: "",
});

export const newRule = (returnType: Returns, kind: RuleKind = "percentage_rollout"): RuleDraft => ({
	kind,
	conditions: [],
	value: returnType === "boolean" ? "true" : "",
	rollout: kind === "percentage_rollout" ? "0" : "100",
	onMiss: "return_default",
	variants:
		kind === "experiment"
			? [
					{ key: "control", weight: "50", value: "" },
					{ key: "test", weight: "50", value: "" },
				]
			: [],
});

/** A new flag: on/off, off for everyone until a rule says, as an agent's starts. */
export const newFlag = (): FlagDraft => ({
	key: "",
	name: "",
	returnType: "boolean",
	defaultValue: "false",
	active: true,
	runtime: "all",
	groupType: "",
	rules: [newRule("boolean")],
});

/** The form's draft of a flag kept. */
export function draftOf(flag: FlagObject): FlagDraft {
	const rules = flag.filters.rules as Rule[];
	return {
		key: flag.key,
		name: flag.name,
		returnType: flag.filters.return_type,
		defaultValue: textOf(flag.filters.default_value),
		active: flag.active,
		runtime: flag.evaluation_runtime,
		groupType:
			flag.filters.aggregation_group_type_index === undefined
				? ""
				: String(flag.filters.aggregation_group_type_index),
		rules: rules.map((rule) => ({
			kept: rule,
			kind: rule.rule_type,
			conditions: rule.targeting.properties.map((property) => {
				// A cohort's `negation` turns its operator about (packages/flags, evaluate.ts): the
				// form shows and sends the one that results, `in` or `not in`, and no negation.
				const operator = (
					property.type === "cohort"
						? (property.operator === "not_in") !== Boolean(property.negation)
							? "is_not"
							: "exact"
						: (property.operator ?? "exact")
				) as Operator;
				const value =
					property.type === "cohort"
						? String(property.value)
						: Array.isArray(property.value)
							? property.value.map(textOf).join(", ")
							: textOf(property.value);
				return {
					type: property.type,
					key: property.type === "cohort" ? "" : property.key,
					operator,
					value,
					negation: property.type === "cohort" ? false : Boolean(property.negation),
					...(property.type === "person" || property.type === "group"
						? { kept: { operator, text: value, value: property.value } }
						: {}),
					groupType:
						property.type === "group" && typeof property.group_type_index === "number"
							? String(property.group_type_index)
							: "",
				};
			}),
			value: rule.rule_type === "experiment" ? "" : textOf(rule.value),
			rollout: rule.rule_type === "targeted_release" ? "100" : String(rule.rollout_percentage),
			onMiss: rule.rule_type === "targeted_release" ? "return_default" : rule.on_rollout_miss,
			variants:
				rule.rule_type === "experiment"
					? rule.variants.map((variant) => ({
							key: variant.key,
							weight: String(variant.weight),
							value: variant.value === variant.key ? "" : textOf(variant.value),
						}))
					: [],
		})),
	};
}

/** What was wrong, by where: `key`, `default`, `rules.0.value`, `rules.1.conditions.0.value`… */
export type Problems = Record<string, string>;

const PERCENT = /^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/;
const KEY = /^[A-Za-z0-9_-]{1,400}$/;
const VARIANT_KEY = /^[A-Za-z0-9_-]+$/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** A value typed for the flag's return type: the value, or what's wrong with it. */
export function valueFrom(
	text: string,
	returnType: Returns,
): { value: boolean | string | number | Record<string, unknown> } | { problem: string } {
	const typed = text.trim();
	switch (returnType) {
		case "boolean":
			if (typed === "true" || typed === "false") return { value: typed === "true" };
			return { problem: "True or false" };
		case "string":
			if (typed === "") return { problem: "Say what it gives" };
			if (typed === "$false")
				return { problem: "`$false` is what events store for a flag that's off" };
			return { value: typed };
		case "number": {
			const number = Number(typed);
			if (typed === "" || !Number.isFinite(number) || Math.abs(number) > MAX_SAFE) {
				return { problem: "A number" };
			}
			return { value: number };
		}
		case "object": {
			try {
				const parsed: unknown = JSON.parse(typed);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					return { value: parsed as Record<string, unknown> };
				}
			} catch {
				// Said below.
			}
			return { problem: 'A JSON object, such as {"color": "blue"}' };
		}
	}
}

/** A condition's value, as the API takes it for its operator. */
function conditionValue(condition: ConditionDraft): unknown {
	const typed = condition.value.trim();
	if (UNARY.has(condition.operator)) return condition.operator;
	const { kept } = condition;
	if (kept && kept.operator === condition.operator && kept.text === condition.value) {
		return kept.value;
	}
	if (NUMERIC.has(condition.operator) && typed !== "" && Number.isFinite(Number(typed))) {
		return Number(typed);
	}
	if (LISTED.has(condition.operator) && typed.includes(",")) {
		return typed
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
	}
	return typed;
}

const groupIndex = (text: string): number | undefined => {
	const typed = text.trim();
	return typed === "" ? undefined : Number(typed);
};

/** A rule's conditions as the API takes them, and what's wrong with them. */
function propertiesOf(rule: RuleDraft, at: string, problems: Problems) {
	return rule.conditions.map((condition, c) => {
		const here = `${at}.conditions.${c}`;
		const negation = condition.negation || undefined;
		switch (condition.type) {
			case "cohort": {
				const id = Number(condition.value.trim());
				if (!Number.isSafeInteger(id) || id < 1) problems[`${here}.value`] = "A cohort's id";
				return {
					type: "cohort" as const,
					key: "id" as const,
					value: id,
					operator: condition.operator === "is_not" ? ("not_in" as const) : ("in" as const),
				};
			}
			case "flag": {
				if (!KEY.test(condition.key.trim())) problems[`${here}.key`] = "A flag's key";
				const typed = condition.value.trim();
				if (typed === "") problems[`${here}.value`] = "true, false or a variant";
				return {
					type: "flag" as const,
					key: condition.key.trim(),
					operator: "flag_evaluates_to" as const,
					value: typed === "true" ? true : typed === "false" ? false : typed,
					...(negation ? { negation } : {}),
				};
			}
			default: {
				if (condition.key.trim() === "") problems[`${here}.key`] = "A property";
				if (!UNARY.has(condition.operator) && condition.value.trim() === "") {
					problems[`${here}.value`] = "A value";
				}
				if (
					condition.type === "group" &&
					condition.groupType.trim() !== "" &&
					!/^[0-4]$/.test(condition.groupType.trim())
				) {
					problems[`${here}.groupType`] = "0 to 4";
				}
				const group = condition.type === "group" ? groupIndex(condition.groupType) : undefined;
				return {
					type: condition.type,
					key: condition.key.trim(),
					operator: condition.operator,
					value: conditionValue(condition),
					...(negation ? { negation } : {}),
					...(group === undefined ? {} : { group_type_index: group }),
				};
			}
		}
	});
}

/** The experiment ids the flag's split rules use: a new one takes the next. */
const nextExperimentId = (rules: readonly RuleDraft[]) =>
	Math.max(
		0,
		...rules.map((rule) => (rule.kept?.rule_type === "experiment" ? rule.kept.experiment_id : 0)),
	) + 1;

/**
 * The flag's config as the API takes it, and every problem the form can
 * see, by where; none where it can be asked.
 */
export function filtersOf(draft: FlagDraft): {
	filters: NonNullable<FlagInput["filters"]>;
	problems: Problems;
} {
	const problems: Problems = {};
	const typedDefault = draft.defaultValue.trim();
	let defaultValue: unknown = null;
	if (typedDefault !== "") {
		const read = valueFrom(typedDefault, draft.returnType);
		if ("problem" in read) problems.default = read.problem;
		else defaultValue = read.value;
	}
	if (draft.groupType.trim() !== "" && !/^[0-4]$/.test(draft.groupType.trim())) {
		problems.groupType = "0 to 4";
	}
	let experimentId = nextExperimentId(draft.rules);
	const rules = draft.rules.map((rule, r) => {
		const at = `rules.${r}`;
		const properties = propertiesOf(rule, at, problems);
		// The kept rule's id and what the form doesn't show go back where its kind is the same.
		const same = rule.kept?.rule_type === rule.kind ? rule.kept : undefined;
		const keep = same
			? {
					id: same.id,
					...(same.description === undefined ? {} : { description: same.description }),
					...(same.metadata === undefined ? {} : { metadata: same.metadata }),
				}
			: {};
		const targeting = { properties };
		const rollout = Number(rule.rollout.trim());
		if (rule.kind !== "targeted_release" && !PERCENT.test(rule.rollout.trim())) {
			problems[`${at}.rollout`] = "0 to 100, at most two decimals";
		}
		if (rule.kind === "experiment") {
			if (rule.variants.length < 2 || rule.variants.length > 20) {
				problems[`${at}.variants`] = "2 to 20 variants";
			}
			const keys = new Set<string>();
			let total = 0;
			const variants = rule.variants.map((variant, i) => {
				const key = variant.key.trim();
				if (!VARIANT_KEY.test(key))
					problems[`${at}.variants.${i}.key`] = "Letters, digits, _ and -";
				else if (keys.has(key)) problems[`${at}.variants.${i}.key`] = "Each variant once";
				keys.add(key);
				const weight = Number(variant.weight.trim());
				if (!PERCENT.test(variant.weight.trim())) {
					problems[`${at}.variants.${i}.weight`] = "0 to 100";
				} else total += Math.round(weight * 100);
				let value: unknown = key;
				if (variant.value.trim() !== "" || draft.returnType !== "string") {
					const read = valueFrom(variant.value, draft.returnType);
					if ("problem" in read) problems[`${at}.variants.${i}.value`] = read.problem;
					else value = read.value;
				}
				return { key, weight, value };
			});
			if (!problems[`${at}.variants`] && total !== 10_000) {
				problems[`${at}.variants`] = `The weights add up to ${total / 100}, not 100`;
			}
			const sameExperiment = same?.rule_type === "experiment" ? same : undefined;
			return {
				...keep,
				rule_type: "experiment" as const,
				targeting,
				rollout_percentage: rollout,
				on_rollout_miss: rule.onMiss,
				experiment_id: sameExperiment?.experiment_id ?? experimentId++,
				paused: sameExperiment?.paused ?? false,
				variants,
				...(sameExperiment?.holdout
					? {
							holdout: {
								id: sameExperiment.holdout.id,
								exclusion_percentage: sameExperiment.holdout.exclusion_percentage,
							},
						}
					: {}),
			};
		}
		const read = valueFrom(rule.value, draft.returnType);
		if ("problem" in read) problems[`${at}.value`] = read.problem;
		const value = "problem" in read ? null : read.value;
		if (rule.kind === "targeted_release") {
			return { ...keep, rule_type: "targeted_release" as const, targeting, value };
		}
		return {
			...keep,
			rule_type: "percentage_rollout" as const,
			targeting,
			rollout_percentage: rollout,
			on_rollout_miss: rule.onMiss,
			value,
		};
	});
	const group = groupIndex(draft.groupType);
	return {
		filters: {
			version: 2,
			return_type: draft.returnType,
			default_value: defaultValue as never,
			rules: rules as never,
			...(group === undefined ? {} : { aggregation_group_type_index: group }),
		},
		problems,
	};
}

/** A new flag as the API makes it, and what's wrong with it. */
export function flagRequestOf(draft: FlagDraft): { flag: FlagInput; problems: Problems } {
	const { filters, problems } = filtersOf(draft);
	if (!KEY.test(draft.key.trim())) problems.key = "Letters, digits, _ and -";
	else if (draft.key.trim() === "local") problems.key = "`local` is a site's server's feed";
	return {
		flag: {
			key: draft.key.trim(),
			...(draft.name.trim() ? { name: draft.name.trim() } : {}),
			filters,
			active: draft.active,
			evaluation_runtime: draft.runtime,
		},
		problems,
	};
}

/** A kept flag's change, whole, as it was at its version, and what's wrong with it. */
export function flagChangeOf(
	draft: FlagDraft,
	version: number,
): {
	change: FlagEdit;
	problems: Problems;
} {
	const { filters, problems } = filtersOf(draft);
	return {
		change: {
			name: draft.name.trim(),
			filters,
			active: draft.active,
			evaluation_runtime: draft.runtime,
			expected_version: version,
		},
		problems,
	};
}
