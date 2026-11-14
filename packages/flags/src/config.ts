/**
 * A flag's `filters` held to the Rules v2 contract (FLAGS.md §5): the config
 * schema's shape, the registry's semantic constraints, and what this server
 * evaluates. Every problem is reported, in a fixed order: the document's own
 * fields, then each rule's in rule order. Codes and paths follow PostHog's
 * writer (`products/feature_flags/backend/facade/config_validation.py`):
 * - `unsupported` is a document the contract allows and this server does not
 *   evaluate: config versions other than 2;
 * - every other code is a document the contract refuses.
 *
 * Reading, the check is the contract's alone. Writing adds refusals the
 * contract leaves to evaluation time or to PostHog's writer: a pattern RE2
 * cannot compile (`regex.ts`); a group property that names no group type
 * where the flag has none, which reads no group; the string value `$false`;
 * and a request property, `$request.*` (`request.ts`), that is no request
 * property, is a group's, or is compared in a way it cannot hold.
 */

import { Zone } from "@plovent/query";
import { dateOf } from "./dates.ts";
import { pattern } from "./regex.ts";
import { isRequestKey, requestPropertyProblem } from "./request.ts";
import { versionOf } from "./semver.ts";
import { type Config, OPERATORS } from "./types.ts";

export type ProblemCode =
	| "required"
	| "invalid"
	| "unknown_field"
	| "not_unique"
	| "unsupported"
	| "limit_exceeded";

export interface ConfigProblem {
	code: ProblemCode;
	/** Says what is wrong, never what the field holds. */
	detail: string;
	/** The field, from the flag: `filters.rules[2].seed`. */
	attr: string;
}

/** How many group types a project may have, as in PostHog: indexes 0 to 4. */
export const GROUP_TYPES = 5;

export const LIMITS = {
	rules: 100,
	predicates: 100,
	seed: 400,
	variants: { min: 2, max: 20 },
	/** A rule's `metadata`, encoded as JSON. */
	metadataBytes: 4096,
	/** Object and array levels in `metadata`, counting it as the first. */
	metadataDepth: 20,
	/** Object and array levels in an object value, counting it as the first. */
	valueDepth: 20,
} as const;

/** The contract's operators: a person property's, and the cohort and flag ones. */
const CONTRACT_OPERATORS = new Set<string>([...OPERATORS, "in", "not_in", "flag_evaluates_to"]);

const ROOT_FIELDS = new Set([
	"version",
	"return_type",
	"default_value",
	"rules",
	"aggregation_group_type_index",
]);

/** What a Rules v1 document has at its root and a Rules v2 one never does. */
const V1_FIELDS = new Set([
	"groups",
	"multivariate",
	"payloads",
	"super_groups",
	"holdout_groups",
	"holdout",
	"feature_enrollment",
	"early_exit",
	"bucketing_identifier",
]);

const COMMON_RULE_FIELDS = ["id", "rule_type", "targeting", "description", "metadata"];
const ASSIGNMENT_FIELDS = [
	"rollout_percentage",
	"on_rollout_miss",
	"assignment_algorithm",
	"seed",
	"assign_by",
];
const RULE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
	targeted_release: new Set([...COMMON_RULE_FIELDS, "value"]),
	percentage_rollout: new Set([...COMMON_RULE_FIELDS, "value", ...ASSIGNMENT_FIELDS]),
	experiment: new Set([
		...COMMON_RULE_FIELDS,
		...ASSIGNMENT_FIELDS,
		"experiment_id",
		"paused",
		"variants",
		"holdout",
	]),
};

const PROPERTY_FIELDS = new Set([
	"key",
	"value",
	"type",
	"operator",
	"group_type_index",
	"negation",
	"cohort_name",
	"group_key_names",
	"label",
]);

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const VARIANT_KEY = /^[a-zA-Z0-9_-]+$/;

const STRING_OPERATORS = new Set([
	"regex",
	"not_regex",
	"icontains",
	"not_icontains",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
]);
const NUMBER_OPERATORS = new Set(["gt", "gte", "lt", "lte"]);
const LIST_OPERATORS = new Set(["icontains_multi", "not_icontains_multi"]);
const DATE_OPERATORS = new Set(["is_date_exact", "is_date_after", "is_date_before"]);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** Decimal places in a number's shortest round-trip form, as PostHog's writer counts them. */
function decimals(value: number): number {
	const [mantissa = "", exponent = "0"] = String(value).split("e");
	const fraction = mantissa.split(".")[1]?.length ?? 0;
	return Math.max(0, fraction - Number(exponent));
}

/** Every number in a JSON value is finite: `1e400` parses to Infinity. */
function finite(value: unknown): boolean {
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(finite);
	if (isObject(value)) return Object.values(value).every(finite);
	return true;
}

/** Object and array levels, counting the value itself as the first. */
function depth(value: unknown): number {
	if (Array.isArray(value)) return 1 + Math.max(0, ...value.map(depth));
	if (isObject(value)) return 1 + Math.max(0, ...Object.values(value).map(depth));
	return 0;
}

const UTC = Zone.of("UTC");

/** A semver filter value as PostHog's reader takes it: numeric parts before any `-`. */
function semverWritten(operator: string, value: string): boolean {
	const written = operator === "semver_wildcard" ? value.replace(/[.*]+$/, "") : value;
	const parts = (written.split("-")[0] ?? "").split(".").slice(0, 3);
	return parts.every((part) => /^\d+$/.test(part.trim())) && versionOf(written) !== null;
}

class Check {
	readonly problems: ConfigProblem[] = [];
	readonly writing: boolean;

	constructor(writing: boolean) {
		this.writing = writing;
	}

	add(code: ProblemCode, attr: string, detail: string): void {
		this.problems.push({ code, attr, detail });
	}

	/** Records `required` or `invalid` for `object[name]`; true when it is there and passes. */
	field(
		object: Json,
		name: string,
		path: string,
		ok: (value: unknown) => boolean,
		detail: string,
		required = true,
	): boolean {
		if (!Object.hasOwn(object, name)) {
			if (required) this.add("required", `${path}.${name}`, "This field is required.");
			return false;
		}
		if (!ok(object[name])) {
			this.add("invalid", `${path}.${name}`, detail);
			return false;
		}
		return true;
	}

	closed(
		object: Json,
		fields: ReadonlySet<string>,
		path: string,
		hint?: (name: string) => string | undefined,
	) {
		for (const name of Object.keys(object)) {
			if (!fields.has(name)) {
				this.add("unknown_field", `${path}.${name}`, hint?.(name) ?? "Unknown field.");
			}
		}
	}

	percentage(object: Json, name: string, path: string): void {
		if (
			!this.field(
				object,
				name,
				path,
				(v) => typeof v === "number" && Number.isFinite(v),
				"Must be a number.",
			)
		) {
			return;
		}
		const value = object[name] as number;
		if (value < 0 || value > 100)
			this.add("invalid", `${path}.${name}`, "Must be between 0 and 100.");
		else if (decimals(value) > 2) {
			this.add("invalid", `${path}.${name}`, "Must have at most 2 decimal places.");
		}
	}
}

/** The largest magnitude a number value may have: 2^53 − 1, as JavaScript counts exactly. */
const LARGEST = Number.MAX_SAFE_INTEGER;

/** Every number in a JSON value, at any depth, within ±(2^53 − 1). */
function inRange(value: unknown): boolean {
	if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= LARGEST;
	if (Array.isArray(value)) return value.every(inRange);
	if (isObject(value)) return Object.values(value).every(inRange);
	return true;
}

/**
 * The value check for a return type (contract 2.3.0): a boolean; a non-empty
 * string; a number within ±(2^53 − 1); or an object, not an array, nested 20
 * deep at most, whose numbers are in the same range. Writing, a string is not
 * `$false`, which events store for a flag that is off (PostHog#107733).
 */
function valueOf(
	returnType: unknown,
	writing: boolean,
): { ok: (v: unknown) => boolean; detail: string } | null {
	if (returnType === "boolean")
		return { ok: (v) => typeof v === "boolean", detail: "Must be true or false." };
	if (returnType === "string") {
		return writing
			? {
					ok: (v) => typeof v === "string" && v !== "" && v !== FALSE_SENTINEL,
					detail: "Must be a non-empty string other than $false.",
				}
			: { ok: (v) => typeof v === "string" && v !== "", detail: "Must be a non-empty string." };
	}
	if (returnType === "number") {
		return {
			ok: (v) => typeof v === "number" && inRange(v),
			detail: "Must be a number within ±(2^53 − 1).",
		};
	}
	if (returnType === "object") {
		return {
			ok: (v) => isObject(v) && depth(v) <= LIMITS.valueDepth && inRange(v),
			detail: `Must be an object, nested at most ${LIMITS.valueDepth} levels, its numbers within ±(2^53 − 1).`,
		};
	}
	return null;
}

/** What events store for a flag that is off, so never a string value's. */
const FALSE_SENTINEL = "$false";

export interface Checked {
	/** The document as a config, when there is no problem with it. */
	config: Config | null;
	problems: ConfigProblem[];
}

/**
 * Checks a flag's `filters`. `writing` adds the refusal of patterns
 * evaluation could not run.
 */
export function checkConfig(document: unknown, options: { writing?: boolean } = {}): Checked {
	const check = new Check(options.writing ?? false);
	if (!isObject(document)) {
		check.add("invalid", "filters", "Must be an object.");
		return { config: null, problems: check.problems };
	}
	const version = document.version;
	if (!Object.hasOwn(document, "version"))
		check.add("required", "filters.version", "This field is required.");
	else if (typeof version !== "number")
		check.add("invalid", "filters.version", "Must be the number 2.");
	else if (version !== 2) {
		check.add(
			"unsupported",
			"filters.version",
			version === 1
				? "Rules v1 is not accepted. Write config version 2."
				: `Config version ${version} is not supported. This server reads version 2.`,
		);
	}
	check.closed(document, ROOT_FIELDS, "filters", (name) =>
		V1_FIELDS.has(name) ? "A Rules v1 field. Config version 2 does not have it." : undefined,
	);

	const returnType = document.return_type;
	const returnTypeOk = check.field(
		document,
		"return_type",
		"filters",
		(v) => v === "boolean" || v === "string" || v === "number" || v === "object",
		"Must be boolean, string, number or object.",
	);
	const typed = returnTypeOk ? valueOf(returnType, check.writing) : null;
	if (!Object.hasOwn(document, "default_value")) {
		check.add("required", "filters.default_value", "This field is required.");
	} else if (typed && document.default_value !== null && !typed.ok(document.default_value)) {
		check.add("invalid", "filters.default_value", `${typed.detail.slice(0, -1)}, or null.`);
	}
	const grouped = Object.hasOwn(document, "aggregation_group_type_index");
	check.field(
		document,
		"aggregation_group_type_index",
		"filters",
		(v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) < GROUP_TYPES,
		`Must be a group type's index, 0 to ${GROUP_TYPES - 1}.`,
		false,
	);

	if (check.field(document, "rules", "filters", Array.isArray, "Must be an array.")) {
		const rules = document.rules as unknown[];
		if (rules.length > LIMITS.rules) {
			check.add("limit_exceeded", "filters.rules", `At most ${LIMITS.rules} rules are allowed.`);
		} else {
			const ids = new Set<string>();
			for (const [index, rule] of rules.entries()) {
				const path = `filters.rules[${index}]`;
				checkRule(check, rule, path, typed, grouped);
				const id = isObject(rule) ? rule.id : undefined;
				if (typeof id === "string" && UUID.test(id)) {
					if (ids.has(id.toLowerCase()))
						check.add("not_unique", `${path}.id`, "Rule ids must be unique.");
					ids.add(id.toLowerCase());
				}
			}
		}
	}
	const problems = check.problems;
	return { config: problems.length === 0 ? (document as unknown as Config) : null, problems };
}

function checkRule(
	check: Check,
	rule: unknown,
	path: string,
	typed: ReturnType<typeof valueOf>,
	grouped: boolean,
): void {
	if (!isObject(rule)) {
		check.add("invalid", path, "Must be an object.");
		return;
	}
	if (
		!check.field(
			rule,
			"rule_type",
			path,
			(v) => typeof v === "string" && Object.hasOwn(RULE_FIELDS, v),
			"Must be targeted_release, percentage_rollout or experiment.",
		)
	) {
		return;
	}
	const ruleType = rule.rule_type as string;
	check.closed(rule, RULE_FIELDS[ruleType] as ReadonlySet<string>, path, (name) =>
		ASSIGNMENT_FIELDS.includes(name)
			? "Only percentage_rollout and experiment rules have this field."
			: name === "value" && ruleType === "experiment"
				? "An experiment's values are its variants'."
				: undefined,
	);
	check.field(rule, "id", path, (v) => typeof v === "string" && UUID.test(v), "Must be a UUID.");
	checkTargeting(check, rule, path, grouped);
	check.field(rule, "description", path, (v) => typeof v === "string", "Must be a string.", false);
	if (check.field(rule, "metadata", path, isObject, "Must be an object.", false)) {
		const metadata = rule.metadata;
		if (!finite(metadata)) check.add("invalid", `${path}.metadata`, "Numbers must be finite.");
		else if (depth(metadata) > LIMITS.metadataDepth) {
			check.add("invalid", `${path}.metadata`, `Must nest at most ${LIMITS.metadataDepth} levels.`);
		} else if (new TextEncoder().encode(JSON.stringify(metadata)).length > LIMITS.metadataBytes) {
			check.add("limit_exceeded", `${path}.metadata`, "The rule metadata is too large.");
		}
	}
	if (ruleType !== "experiment" && typed) check.field(rule, "value", path, typed.ok, typed.detail);
	else if (ruleType !== "experiment") check.field(rule, "value", path, () => true, "");

	if (ruleType === "targeted_release") return;
	check.percentage(rule, "rollout_percentage", path);
	check.field(
		rule,
		"on_rollout_miss",
		path,
		(v) => v === "continue" || v === "return_default",
		"Must be continue or return_default.",
	);
	check.field(rule, "assignment_algorithm", path, (v) => v === "sha1_60_v1", "Must be sha1_60_v1.");
	check.field(
		rule,
		"seed",
		path,
		(v) => typeof v === "string" && [...v].length >= 1 && [...v].length <= LIMITS.seed,
		`Must be between 1 and ${LIMITS.seed} characters.`,
	);
	if (
		check.field(rule, "assign_by", path, (v) => v === "person", "Must be person.", false) &&
		grouped
	) {
		check.add(
			"invalid",
			`${path}.assign_by`,
			"A group flag assigns by its group. Leave this field out.",
		);
	}

	if (ruleType !== "experiment") return;
	check.field(rule, "experiment_id", path, Number.isSafeInteger, "Must be an integer.");
	check.field(rule, "paused", path, (v) => typeof v === "boolean", "Must be true or false.");
	if (check.field(rule, "variants", path, Array.isArray, "Must be an array.")) {
		checkVariants(check, rule.variants as unknown[], `${path}.variants`, typed);
	}
	if (check.field(rule, "holdout", path, isObject, "Must be an object.", false)) {
		const holdout = rule.holdout as Json;
		const at = `${path}.holdout`;
		check.closed(holdout, new Set(["id", "seed", "exclusion_percentage"]), at);
		check.field(holdout, "id", at, Number.isSafeInteger, "Must be an integer.");
		check.field(
			holdout,
			"seed",
			at,
			(v) => typeof v === "string" && [...v].length >= 1 && [...v].length <= LIMITS.seed,
			`Must be between 1 and ${LIMITS.seed} characters.`,
		);
		check.percentage(holdout, "exclusion_percentage", at);
	}
}

function checkVariants(
	check: Check,
	variants: unknown[],
	path: string,
	typed: ReturnType<typeof valueOf>,
): void {
	const { min, max } = LIMITS.variants;
	if (variants.length < min || variants.length > max) {
		check.add("invalid", path, `Must have between ${min} and ${max} variants.`);
		return;
	}
	const keys = new Set<string>();
	let hundredths = 0;
	let summable = true;
	for (const [index, variant] of variants.entries()) {
		const at = `${path}[${index}]`;
		if (!isObject(variant)) {
			check.add("invalid", at, "Must be an object.");
			summable = false;
			continue;
		}
		check.closed(variant, new Set(["key", "weight", "value"]), at);
		if (
			check.field(
				variant,
				"key",
				at,
				(v) => typeof v === "string" && VARIANT_KEY.test(v),
				"Must be letters, digits, _ and -.",
			)
		) {
			const key = variant.key as string;
			if (keys.has(key)) check.add("not_unique", `${at}.key`, "Variant keys must be unique.");
			keys.add(key);
		}
		const before = check.problems.length;
		check.percentage(variant, "weight", at);
		if (check.problems.length > before) summable = false;
		else hundredths += Math.round((variant.weight as number) * 100);
		if (typed) check.field(variant, "value", at, typed.ok, typed.detail);
		else check.field(variant, "value", at, () => true, "");
	}
	if (summable && hundredths !== 10_000) {
		check.add("invalid", path, "The weights must add up to exactly 100.");
	}
}

function checkTargeting(check: Check, rule: Json, path: string, grouped: boolean): void {
	if (!check.field(rule, "targeting", path, isObject, "Must be an object.")) return;
	const targeting = rule.targeting as Json;
	const at = `${path}.targeting`;
	check.closed(targeting, new Set(["properties"]), at);
	if (!check.field(targeting, "properties", at, Array.isArray, "Must be an array.")) return;
	const properties = targeting.properties as unknown[];
	if (properties.length > LIMITS.predicates) {
		check.add(
			"limit_exceeded",
			`${at}.properties`,
			`At most ${LIMITS.predicates} properties are allowed per rule.`,
		);
		return;
	}
	for (const [index, property] of properties.entries()) {
		checkProperty(check, property, `${at}.properties[${index}]`, grouped);
	}
}

function checkProperty(check: Check, property: unknown, path: string, grouped: boolean): void {
	if (!isObject(property)) {
		check.add("invalid", path, "Must be an object.");
		return;
	}
	check.closed(property, PROPERTY_FIELDS, path);
	check.field(
		property,
		"key",
		path,
		(v) => typeof v === "string" && v !== "",
		"Must be a non-empty string.",
	);
	const typeOk = check.field(
		property,
		"type",
		path,
		(v) => v === "person" || v === "cohort" || v === "group" || v === "flag",
		"Must be person, cohort, group or flag.",
	);
	check.field(
		property,
		"negation",
		path,
		(v) => v === null || typeof v === "boolean",
		"Must be true, false or null.",
		false,
	);
	for (const name of ["cohort_name", "label"]) {
		check.field(
			property,
			name,
			path,
			(v) => v === null || typeof v === "string",
			"Must be a string or null.",
			false,
		);
	}
	check.field(
		property,
		"group_key_names",
		path,
		(v) => v === null || (isObject(v) && Object.values(v).every((n) => typeof n === "string")),
		"Must be an object of strings, or null.",
		false,
	);
	if (!typeOk) return;
	const type = property.type as string;
	const key = typeof property.key === "string" ? property.key : "";
	if (check.writing && type === "group" && isRequestKey(key)) {
		check.add("invalid", `${path}.type`, "A request property is read as a person property's.");
		return;
	}
	if (type === "group") {
		// PostHog's mixed targeting: a group property reads the group of its own
		// type, or of the flag's when it names none (`group_filter_index`).
		const index = property.group_type_index ?? null;
		if (
			index !== null &&
			!(Number.isSafeInteger(index) && (index as number) >= 0 && (index as number) < GROUP_TYPES)
		) {
			check.add(
				"invalid",
				`${path}.group_type_index`,
				`Must be a group type's index, 0 to ${GROUP_TYPES - 1}, or null.`,
			);
			return;
		}
		// Naming none in a person flag, it reads no group at all, as PostHog's would.
		if (check.writing && index === null && !grouped) {
			check.add(
				"invalid",
				`${path}.group_type_index`,
				"A group property in a person flag names its group type.",
			);
			return;
		}
		checkPropertyValue(check, property, path);
		return;
	}
	if (type === "cohort") {
		// PostHog's: the key is `id`, the value the cohort's id, and no operator reads as `in`.
		check.field(
			property,
			"key",
			path,
			(v) => v === "id",
			"Must be id: a cohort is named by its id.",
		);
		check.field(property, "value", path, Number.isSafeInteger, "Must be a cohort's id.");
		check.field(
			property,
			"operator",
			path,
			(v) => v === null || v === "in" || v === "not_in",
			"Must be in, not_in or null.",
			false,
		);
		check.field(
			property,
			"group_type_index",
			path,
			(v) => v === null,
			"Only group properties have a group type index.",
			false,
		);
		return;
	}
	check.field(
		property,
		"group_type_index",
		path,
		(v) => v === null,
		"Only group properties have a group type index.",
		false,
	);
	if (type === "flag") {
		const operator = property.operator ?? "exact";
		if (typeof operator !== "string" || !CONTRACT_OPERATORS.has(operator)) {
			check.add("invalid", `${path}.operator`, "Unknown operator.");
			return;
		}
		if (operator !== "flag_evaluates_to") {
			check.add("invalid", `${path}.operator`, "A flag property uses flag_evaluates_to.");
		}
		check.field(
			property,
			"value",
			path,
			(v) => typeof v === "boolean" || (typeof v === "string" && v !== ""),
			"Must be true, false or a non-empty string.",
		);
		return;
	}
	// The request's own, `$request.*`: a name it has, compared as it can hold.
	if (check.writing && isRequestKey(key)) {
		const problem = requestPropertyProblem(key, property.operator, property.value);
		if (problem) {
			check.add("invalid", `${path}.${problem.attr}`, problem.detail);
			return;
		}
	}
	checkPropertyValue(check, property, path);
}

/** A person or group property's operator, and its value for that operator. */
function checkPropertyValue(check: Check, property: Json, path: string): void {
	const operator = property.operator ?? "exact";
	if (typeof operator !== "string" || !CONTRACT_OPERATORS.has(operator)) {
		check.add("invalid", `${path}.operator`, "Unknown operator.");
		return;
	}
	if (operator === "in" || operator === "not_in" || operator === "flag_evaluates_to") {
		check.add("invalid", `${path}.operator`, "Only cohort or flag properties use this operator.");
		return;
	}
	const problem = valueProblem(operator, property.value, check.writing);
	if (problem) check.add("invalid", `${path}.value`, problem);
}

/** What is wrong with a person property's value for its operator, as PostHog's reader checks it. */
export function valueProblem(operator: string, value: unknown, writing: boolean): string | null {
	if (!finite(value)) return "Numbers must be finite.";
	if (STRING_OPERATORS.has(operator)) {
		if (typeof value !== "string") return "Must be a string.";
		if (writing && (operator === "regex" || operator === "not_regex")) {
			if (pattern(value) === null) {
				return "Must be a regular expression in RE2 syntax: lookaround and backreferences are not supported.";
			}
		}
		return null;
	}
	if (NUMBER_OPERATORS.has(operator)) {
		return typeof value === "string" || typeof value === "number"
			? null
			: "Must be a number or a string.";
	}
	if (LIST_OPERATORS.has(operator)) return Array.isArray(value) ? null : "Must be an array.";
	if (operator.startsWith("semver_")) {
		return typeof value === "string" && semverWritten(operator, value)
			? null
			: "Must be a semver string.";
	}
	if (DATE_OPERATORS.has(operator)) {
		return typeof value === "string" && dateOf(value, UTC, 0) !== null ? null : "Must be a date.";
	}
	return null;
}

/** The ids of the cohorts a config's rules name. */
export function cohortsOf(config: Config): number[] {
	const ids = new Set<number>();
	for (const rule of config.rules) {
		for (const predicate of rule.targeting.properties) {
			if (predicate.type === "cohort") ids.add(predicate.value);
		}
	}
	return [...ids];
}

/** The keys of the flags a config's rules depend on. */
export function dependenciesOf(config: Config): string[] {
	const keys = new Set<string>();
	for (const rule of config.rules) {
		for (const predicate of rule.targeting.properties) {
			if (predicate.type === "flag") keys.add(predicate.key);
		}
	}
	return [...keys];
}

/** Whether some rule is an experiment. */
export const hasExperiment = (config: Config): boolean =>
	config.rules.some((rule) => rule.rule_type === "experiment");
