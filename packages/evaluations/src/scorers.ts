/**
 * Scorers: what a score definition's config may be, and whether a value
 * scores against one, as PostHog checks both
 * (products/ai_observability/backend/score_definition_configs.py and
 * score_validation.py at 019dfc5109); and the two documents a scorer is
 * kept as in the project's flags object, the definition and each immutable
 * version of its config (PostHog's `ScoreDefinition` and
 * `ScoreDefinitionVersion`, models/score_definitions.py).
 *
 * A config is checked as its kind's DRF serializer checks one, and kept as
 * that serializer's `validated_data`: its declared fields in their order,
 * those not sent left out, an option's undeclared keys dropped, a passing
 * rule's categories sorted. A refusal is DRF's report of one
 * (`serializer.errors`): each field's messages, nested as the serializers
 * nest, every field's at once; `firstScorerError` picks the one PostHog's
 * error handler answers with.
 *
 * A value is checked against a version's config as PostHog checks a
 * review's (an exact `Decimal`, here its text) or an offline result's (a
 * float, here a number): within the bounds, and on a step counted from
 * `min`, else from 0. A float is let off by a millionth of a step, and by
 * four ulps, at most a trillionth, at a bound, so SDK arithmetic such as
 * `0.1 + 0.2` scores. Python's exact `Decimal` and `Fraction` arithmetic is
 * BigInt fractions here.
 *
 * Where this differs from PostHog, by design:
 * - A field takes its own JSON type only, as every DRF port of this API's
 *   does (packages/api/src/drf.ts): a label or key is a string, a bound a
 *   number, `true_is_failure` a boolean, where DRF would make a string of a
 *   number, a number of `"3"` or `true`, and a boolean of `"yes"`.
 * - A bound or step that is not finite (JSON's `1e400`) is refused: "A
 *   valid number is required." PostHog takes it, then fails to store it.
 * - JavaScript has one kind of number: a whole one is written in a message
 *   as an int (`Ensure this value increments by 1.`), where a bound PostHog
 *   kept through its float field reads `1.0`.
 * - A `Decimal`'s text takes ASCII digits only, and an exponent within
 *   10,000 either way: beyond that, PostHog's `Fraction` of it never ends.
 */

import { pythonOr } from "./messages.ts";
import { pythonNumber, pythonStr, pythonValueRepr } from "./python.ts";
import { pythonLen } from "./textsampling.ts";

// ---- Kinds and documents ------------------------------------------------------

export const SCORER_KINDS = ["categorical", "numeric", "boolean"] as const;
export type ScorerKind = (typeof SCORER_KINDS)[number];

/** One choice of a categorical scorer: a stable key, and what reviewers read. */
export interface CategoricalScoreOption {
	key: string;
	label: string;
}

export interface CategoricalScorerConfig {
	/** Ordered; keys unique. */
	options: CategoricalScoreOption[];
	/** `single` unless sent. */
	selection_mode?: "single" | "multiple";
	min_selections?: number | null;
	max_selections?: number | null;
	/** The keys that pass, sorted; null or left out for neutral scores. */
	passing_rule?: { categories: string[] } | null;
}

export interface NumericScorerConfig {
	min?: number | null;
	max?: number | null;
	step?: number | null;
	/** Pass at or above (`gte`), or at or below (`lte`), the threshold; null or left out for neutral scores. */
	passing_rule?: { operator: "gte" | "lte"; threshold: number } | null;
}

export interface BooleanScorerConfig {
	/** Whether true means failure: false, null or left out, true passes. */
	true_is_failure?: boolean | null;
	true_label?: string;
	false_label?: string;
}

export type ScorerConfig = CategoricalScorerConfig | NumericScorerConfig | BooleanScorerConfig;

/**
 * A scorer as the flags object keeps it (kind `score_definition`): PostHog's
 * `ScoreDefinition`, with its current version's number, id and config
 * beside, so a list or a read needs no version document. Its versions are
 * the chain `current_version_id` starts.
 */
export interface StoredScoreDefinition {
	/** Time-ordered, as PostHog's `UUIDTModel`'s. */
	id: string;
	/** At most 255 characters, stripped. */
	name: string;
	/** Empty for none. */
	description: string;
	/** Fixed once made. */
	kind: ScorerKind;
	archived: boolean;
	current_version: number;
	current_version_id: string;
	/** The current version's config. */
	config: ScorerConfig;
	/** The token that made it. */
	created_by: string | null;
	/** Epoch ms. */
	created_at: number;
	/** Epoch ms; each write moves it on, by a millisecond where the clock has not. */
	updated_at: number;
}

/**
 * One immutable version of a scorer's config (kind
 * `score_definition_version`): PostHog's `ScoreDefinitionVersion`. Each
 * names the version it followed, so a scorer's versions are the chain from
 * its `current_version_id`: a version written for a change that was then
 * refused, and left behind by a failure before it could be deleted, is in
 * no scorer's chain, and so is never read.
 */
export interface StoredScoreDefinitionVersion {
	id: string;
	definition_id: string;
	/** From 1, one more than the version it followed. */
	version: number;
	config: ScorerConfig;
	/** The version it followed; null for the first. */
	previous_version_id: string | null;
	created_by: string | null;
	/** Epoch ms. */
	created_at: number;
	/** Epoch ms: when it was made, as a version never changes. */
	updated_at: number;
}

// ---- DRF's reports ----------------------------------------------------------------

/**
 * A refusal as DRF reports one (`serializer.errors`): a field's messages; a
 * nested serializer's own report; a list serializer's, one an item, `{}` for
 * an item that passed; a list field's, keyed by the failing items' indexes.
 * A message DRF leaves bare, as a nested serializer's own refusal raised
 * before its fields are read, is in a list here, as every other is.
 */
export type ScorerErrorDetail = string[] | ScorerErrors | ScorerErrorDetail[];
export interface ScorerErrors {
	[field: string]: ScorerErrorDetail;
}

/** What a check gives: the value as it is kept, or why not. */
export type ScorerChecked<T> = { value: T } | { errors: ScorerErrorDetail };

/** Where DRF puts a refusal of a whole object rather than of one of its fields. */
const NON_FIELD_ERRORS = "non_field_errors";

/**
 * The refusal PostHog's error handler (drf-exceptions-hog) answers with: the
 * first field's, depth first, and the path to it — a field's name, an
 * item's index — without `non_field_errors`, which is the object itself.
 * PostHog's handler stops at a list serializer's first item even where that
 * item passed, and answers `{}`; this goes on to the first that failed.
 */
export function firstScorerError(
	detail: ScorerErrorDetail,
): { path: (string | number)[]; message: string } | null {
	const walk = (
		at: ScorerErrorDetail,
		path: (string | number)[],
	): { path: (string | number)[]; message: string } | null => {
		if (Array.isArray(at)) {
			for (const [index, item] of at.entries()) {
				if (typeof item === "string") return { path, message: item };
				const found = walk(item, [...path, index]);
				if (found) return found;
			}
			return null;
		}
		for (const [key, value] of Object.entries(at)) {
			const next =
				key === NON_FIELD_ERRORS ? path : [...path, /^\d+$/.test(key) ? Number(key) : key];
			const found = walk(value, next);
			if (found) return found;
		}
		return null;
	};
	return walk(detail, []);
}

const MESSAGES = {
	required: "This field is required.",
	null: "This field may not be null.",
	blank: "This field may not be blank.",
	string: "Not a valid string.",
	boolean: "Must be a valid boolean.",
	integer: "A valid integer is required.",
	number: "A valid number is required.",
	nullCharacters: "Null characters are not allowed.",
	noData: "No data provided",
};

const isDict = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON value's type as Python names it (`type(value).__name__`), as `json.loads` makes it. */
function pythonTypeName(value: unknown): string {
	if (value === null) return "NoneType";
	if (Array.isArray(value)) return "list";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

/** What Python's `str.strip()` strips (`str.isspace()`). */
const PYTHON_SPACE: ReadonlySet<number> = new Set([
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
	0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
	0x205f, 0x3000,
]);

/**
 * Python's `str.strip()`. Scanned rather than matched: an anchored regular
 * expression retries each run of spaces inside a long text. Every such
 * space is one UTF-16 unit.
 */
function pythonStrip(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && PYTHON_SPACE.has(text.charCodeAt(start))) start++;
	while (end > start && PYTHON_SPACE.has(text.charCodeAt(end - 1))) end--;
	return text.slice(start, end);
}

/** Python's order of strs: by code point, where JavaScript's sorts by UTF-16 unit. */
function byCodePoint(a: string, b: string): number {
	const x = [...a];
	const y = [...b];
	for (let at = 0; at < Math.min(x.length, y.length); at++) {
		const order = (x[at]?.codePointAt(0) ?? 0) - (y[at]?.codePointAt(0) ?? 0);
		if (order !== 0) return order;
	}
	return x.length - y.length;
}

const LONE_SURROGATE = /\p{Surrogate}/u;

const then = <T, U>(checked: ScorerChecked<T>, next: (value: T) => ScorerChecked<U>) =>
	"errors" in checked ? checked : next(checked.value);

/**
 * DRF's `CharField` of a value sent: blank refused unless allowed; a string
 * only; stripped as Python strips; then each of its validators' refusals —
 * no longer than its most, in code points, no null character, no lone
 * surrogate.
 */
function charField(
	value: unknown,
	options: { max?: number; allowBlank?: boolean } = {},
): ScorerChecked<string> {
	if (typeof value !== "string") return { errors: [MESSAGES.string] };
	const text = pythonStrip(value);
	if (text === "") return options.allowBlank ? { value: "" } : { errors: [MESSAGES.blank] };
	const errors: string[] = [];
	if (options.max !== undefined && pythonLen(text) > options.max)
		errors.push(`Ensure this field has no more than ${options.max} characters.`);
	if (text.includes("\u0000")) errors.push(MESSAGES.nullCharacters);
	const surrogate = LONE_SURROGATE.exec(text)?.[0];
	if (surrogate !== undefined) {
		const code = surrogate.charCodeAt(0).toString(16).toUpperCase();
		errors.push(`Surrogate characters are not allowed: U+${code}.`);
	}
	return errors.length > 0 ? { errors } : { value: text };
}

/** DRF's `ChoiceField`: one of its choices, and `"x" is not a valid choice.` of anything else, as Python's `str()` writes it. */
const choiceField =
	<T extends string>(choices: readonly T[]) =>
	(value: unknown): ScorerChecked<T> =>
		typeof value === "string" && (choices as readonly string[]).includes(value)
			? { value: value as T }
			: { errors: [`"${pythonStr(value)}" is not a valid choice.`] };

/** DRF's `IntegerField`: a whole number, at least `min`. */
function integerField(value: unknown, min: number): ScorerChecked<number> {
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		return { errors: [MESSAGES.integer] };
	if (value < min) return { errors: [`Ensure this value is greater than or equal to ${min}.`] };
	return { value };
}

/** DRF's `FloatField`: a finite number. */
const floatField = (value: unknown): ScorerChecked<number> =>
	typeof value === "number" && Number.isFinite(value) ? { value } : { errors: [MESSAGES.number] };

/** DRF's `BooleanField`: `true` or `false`. */
const booleanField = (value: unknown): ScorerChecked<boolean> =>
	typeof value === "boolean" ? { value } : { errors: [MESSAGES.boolean] };

/** One field a serializer declares. */
interface Field {
	/** Left out when not sent, where DRF's `required` would refuse it. */
	optional?: boolean;
	/** Kept as null when sent null: DRF's `allow_null`. */
	nullable?: boolean;
	/** A value sent, not null: the field's own conversion and validators, then its serializer's `validate_<field>`. */
	check(value: unknown): ScorerChecked<unknown>;
}

/**
 * DRF's `Serializer.to_internal_value`: a dict; each declared field read in
 * order and every field's refusal kept; a field not sent and not required
 * left out of what is kept.
 */
function readFields(
	data: unknown,
	fields: Readonly<Record<string, Field>>,
): { value: Record<string, unknown> } | { errors: ScorerErrors } {
	if (!isDict(data)) {
		return {
			errors: {
				[NON_FIELD_ERRORS]: [
					`Invalid data. Expected a dictionary, but got ${pythonTypeName(data)}.`,
				],
			},
		};
	}
	const value: Record<string, unknown> = {};
	const errors: ScorerErrors = {};
	for (const [name, field] of Object.entries(fields)) {
		const sent = Object.hasOwn(data, name) ? data[name] : undefined;
		if (sent === undefined) {
			if (!field.optional) errors[name] = [MESSAGES.required];
			continue;
		}
		if (sent === null) {
			if (field.nullable) value[name] = null;
			else errors[name] = [MESSAGES.null];
			continue;
		}
		const checked = field.check(sent);
		if ("errors" in checked) errors[name] = checked.errors;
		else value[name] = checked.value;
	}
	return Object.keys(errors).length > 0 ? { errors } : { value };
}

/** A serializer: its fields, and its `validate()` once they all pass. */
interface Serializer {
	fields: Readonly<Record<string, Field>>;
	/** The object's own refusal, a field's message by name; null where it passes. */
	validate?(attrs: Record<string, unknown>): Record<string, string> | null;
}

/** A serializer's run (`run_validation`): its fields, then its `validate()`, each message a list as DRF lists them. */
function runSerializer(
	serializer: Serializer,
	data: unknown,
): ScorerChecked<Record<string, unknown>> {
	const read = readFields(data, serializer.fields);
	if ("errors" in read) return read;
	const refused = serializer.validate?.(read.value) ?? null;
	if (refused === null) return read;
	return {
		errors: Object.fromEntries(
			Object.entries(refused).map(([field, message]) => [field, [message]]),
		),
	};
}

/** DRF's `ListSerializer` (`many=True`): a list, each item the child's, a report an item. */
function listSerializer<T>(
	data: unknown,
	child: (item: unknown) => ScorerChecked<T>,
): ScorerChecked<T[]> {
	if (!Array.isArray(data)) {
		return {
			errors: {
				[NON_FIELD_ERRORS]: [`Expected a list of items but got type "${pythonTypeName(data)}".`],
			},
		};
	}
	const value: T[] = [];
	const errors: ScorerErrorDetail[] = [];
	let failed = false;
	for (const item of data) {
		const checked: ScorerChecked<T> =
			item === null || item === undefined ? { errors: [MESSAGES.null] } : child(item);
		if ("errors" in checked) {
			failed = true;
			errors.push(checked.errors);
		} else {
			value.push(checked.value);
			errors.push({});
		}
	}
	return failed ? { errors } : { value };
}

/** DRF's `ListField`: a list, each item the child's, the failing ones' reports by index. */
function listField<T>(
	data: unknown,
	child: (item: unknown) => ScorerChecked<T>,
): ScorerChecked<T[]> {
	if (!Array.isArray(data))
		return { errors: [`Expected a list of items but got type "${pythonTypeName(data)}".`] };
	const value: T[] = [];
	const errors: ScorerErrors = {};
	for (const [index, item] of data.entries()) {
		const checked: ScorerChecked<T> =
			item === null || item === undefined ? { errors: [MESSAGES.null] } : child(item);
		if ("errors" in checked) errors[String(index)] = checked.errors;
		else value.push(checked.value);
	}
	return Object.keys(errors).length > 0 ? { errors } : { value };
}

// ---- Configs ------------------------------------------------------------------------

export const SCORE_DEFINITION_KEY_PATTERN = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

/**
 * PostHog's `normalize_score_definition_key`: an option key, or a key a
 * review selects, stripped and in lower case, of lowercase letters,
 * numbers, and an underscore or hyphen between them.
 */
export function normalizeScoreDefinitionKey(
	value: string,
	fieldName = "key",
): ScorerChecked<string> {
	const normalized = pythonStrip(value).toLowerCase();
	if (!normalized) return { errors: [`\`${fieldName}\` is required.`] };
	if (!SCORE_DEFINITION_KEY_PATTERN.test(normalized))
		return {
			errors: [`\`${fieldName}\` must use lowercase letters, numbers, underscores, or hyphens.`],
		};
	return { value: normalized };
}

/** `CategoricalScoreOptionSerializer`. */
const OPTION: Serializer = {
	fields: {
		key: {
			check: (value) =>
				then(charField(value, { max: 128 }), (key) => normalizeScoreDefinitionKey(key, "key")),
		},
		label: { check: (value) => charField(value, { max: 256 }) },
	},
};

/** `CategoricalScorePassingRuleSerializer`: category keys only, each once, kept sorted. */
function categoricalPassingRule(data: unknown): ScorerChecked<unknown> {
	if (isDict(data) && Object.keys(data).some((key) => key !== "categories"))
		return {
			errors: { [NON_FIELD_ERRORS]: ["Only category keys may be configured in this rule."] },
		};
	return runSerializer(
		{
			fields: {
				categories: {
					check: (value) =>
						then(
							listField(value, (item) => charField(item, { max: 128 })),
							(categories) =>
								new Set(categories).size === categories.length
									? { value: [...categories].sort(byCodePoint) }
									: { errors: ["Select each passing category only once."] },
						),
				},
			},
		},
		data,
	);
}

const CATEGORICAL: Serializer = {
	fields: {
		options: {
			check: (value) =>
				then(
					listSerializer(value, (item) => runSerializer(OPTION, item)),
					(options): ScorerChecked<unknown> => {
						if (options.length === 0)
							return { errors: ["Provide at least one categorical option."] };
						if (new Set(options.map((option) => option.key)).size !== options.length)
							return { errors: ["Categorical option keys must be unique."] };
						return { value: options };
					},
				),
		},
		selection_mode: { optional: true, check: choiceField(["single", "multiple"]) },
		min_selections: { optional: true, nullable: true, check: (value) => integerField(value, 1) },
		max_selections: { optional: true, nullable: true, check: (value) => integerField(value, 1) },
		passing_rule: { optional: true, nullable: true, check: categoricalPassingRule },
	},
	validate(attrs): Record<string, string> | null {
		const selectionMode = (attrs.selection_mode as string | undefined) || "single";
		const minimum = (attrs.min_selections as number | null | undefined) ?? null;
		const maximum = (attrs.max_selections as number | null | undefined) ?? null;
		const options = (attrs.options as CategoricalScoreOption[] | undefined) ?? [];
		const rule = (attrs.passing_rule as { categories: string[] } | null | undefined) ?? null;
		if (rule !== null) {
			if (selectionMode === "single" && rule.categories.length === 0)
				return { passing_rule: "Choose at least one passing category." };
			const keys = new Set(options.map((option) => option.key));
			if (!rule.categories.every((category) => keys.has(category)))
				return { passing_rule: "Choose passing categories from the configured options." };
		}
		if (selectionMode === "single") {
			if (minimum !== null)
				return {
					min_selections: "`min_selections` is only supported when `selection_mode` is `multiple`.",
				};
			if (maximum !== null)
				return {
					max_selections: "`max_selections` is only supported when `selection_mode` is `multiple`.",
				};
			return null;
		}
		if (minimum !== null && minimum > options.length)
			return {
				min_selections: "Ensure `min_selections` is less than or equal to the number of options.",
			};
		if (maximum !== null && maximum > options.length)
			return {
				max_selections: "Ensure `max_selections` is less than or equal to the number of options.",
			};
		if (minimum !== null && maximum !== null && minimum > maximum)
			return {
				max_selections: "Ensure `max_selections` is greater than or equal to `min_selections`.",
			};
		return null;
	},
};

const NUMERIC_RULE_KEYS: ReadonlySet<string> = new Set(["operator", "threshold"]);

/**
 * `NumericScorePassingRuleSerializer`: an operator and a finite threshold,
 * and nothing else; a threshold that is not a number is refused before the
 * float field could read a string or a boolean as one.
 */
function numericPassingRule(data: unknown): ScorerChecked<unknown> {
	if (isDict(data)) {
		const unknown = Object.keys(data)
			.filter((key) => !NUMERIC_RULE_KEYS.has(key))
			.sort(byCodePoint);
		if (unknown.length > 0)
			return {
				errors: {
					[NON_FIELD_ERRORS]: [`Unsupported passing rule keys: ${pythonValueRepr(unknown)}.`],
				},
			};
		// Python's int too large for a float (`10**400`) is refused here too; in JSON it is already Infinity.
		if (data.threshold !== undefined && typeof data.threshold !== "number")
			return { errors: { threshold: ["Provide a finite number."] } };
	}
	return runSerializer(
		{
			fields: {
				operator: { check: choiceField(["gte", "lte"]) },
				threshold: {
					check: (value) =>
						typeof value === "number" && Number.isFinite(value)
							? { value }
							: { errors: ["Provide a finite number."] },
				},
			},
		},
		data,
	);
}

const NUMERIC: Serializer = {
	fields: {
		min: { optional: true, nullable: true, check: floatField },
		max: { optional: true, nullable: true, check: floatField },
		step: { optional: true, nullable: true, check: floatField },
		passing_rule: { optional: true, nullable: true, check: numericPassingRule },
	},
	validate(attrs): Record<string, string> | null {
		const minimum = (attrs.min as number | null | undefined) ?? null;
		const maximum = (attrs.max as number | null | undefined) ?? null;
		const step = (attrs.step as number | null | undefined) ?? null;
		if (minimum !== null && maximum !== null && minimum > maximum)
			return { max: "Ensure `max` is greater than or equal to `min`." };
		if (step !== null && step <= 0) return { step: "Ensure `step` is greater than 0." };
		const rule = (attrs.passing_rule as { threshold: number } | null | undefined) ?? null;
		if (rule !== null) {
			if (minimum !== null && rule.threshold < minimum)
				return { passing_rule: "The passing threshold must be at least `min`." };
			if (maximum !== null && rule.threshold > maximum)
				return { passing_rule: "The passing threshold must be at most `max`." };
		}
		return null;
	},
};

const BOOLEAN: Serializer = {
	fields: {
		true_is_failure: { optional: true, nullable: true, check: booleanField },
		true_label: { optional: true, check: (value) => charField(value) },
		false_label: { optional: true, check: (value) => charField(value) },
	},
};

const SERIALIZERS: Readonly<Record<ScorerKind, Serializer>> = {
	categorical: CATEGORICAL,
	numeric: NUMERIC,
	boolean: BOOLEAN,
};

const serializerOf = (kind: string): Serializer | null =>
	(SCORER_KINDS as readonly string[]).includes(kind) ? SERIALIZERS[kind as ScorerKind] : null;

const UNSUPPORTED_KIND: ScorerErrors = { kind: ["Unsupported score definition kind."] };

/**
 * A config checked by its kind's serializer, PostHog's
 * `build_score_definition_config_serializer(kind, data=…)` and
 * `is_valid()`: what it keeps, or its report.
 */
export function validateScorerConfig(kind: string, data: unknown): ScorerChecked<ScorerConfig> {
	const serializer = serializerOf(kind);
	if (serializer === null) return { errors: UNSUPPORTED_KIND };
	// DRF's `errors` of a serializer given no data at all.
	if (data === null || data === undefined)
		return { errors: { [NON_FIELD_ERRORS]: [MESSAGES.noData] } };
	return runSerializer(serializer, data) as ScorerChecked<ScorerConfig>;
}

/**
 * A scorer's config as PostHog's `ScoreDefinitionConfigField` reads one, for
 * a scorer of `kind` (the scorer's own, never one sent beside it): a key the
 * kind does not take refused by name, then the kind's serializer. The
 * caller has refused a config not sent or null, as the field does.
 */
export function readScoreDefinitionConfig(
	kind: string,
	data: unknown,
): ScorerChecked<ScorerConfig> {
	const serializer = serializerOf(kind);
	if (serializer === null) return { errors: UNSUPPORTED_KIND };
	if (isDict(data)) {
		const allowed = Object.keys(serializer.fields).sort(byCodePoint);
		const unknown = Object.keys(data)
			.filter((key) => !allowed.includes(key))
			.sort(byCodePoint);
		if (unknown.length > 0)
			return {
				errors: [
					`Unsupported keys for \`kind\` \`${kind}\`: ${pythonValueRepr(unknown)}. Allowed keys: ${pythonValueRepr(allowed)}.`,
				],
			};
	}
	return validateScorerConfig(kind, data);
}

// ---- Exact numbers ---------------------------------------------------------------------

/** A rational, exactly, as Python's `Fraction`: in lowest terms, its denominator positive. */
interface Rational {
	n: bigint;
	d: bigint;
}

const bigAbs = (x: bigint) => (x < 0n ? -x : x);

function gcd(a: bigint, b: bigint): bigint {
	let x = bigAbs(a);
	let y = bigAbs(b);
	while (y !== 0n) [x, y] = [y, x % y];
	return x;
}

function rational(n: bigint, d = 1n): Rational {
	const sign = d < 0n ? -1n : 1n;
	const divisor = gcd(n, d) || 1n;
	return { n: (sign * n) / divisor, d: (sign * d) / divisor };
}

const minus = (a: Rational, b: Rational) => rational(a.n * b.d - b.n * a.d, a.d * b.d);
const compare = (a: Rational, b: Rational): number => {
	const difference = a.n * b.d - b.n * a.d;
	return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};
const lesser = (a: Rational, b: Rational) => (compare(a, b) <= 0 ? a : b);
const absolute = (a: Rational): Rational => ({ n: bigAbs(a.n), d: a.d });

/** Python's `a % b` of fractions, `b` positive: from 0 up to `b`, as Python's floor modulo makes it. */
function modulo(a: Rational, b: Rational): Rational {
	const divisor = b.n * a.d;
	const remainder = (((a.n * b.d) % divisor) + divisor) % divisor;
	return rational(remainder, a.d * b.d);
}

/** A Python `Decimal`: finite as a sign, its coefficient's digits and an exponent; or a special. */
type Decimal =
	| { special: null; negative: boolean; digits: string; exponent: number }
	| { special: "Infinity" | "NaN" | "sNaN"; negative: boolean };

/** The most an exponent may be either way: past it, a fraction's power of ten has no end in sight. */
const MAX_EXPONENT = 10_000;

const DECIMAL_TEXT = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const SPECIAL_TEXT = /^([+-])?(?:(inf|infinity)|(nan|snan)\d*)$/i;

/** `Decimal(text)`: Python's numeric string, its spaces stripped and every underscore dropped; null where Python's raises. */
function parseDecimal(text: string): Decimal | null {
	const cleaned = pythonStrip(text).replaceAll("_", "");
	const special = SPECIAL_TEXT.exec(cleaned);
	if (special) {
		const negative = special[1] === "-";
		if (special[2] !== undefined) return { special: "Infinity", negative };
		return { special: special[3]?.toLowerCase() === "snan" ? "sNaN" : "NaN", negative };
	}
	const match = DECIMAL_TEXT.exec(cleaned);
	if (!match) return null;
	const whole = match[2] ?? "";
	const fraction = match[3] ?? match[4] ?? "";
	const exponent = Number(match[5] ?? "0") - fraction.length;
	if (Math.abs(exponent) > MAX_EXPONENT) return null;
	return {
		special: null,
		negative: match[1] === "-",
		digits: `${whole}${fraction}`.replace(/^0+(?=\d)/, ""),
		exponent,
	};
}

/** A finite `Decimal`'s exact value. */
function rationalOf(decimal: Decimal & { special: null }): Rational {
	const coefficient = BigInt(decimal.digits) * (decimal.negative ? -1n : 1n);
	return decimal.exponent >= 0
		? rational(coefficient * 10n ** BigInt(decimal.exponent))
		: rational(coefficient, 10n ** BigInt(-decimal.exponent));
}

/** `str(Decimal)`: plain while the exponent is not positive and the number not too small, else scientific. */
function decimalText(decimal: Decimal): string {
	const sign = decimal.negative ? "-" : "";
	if (decimal.special !== null) return `${sign}${decimal.special}`;
	const { digits, exponent } = decimal;
	const left = exponent + digits.length;
	const dot = exponent <= 0 && left > -6 ? left : 1;
	let text: string;
	if (dot <= 0) text = `0.${"0".repeat(-dot)}${digits}`;
	else if (dot >= digits.length) text = `${digits}${"0".repeat(dot - digits.length)}`;
	else text = `${digits.slice(0, dot)}.${digits.slice(dot)}`;
	const shift = left - dot;
	return `${sign}${text}${shift === 0 ? "" : `E${shift > 0 ? "+" : "-"}${Math.abs(shift)}`}`;
}

/** Python's `math.isfinite()` of a `Decimal`, which reads it as a float first: `1E+400` is not. */
const finiteAsFloat = (decimal: Decimal) =>
	decimal.special === null && Number.isFinite(Number(`${decimal.digits}e${decimal.exponent}`));

/** `Decimal(str(x))` of a finite float: the shortest digits that read back as it, as Python's `repr` writes them. */
function floatDecimal(x: number): Decimal & { special: null } {
	const [mantissa = "0", power = "0"] = Math.abs(x).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	return {
		special: null,
		negative: x < 0 || Object.is(x, -0),
		digits,
		exponent: Number(power) - (digits.length - 1),
	};
}

/** Python's `math.ulp(x)`: the gap from `|x|` to the next float up, a power of two. */
function ulp(x: number): Rational {
	const bits = new DataView(new ArrayBuffer(8));
	bits.setFloat64(0, x);
	// Zero and the subnormals share the smallest gap, 2^-1074.
	const power = Math.max((bits.getUint16(0) >> 4) & 0x7ff, 1) - 1075;
	return power >= 0 ? rational(2n ** BigInt(power)) : rational(1n, 2n ** BigInt(-power));
}

// ---- Values -----------------------------------------------------------------------------

/** A score's value, as a review or an offline result gives it; one, by the scorer's kind. */
export interface ScoreValue {
	/** A float, as JSON's numbers are; or a `Decimal`'s text, as a DRF `DecimalField` reads a review's. */
	numeric_value?: number | string | null;
	boolean_value?: boolean | null;
	categorical_values?: readonly unknown[] | null;
}

const ZERO: Decimal & { special: null } = {
	special: null,
	negative: false,
	digits: "0",
	exponent: 0,
};
const TRILLIONTH = rational(1n, 10n ** 12n);
const MILLION = 10n ** 6n;

/** `_decimal_from_config`: `Decimal(str(value))`, null for none and where Python's would raise. */
function decimalFromConfig(value: unknown): Decimal | null {
	if (typeof value === "number") return parseDecimal(pythonNumber(value));
	if (typeof value === "string") return parseDecimal(value);
	// `None`; and `str()` of a bool, list or dict, which is no number.
	return null;
}

/** `_int_from_config`: `int(value)` of a str, an int (a bool among them) or a float; null where Python's would raise. */
function intFromConfig(value: unknown): bigint | null {
	if (typeof value === "boolean") return value ? 1n : 0n;
	if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
	if (typeof value !== "string") return null;
	const match = /^([+-]?)(\d+(?:_\d+)*)$/.exec(pythonStrip(value));
	if (!match) return null;
	const magnitude = BigInt((match[2] ?? "0").replaceAll("_", ""));
	return match[1] === "-" ? -magnitude : magnitude;
}

/** `_is_float_on_step`: within a millionth of a step of one, counted from `base`. */
function isFloatOnStep(
	value: Rational,
	base: Decimal & { special: null },
	step: Rational,
): boolean {
	const remainder = modulo(minus(value, rationalOf(base)), step);
	const distance = lesser(remainder, minus(step, remainder));
	return compare(distance, rational(step.n, step.d * MILLION)) <= 0;
}

/**
 * `_is_float_at_boundary`: within four ulps of the bound, but never more
 * than a trillionth of it, nor a trillionth, nor a millionth of the step;
 * at zero, which has no scale, the ulps of 1.
 */
function isFloatAtBoundary(
	value: number,
	boundary: Decimal & { special: null },
	step: Rational | null,
): boolean {
	const bound = rationalOf(boundary);
	const nonZero = bound.n !== 0n;
	const scale = nonZero ? absolute(bound) : rational(1n);
	const gap = nonZero ? ulp(value) : ulp(1);
	let tolerance = lesser(
		lesser(rational(gap.n * 4n, gap.d), rational(scale.n, scale.d * 10n ** 12n)),
		TRILLIONTH,
	);
	if (step !== null) tolerance = lesser(tolerance, rational(step.n, step.d * MILLION));
	return compare(absolute(minus(rationalOf(floatDecimal(value)), bound)), tolerance) <= 0;
}

function validateCategoricalScore(
	config: Readonly<Record<string, unknown>>,
	values: readonly unknown[] | null | undefined,
): Record<string, string> {
	if (values === null || values === undefined)
		return { categorical_values: "This scorer requires `categorical_values`." };
	const options = Array.isArray(config.options) ? (config.options as unknown[]) : [];
	const keys = new Set(
		options.flatMap((option) =>
			isDict(option) && typeof option.key === "string" ? [option.key] : [],
		),
	);
	if (values.some((value) => !keys.has(value as string)))
		return { categorical_values: "Select valid categorical option keys." };
	// `config.get("selection_mode") or "single"`: a mode that is None, empty or false is `single`.
	if (pythonOr(config.selection_mode, "single") === "single") {
		if (values.length !== 1)
			return { categorical_values: "This scorer allows exactly one categorical option." };
		return {};
	}
	const minimum = intFromConfig(config.min_selections);
	const maximum = intFromConfig(config.max_selections);
	const count = BigInt(values.length);
	if (minimum !== null && count < minimum)
		return { categorical_values: `Select at least ${minimum} categorical options.` };
	if (maximum !== null && count > maximum)
		return { categorical_values: `Select no more than ${maximum} categorical options.` };
	return {};
}

const INVALID_NUMERIC_CONFIG = {
	numeric_value: "This scorer has an invalid numeric configuration.",
};

function validateNumericScore(
	config: Readonly<Record<string, unknown>>,
	numericValue: number | string | null | undefined,
): Record<string, string> {
	if (numericValue === null || numericValue === undefined)
		return { numeric_value: "This scorer requires `numeric_value`." };
	const isFloat = typeof numericValue === "number";
	const decimal = isFloat ? null : parseDecimal(numericValue);
	if (!isFloat && decimal === null)
		throw new RangeError(`not a decimal PostHog's \`Decimal\` would read: ${numericValue}`);
	if (isFloat ? !Number.isFinite(numericValue) : !finiteAsFloat(decimal as Decimal))
		return { numeric_value: "Provide a finite numeric value." };
	const minimum = decimalFromConfig(config.min);
	const maximum = decimalFromConfig(config.max);
	const step = decimalFromConfig(config.step);
	const bounds = [minimum, maximum, step];
	if (bounds.some((bound) => bound !== null && bound.special !== null))
		return INVALID_NUMERIC_CONFIG;
	const finite = (bound: Decimal | null) => bound as (Decimal & { special: null }) | null;
	const [low, high, increment] = [finite(minimum), finite(maximum), finite(step)];
	const stepValue = increment === null ? null : rationalOf(increment);
	if (stepValue !== null && stepValue.n <= 0n) return INVALID_NUMERIC_CONFIG;
	const value = rationalOf(
		isFloat ? floatDecimal(numericValue) : (decimal as Decimal & { special: null }),
	);
	if (
		low !== null &&
		compare(value, rationalOf(low)) < 0 &&
		!(isFloat && isFloatAtBoundary(numericValue, low, stepValue))
	)
		return { numeric_value: `Ensure this value is greater than or equal to ${decimalText(low)}.` };
	if (
		high !== null &&
		compare(value, rationalOf(high)) > 0 &&
		!(isFloat && isFloatAtBoundary(numericValue, high, stepValue))
	)
		return { numeric_value: `Ensure this value is less than or equal to ${decimalText(high)}.` };
	if (increment !== null && stepValue !== null) {
		const base = low ?? ZERO;
		const onStep = isFloat
			? isFloatOnStep(value, base, stepValue)
			: modulo(minus(value, rationalOf(base)), stepValue).n === 0n;
		if (!onStep)
			return { numeric_value: `Ensure this value increments by ${decimalText(increment)}.` };
	}
	return {};
}

/**
 * PostHog's `validate_score_value`: a value checked against a version's
 * config, by the scorer's kind; the refusal by the value's field, or `{}`.
 * A kind other than categorical and numeric is boolean's.
 */
export function validateScoreValue(
	kind: string,
	config: Readonly<Record<string, unknown>>,
	score: ScoreValue = {},
): Record<string, string> {
	if (kind === "categorical") return validateCategoricalScore(config, score.categorical_values);
	if (kind === "numeric") return validateNumericScore(config, score.numeric_value);
	if (score.boolean_value === null || score.boolean_value === undefined)
		return { boolean_value: "This scorer requires `boolean_value`." };
	return {};
}
