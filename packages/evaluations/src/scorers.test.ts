/**
 * Scorers' configs and values, held to PostHog's tests of them at
 * `019dfc5109`: `products/ai_observability/backend/test/
 * test_score_definition_configs.py` (`TestScoreDefinitionConfigValidation`,
 * 37 cases) and `test_score_validation.py` (`TestScoreValueValidation`, 46
 * cases), all 83. Each test is named after PostHog's, a parameterized one's
 * rows after their names. PostHog's
 * `build_score_definition_config_serializer(kind, data=…)` and `is_valid()`
 * are `validateScorerConfig(kind, …)` here: its `{value}` is the
 * serializer's `validated_data`, its `{errors}` the serializer's `errors`.
 * A `Decimal` is its text, a float a number.
 *
 * Asserted as PostHog asserts, and where plovent differs by design:
 * - DRF's float field makes a float of an int, so `{"min": 0}` is kept as
 *   `0.0`; JavaScript has one number for both, so `toEqual` of the payload
 *   stands for PostHog's `assertEqual` of it.
 * - A message DRF leaves bare (`{"non_field_errors": "Only category keys
 *   …"}`) is in a list here, as its others are.
 *
 * Then plovent's own, each checked against PostHog's modules run under
 * Django 5.2.17 and DRF 3.17.2 (PostHog's `uv.lock`) while porting: the
 * whole report of each refused passing rule, where PostHog asserts only its
 * field; what a config keeps (key order, normalized keys, sorted
 * categories, dropped option keys); the config field's refusal of keys its
 * kind does not take; the first error, as PostHog's handler picks it; the
 * fields that take only their own JSON type here, where DRF would coerce;
 * and the bounds and steps of `Decimal`s, as Python writes them.
 */

import { describe, expect, it } from "vitest";
import {
	firstScorerError,
	normalizeScoreDefinitionKey,
	readScoreDefinitionConfig,
	type ScorerChecked,
	type ScorerConfig,
	validateScorerConfig,
	validateScoreValue,
} from "./scorers.ts";

/** Python's `math.nextafter(x, toward)`: the next double from `x` toward `toward`. */
function nextafter(x: number, toward: number): number {
	if (x === toward) return x;
	if (x === 0) return toward > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	// Away from zero is one more in the bit pattern, toward zero one less.
	view.setBigUint64(0, x < toward === x > 0 ? bits + 1n : bits - 1n);
	return view.getFloat64(0);
}

/** A refused check's report: the serializer's `errors`. */
function errorsOf<T>(checked: ScorerChecked<T>) {
	if (!("errors" in checked)) throw new Error(`accepted: ${JSON.stringify(checked.value)}`);
	return checked.errors;
}

describe("TestScoreDefinitionConfigValidation", () => {
	it.each([
		["unknown_category", { categories: ["missing"] }],
		["duplicate_category", { categories: ["good", "good"] }],
		["empty_single", { categories: [] }],
		["missing_categories", {}],
		["unknown_key", { categories: ["good"], operator: "any" }],
	] as const)("test_rejects_invalid_categorical_passing_rules %s", (_name, rule) => {
		const checked = validateScorerConfig("categorical", {
			options: [{ key: "good", label: "Good" }],
			passing_rule: rule,
		});
		expect(errorsOf(checked)).toHaveProperty("passing_rule");
	});

	it.each([
		[
			"categorical_requires_options",
			"categorical",
			{ options: [] },
			{ options: ["Provide at least one categorical option."] },
		],
		[
			"categorical_requires_unique_keys",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "good", label: "Bad" },
				],
			},
			{ options: ["Categorical option keys must be unique."] },
		],
		[
			"categorical_single_rejects_min_selections",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "bad", label: "Bad" },
				],
				min_selections: 1,
			},
			{
				min_selections: ["`min_selections` is only supported when `selection_mode` is `multiple`."],
			},
		],
		[
			"categorical_multiple_requires_min_to_fit_options",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "bad", label: "Bad" },
				],
				selection_mode: "multiple",
				min_selections: 3,
			},
			{
				min_selections: ["Ensure `min_selections` is less than or equal to the number of options."],
			},
		],
		[
			"categorical_multiple_requires_max_to_fit_options",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "bad", label: "Bad" },
				],
				selection_mode: "multiple",
				max_selections: 3,
			},
			{
				max_selections: ["Ensure `max_selections` is less than or equal to the number of options."],
			},
		],
		[
			"categorical_multiple_requires_max_above_min",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "mixed", label: "Mixed" },
					{ key: "bad", label: "Bad" },
				],
				selection_mode: "multiple",
				min_selections: 3,
				max_selections: 2,
			},
			{
				max_selections: ["Ensure `max_selections` is greater than or equal to `min_selections`."],
			},
		],
		[
			"numeric_requires_positive_step",
			"numeric",
			{ step: 0 },
			{ step: ["Ensure `step` is greater than 0."] },
		],
		[
			"numeric_requires_max_above_min",
			"numeric",
			{ min: 5, max: 2 },
			{ max: ["Ensure `max` is greater than or equal to `min`."] },
		],
	] as const)(
		"test_invalid_configs_raise_validation_error %s",
		(_name, kind, payload, expectedDetail) => {
			expect(errorsOf(validateScorerConfig(kind, payload))).toEqual(expectedDetail);
		},
	);

	it.each([
		[
			"categorical",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "bad", label: "Bad" },
				],
			},
		],
		[
			"categorical_multiple",
			"categorical",
			{
				options: [
					{ key: "good", label: "Good" },
					{ key: "mixed", label: "Mixed" },
					{ key: "bad", label: "Bad" },
				],
				selection_mode: "multiple",
				min_selections: 1,
				max_selections: 2,
			},
		],
		[
			"categorical_passing",
			"categorical",
			{ options: [{ key: "good", label: "Good" }], passing_rule: { categories: ["good"] } },
		],
		[
			"categorical_neutral",
			"categorical",
			{ options: [{ key: "good", label: "Good" }], passing_rule: null },
		],
		[
			"categorical_no_passing_categories",
			"categorical",
			{
				options: [{ key: "good", label: "Good" }],
				selection_mode: "multiple",
				passing_rule: { categories: [] },
			},
		],
		["numeric", "numeric", { min: 0, max: 5, step: 1 }],
		[
			"numeric_passing",
			"numeric",
			{ min: 0, max: 5, step: 1, passing_rule: { operator: "gte", threshold: 2.5 } },
		],
		["numeric_neutral", "numeric", { passing_rule: null }],
		["boolean", "boolean", { true_label: "Yes", false_label: "No" }],
		["boolean_true_passes", "boolean", { true_is_failure: false }],
		["boolean_true_fails", "boolean", { true_is_failure: true }],
		["boolean_default_polarity", "boolean", { true_is_failure: null }],
		["boolean_legacy", "boolean", {}],
	] as const)("test_valid_configs_pass_validation %s", (_name, kind, payload) => {
		expect(validateScorerConfig(kind, payload)).toEqual({ value: payload });
	});

	it.each([
		["below_minimum", { operator: "gte", threshold: -1 }],
		["above_maximum", { operator: "lte", threshold: 6 }],
		["unknown_operator", { operator: "gt", threshold: 3 }],
		["missing_threshold", { operator: "gte" }],
		["missing_operator", { threshold: 3 }],
		["unknown_key", { operator: "gte", threshold: 3, unexpected: true }],
		["boolean_threshold", { operator: "gte", threshold: true }],
		["string_threshold", { operator: "gte", threshold: "3" }],
		["nan_threshold", { operator: "gte", threshold: Number.NaN }],
		["infinite_threshold", { operator: "gte", threshold: Number.POSITIVE_INFINITY }],
		// `10**400` in JSON, which JavaScript reads as Infinity.
		["overflowing_threshold", { operator: "gte", threshold: JSON.parse(`1${"0".repeat(400)}`) }],
	] as const)("test_rejects_invalid_numeric_passing_rule %s", (_name, rule) => {
		const checked = validateScorerConfig("numeric", { min: 0, max: 5, passing_rule: rule });
		expect(errorsOf(checked)).toHaveProperty("passing_rule");
	});
});

describe("TestScoreValueValidation", () => {
	it.each([
		["decimal_on_step", "0.3", { step: 0.1 }, null],
		["decimal_off_step", "0.3000001", { step: 0.1 }, "Ensure this value increments by 0.1."],
		["decimal_tiny_step", "1000.000000", { step: 1e-30 }, null],
		[
			"decimal_tiny_off_step",
			"1000.000000",
			{ step: 3e-30 },
			"Ensure this value increments by 3E-30.",
		],
		["float_rounding", 0.1 + 0.2, { step: 0.1 }, null],
		["float_subtraction_rounding", 1.1 - 1.0, { step: 0.1 }, null],
		[
			"float_accumulated_rounding",
			Array.from({ length: 100 }, () => 0.1).reduce((sum, x) => sum + x),
			{ step: 0.1 },
			null,
		],
		["float_at_step_tolerance", 0.3000001, { step: 0.1 }, null],
		[
			"float_beyond_step_tolerance",
			nextafter(0.3000001, Number.POSITIVE_INFINITY),
			{ step: 0.1 },
			"Ensure this value increments by 0.1.",
		],
		["float_off_step", 0.300001, { step: 0.1 }, "Ensure this value increments by 0.1."],
		["float_negative_rounding", -0.1 - 0.2, { step: 0.1 }, null],
		["float_step_from_minimum", 0.15 + 0.3, { min: 0.15, step: 0.1 }, null],
		[
			"float_step_uses_minimum",
			0.4,
			{ min: 0.15, step: 0.1 },
			"Ensure this value increments by 0.1.",
		],
		["float_no_six_decimal_limit", 0.123456789, {}, null],
		["float_large_on_step", 2 ** 52, { step: 2 }, null],
		["float_large_off_step", 2 ** 52 + 1, { step: 2 }, "Ensure this value increments by 2."],
		[
			"float_large_negative_off_step",
			-(2 ** 52 + 1),
			{ step: 2 },
			"Ensure this value increments by 2.",
		],
		[
			"float_step_below_precision",
			0.1 + 0.2,
			{ step: 1e-16 },
			"Ensure this value increments by 1E-16.",
		],
		["float_extreme_step_ratio", 1e308, { step: 1e-308 }, null],
		["float_tiny_step", 3e-308, { step: 1e-308 }, null],
		["float_tiny_off_step", 3.1e-308, { step: 1e-308 }, "Ensure this value increments by 1E-308."],
		["float_subnormal", 5e-324, { step: 5e-324 }, null],
		["float_exact_maximum", 0.3, { max: 0.3 }, null],
		["float_rounded_maximum", 7 * 0.1, { max: 0.7, step: 0.1 }, null],
		["float_rounded_minimum", 0.7 - 0.4, { min: 0.3 }, null],
		["float_rounded_negative_minimum", -7 * 0.1, { min: -0.7, step: 0.1 }, null],
		["float_adjacent_to_maximum", nextafter(0.3, Number.POSITIVE_INFINITY), { max: 0.3 }, null],
		["float_adjacent_to_minimum", nextafter(0.3, Number.NEGATIVE_INFINITY), { min: 0.3 }, null],
		["float_cancellation_at_zero", 0.3 - 0.1 - 0.2, { min: 0, step: 0.1 }, null],
		[
			"float_above_maximum",
			0.3000001,
			{ max: 0.3 },
			"Ensure this value is less than or equal to 0.3.",
		],
		[
			"float_below_minimum",
			0.2999999,
			{ min: 0.3 },
			"Ensure this value is greater than or equal to 0.3.",
		],
		[
			"decimal_above_maximum",
			"0.7000000000000001",
			{ max: 0.7 },
			"Ensure this value is less than or equal to 0.7.",
		],
		[
			"decimal_below_minimum",
			"-0.0000000000000001",
			{ min: 0 },
			"Ensure this value is greater than or equal to 0.",
		],
		[
			"float_large_above_maximum",
			2 ** 52 + 1,
			{ max: 2 ** 52 },
			"Ensure this value is less than or equal to 4503599627370496.",
		],
		[
			"float_subnormal_above_maximum",
			1e-323,
			{ max: 5e-324 },
			"Ensure this value is less than or equal to 5E-324.",
		],
		[
			"float_boundary_step_below_precision",
			7 * 0.1,
			{ max: 0.7, step: 1e-16 },
			"Ensure this value is less than or equal to 0.7.",
		],
		["zero", 0.0, { min: 0, max: 1, step: 0.1 }, null],
		["non_finite_value", Number.POSITIVE_INFINITY, {}, "Provide a finite numeric value."],
		[
			"non_finite_config",
			0.5,
			{ step: Number.NaN },
			"This scorer has an invalid numeric configuration.",
		],
	] as const)("test_numeric_validation %s", (_name, value, config, expectedError) => {
		expect(validateScoreValue("numeric", config, { numeric_value: value })).toEqual(
			expectedError ? { numeric_value: expectedError } : {},
		);
	});

	it.each([
		["too_few", ["good"], { categorical_values: "Select at least 2 categorical options." }],
		["minimum_satisfied", ["good", "accurate"], {}],
		[
			"unknown_key",
			["good", "unknown"],
			{ categorical_values: "Select valid categorical option keys." },
		],
	] as const)("test_categorical_minimum %s", (_name, values, expectedErrors) => {
		expect(
			validateScoreValue(
				"categorical",
				{
					options: [{ key: "good" }, { key: "accurate" }],
					selection_mode: "multiple",
					min_selections: 2,
				},
				{ categorical_values: values },
			),
		).toEqual(expectedErrors);
	});

	it.each([
		["categorical", "categorical_values"],
		["numeric", "numeric_value"],
		["boolean", "boolean_value"],
	] as const)("test_missing_value_reports_kind_specific_field %s", (kind, field) => {
		expect(validateScoreValue(kind, {})).toEqual({ [field]: `This scorer requires \`${field}\`.` });
	});

	it("test_false_is_a_score", () => {
		expect(validateScoreValue("boolean", {}, { boolean_value: false })).toEqual({});
	});
});

// ---- plovent's own ------------------------------------------------------------------

describe("passing rules refused, whole", () => {
	it.each([
		[
			"unknown_category",
			{ categories: ["missing"] },
			{ passing_rule: ["Choose passing categories from the configured options."] },
		],
		[
			"duplicate_category",
			{ categories: ["good", "good"] },
			{ passing_rule: { categories: ["Select each passing category only once."] } },
		],
		[
			"empty_single",
			{ categories: [] },
			{ passing_rule: ["Choose at least one passing category."] },
		],
		["missing_categories", {}, { passing_rule: { categories: ["This field is required."] } }],
		[
			"unknown_key",
			{ categories: ["good"], operator: "any" },
			{
				passing_rule: { non_field_errors: ["Only category keys may be configured in this rule."] },
			},
		],
	] as const)("categorical %s", (_name, rule, expected) => {
		const checked = validateScorerConfig("categorical", {
			options: [{ key: "good", label: "Good" }],
			passing_rule: rule,
		});
		expect(errorsOf(checked)).toEqual(expected);
	});

	it.each([
		[
			"below_minimum",
			{ operator: "gte", threshold: -1 },
			{ passing_rule: ["The passing threshold must be at least `min`."] },
		],
		[
			"above_maximum",
			{ operator: "lte", threshold: 6 },
			{ passing_rule: ["The passing threshold must be at most `max`."] },
		],
		[
			"unknown_operator",
			{ operator: "gt", threshold: 3 },
			{ passing_rule: { operator: ['"gt" is not a valid choice.'] } },
		],
		[
			"missing_threshold",
			{ operator: "gte" },
			{ passing_rule: { threshold: ["This field is required."] } },
		],
		[
			"missing_operator",
			{ threshold: 3 },
			{ passing_rule: { operator: ["This field is required."] } },
		],
		[
			"unknown_key",
			{ operator: "gte", threshold: 3, unexpected: true },
			{ passing_rule: { non_field_errors: ["Unsupported passing rule keys: ['unexpected']."] } },
		],
		[
			"boolean_threshold",
			{ operator: "gte", threshold: true },
			{ passing_rule: { threshold: ["Provide a finite number."] } },
		],
		[
			"null_threshold",
			{ operator: "gte", threshold: null },
			{ passing_rule: { threshold: ["Provide a finite number."] } },
		],
		[
			"infinite_threshold",
			{ operator: "gte", threshold: Number.POSITIVE_INFINITY },
			{ passing_rule: { threshold: ["Provide a finite number."] } },
		],
		[
			"a_list",
			[{ operator: "gte", threshold: 3 }],
			{
				passing_rule: {
					non_field_errors: ["Invalid data. Expected a dictionary, but got list."],
				},
			},
		],
	] as const)("numeric %s", (_name, rule, expected) => {
		const checked = validateScorerConfig("numeric", { min: 0, max: 5, passing_rule: rule });
		expect(errorsOf(checked)).toEqual(expected);
	});
});

describe("what a config keeps", () => {
	it("keeps declared fields in their order, normalizes option keys, drops what an option does not declare, and sorts passing categories", () => {
		const checked = validateScorerConfig("categorical", {
			passing_rule: { categories: [" helpful ", "accurate"] },
			max_selections: 2,
			selection_mode: "multiple",
			options: [
				{ label: " Helpful ", key: " Helpful ", color: "green" },
				{ key: "ACCURATE", label: "Accurate" },
			],
		});
		expect(checked).toEqual({
			value: {
				options: [
					{ key: "helpful", label: "Helpful" },
					{ key: "accurate", label: "Accurate" },
				],
				selection_mode: "multiple",
				max_selections: 2,
				passing_rule: { categories: ["accurate", "helpful"] },
			},
		});
		if (!("value" in checked)) throw new Error("refused");
		expect(Object.keys(checked.value)).toEqual([
			"options",
			"selection_mode",
			"max_selections",
			"passing_rule",
		]);
		const [option] = (checked.value as { options: object[] }).options;
		expect(Object.keys(option ?? {})).toEqual(["key", "label"]);
	});

	it("matches a passing category against the normalized keys, not as sent", () => {
		expect(
			errorsOf(
				validateScorerConfig("categorical", {
					options: [{ key: "Good", label: "Good" }],
					passing_rule: { categories: ["Good"] },
				}),
			),
		).toEqual({ passing_rule: ["Choose passing categories from the configured options."] });
	});

	it.each([
		["keys of letters and numbers", " Needs_Work-2 ", { value: "needs_work-2" }],
		[
			"a space inside",
			"needs work",
			{ errors: ["`key` must use lowercase letters, numbers, underscores, or hyphens."] },
		],
		[
			"a separator at the end",
			"good_",
			{ errors: ["`key` must use lowercase letters, numbers, underscores, or hyphens."] },
		],
		[
			"two separators together",
			"a__b",
			{ errors: ["`key` must use lowercase letters, numbers, underscores, or hyphens."] },
		],
		["the Kelvin sign, which is a k in lower case", "K", { value: "k" }],
		["nothing", "  ", { errors: ["`key` is required."] }],
	] as const)("normalizes a key: %s", (_name, key, expected) => {
		expect(normalizeScoreDefinitionKey(key)).toEqual(expected);
	});

	it("names the field a review's keys are under", () => {
		expect(normalizeScoreDefinitionKey("not ok", "categorical_values")).toEqual({
			errors: [
				"`categorical_values` must use lowercase letters, numbers, underscores, or hyphens.",
			],
		});
	});
});

describe("refusals, whole", () => {
	it.each([
		[
			"options not a list",
			"categorical",
			{ options: { key: "good" } },
			{ options: { non_field_errors: ['Expected a list of items but got type "dict".'] } },
		],
		[
			"an option not a dict, another valid",
			"categorical",
			{ options: [{ key: "good", label: "Good" }, "bad"] },
			{
				options: [{}, { non_field_errors: ["Invalid data. Expected a dictionary, but got str."] }],
			},
		],
		[
			"an option null",
			"categorical",
			{ options: [null] },
			{ options: [["This field may not be null."]] },
		],
		[
			"every field's refusal at once",
			"categorical",
			{
				options: [{ key: "bad key", label: "x".repeat(257) }],
				selection_mode: "several",
				min_selections: 0,
			},
			{
				options: [
					{
						key: ["`key` must use lowercase letters, numbers, underscores, or hyphens."],
						label: ["Ensure this field has no more than 256 characters."],
					},
				],
				selection_mode: ['"several" is not a valid choice.'],
				min_selections: ["Ensure this value is greater than or equal to 1."],
			},
		],
		[
			"a key over 128 characters",
			"categorical",
			{ options: [{ key: "k".repeat(129), label: "K" }] },
			{ options: [{ key: ["Ensure this field has no more than 128 characters."] }] },
		],
		[
			"passing categories not a list",
			"categorical",
			{ options: [{ key: "good", label: "Good" }], passing_rule: { categories: "good" } },
			{ passing_rule: { categories: ['Expected a list of items but got type "str".'] } },
		],
		[
			"a blank passing category, by its index",
			"categorical",
			{ options: [{ key: "good", label: "Good" }], passing_rule: { categories: ["good", " "] } },
			{ passing_rule: { categories: { "1": ["This field may not be blank."] } } },
		],
		[
			"a selection mode null",
			"categorical",
			{ options: [{ key: "good", label: "Good" }], selection_mode: null },
			{ selection_mode: ["This field may not be null."] },
		],
		[
			"options missing",
			"categorical",
			{ selection_mode: "multiple" },
			{ options: ["This field is required."] },
		],
		[
			"a blank label",
			"boolean",
			{ true_label: "  " },
			{ true_label: ["This field may not be blank."] },
		],
		[
			"a null label",
			"boolean",
			{ false_label: null },
			{ false_label: ["This field may not be null."] },
		],
		[
			"a label with a null character",
			"boolean",
			{ true_label: "Y\u0000es" },
			{ true_label: ["Null characters are not allowed."] },
		],
		[
			"a label with a lone surrogate",
			"boolean",
			{ true_label: "Yes\ud800" },
			{ true_label: ["Surrogate characters are not allowed: U+D800."] },
		],
		[
			"a config not a dict",
			"numeric",
			[1, 2],
			{ non_field_errors: ["Invalid data. Expected a dictionary, but got list."] },
		],
		["no config at all", "boolean", null, { non_field_errors: ["No data provided"] }],
		["a kind PostHog has not", "text", {}, { kind: ["Unsupported score definition kind."] }],
	] as const)("%s", (_name, kind, payload, expected) => {
		expect(errorsOf(validateScorerConfig(kind, payload))).toEqual(expected);
	});

	it("counts a label's length in code points, as Python does", () => {
		const clef = String.fromCodePoint(0x1d11e);
		const options = (label: string) => ({ options: [{ key: "a", label }] });
		expect(validateScorerConfig("categorical", options(clef.repeat(256)))).toHaveProperty("value");
		expect(errorsOf(validateScorerConfig("categorical", options(clef.repeat(257))))).toEqual({
			options: [{ label: ["Ensure this field has no more than 256 characters."] }],
		});
	});
});

describe("only a field's own JSON type", () => {
	// DRF's fields would coerce each of these (a number to a label, "3" or true to a
	// float, "yes" to a boolean, "2" to an int); this API's ports take a field's own type.
	it.each([
		["a number as a label", "boolean", { true_label: 1 }, { true_label: ["Not a valid string."] }],
		["a string as a bound", "numeric", { min: "3" }, { min: ["A valid number is required."] }],
		["a boolean as a bound", "numeric", { max: true }, { max: ["A valid number is required."] }],
		[
			"a bound past a float's range",
			"numeric",
			{ step: JSON.parse("1e400") },
			{ step: ["A valid number is required."] },
		],
		[
			"a string as true_is_failure",
			"boolean",
			{ true_is_failure: "yes" },
			{ true_is_failure: ["Must be a valid boolean."] },
		],
		[
			"a string as a selection count",
			"categorical",
			{ options: [{ key: "a", label: "A" }], selection_mode: "multiple", min_selections: "1" },
			{ min_selections: ["A valid integer is required."] },
		],
		[
			"a fraction as a selection count",
			"categorical",
			{ options: [{ key: "a", label: "A" }], selection_mode: "multiple", max_selections: 1.5 },
			{ max_selections: ["A valid integer is required."] },
		],
		[
			"a boolean as a selection mode, as Python writes it",
			"categorical",
			{ options: [{ key: "a", label: "A" }], selection_mode: true },
			{ selection_mode: ['"True" is not a valid choice.'] },
		],
	] as const)("%s", (_name, kind, payload, expected) => {
		expect(errorsOf(validateScorerConfig(kind, payload))).toEqual(expected);
	});
});

describe("ScoreDefinitionConfigField", () => {
	it.each([
		[
			"numeric",
			{ options: [{ key: "a", label: "A" }] },
			"Unsupported keys for `kind` `numeric`: ['options']. Allowed keys: ['max', 'min', 'passing_rule', 'step'].",
		],
		[
			"boolean",
			{ min: 0, max: 1 },
			"Unsupported keys for `kind` `boolean`: ['max', 'min']. Allowed keys: ['false_label', 'true_is_failure', 'true_label'].",
		],
		[
			"categorical",
			{ true_label: "Yes", false_label: "No" },
			"Unsupported keys for `kind` `categorical`: ['false_label', 'true_label']. Allowed keys: ['max_selections', 'min_selections', 'options', 'passing_rule', 'selection_mode'].",
		],
	] as const)("refuses a %s scorer's config the keys of another kind", (kind, config, message) => {
		expect(readScoreDefinitionConfig(kind, config)).toEqual({ errors: [message] });
	});

	it("checks the keys before the fields", () => {
		expect(readScoreDefinitionConfig("numeric", { step: -1, extra: 1 })).toEqual({
			errors: [
				"Unsupported keys for `kind` `numeric`: ['extra']. Allowed keys: ['max', 'min', 'passing_rule', 'step'].",
			],
		});
	});

	it("reads a config of the kind's own keys as the kind's serializer does", () => {
		const config: ScorerConfig = { min: 0, max: 10, step: 0.5 };
		expect(readScoreDefinitionConfig("numeric", config)).toEqual({ value: config });
	});
});

describe("firstScorerError", () => {
	it.each([
		[
			"a field's first message",
			{ step: ["Ensure `step` is greater than 0.", "another"] },
			{ path: ["step"], message: "Ensure `step` is greater than 0." },
		],
		[
			"the first item that failed, by its index",
			{ options: [{}, { key: ["`key` is required."] }] },
			{ path: ["options", 1, "key"], message: "`key` is required." },
		],
		[
			"a list field's index",
			{ passing_rule: { categories: { "2": ["This field may not be blank."] } } },
			{ path: ["passing_rule", "categories", 2], message: "This field may not be blank." },
		],
		[
			"the object itself, for non_field_errors",
			{
				passing_rule: { non_field_errors: ["Only category keys may be configured in this rule."] },
			},
			{ path: ["passing_rule"], message: "Only category keys may be configured in this rule." },
		],
		[
			"a message of its own",
			["Unsupported keys for `kind` `boolean`: ['min']."],
			{ path: [], message: "Unsupported keys for `kind` `boolean`: ['min']." },
		],
	] as const)("%s", (_name, detail, expected) => {
		expect(firstScorerError(detail as never)).toEqual(expected);
	});

	it("is null for a report of nothing", () => {
		expect(firstScorerError([{}, {}])).toBeNull();
	});
});

describe("values, as PostHog writes their bounds and steps", () => {
	it.each([
		// A bound is `Decimal(str(value))`, written as `str()` of it.
		["a step of 1e-5, plain", 0.00002, { step: 1e-5 }, null],
		["a step of 1e-5 missed", 0.000015, { step: 1e-5 }, "Ensure this value increments by 0.00001."],
		["a step of 1e-7, scientific", 1.5e-7, { step: 1e-7 }, "Ensure this value increments by 1E-7."],
		["a maximum of 1e16", 2e16, { max: 1e16 }, "Ensure this value is less than or equal to 1E+16."],
		[
			"a minimum of a fraction",
			-1.25,
			{ min: -1.2 },
			"Ensure this value is greater than or equal to -1.2.",
		],
		// A `Decimal` is exact: no tolerance at a bound or a step.
		["a decimal on a step from the minimum", "1.25", { min: 0.25, step: 0.5 }, null],
		[
			"a decimal a hair off a step",
			"1.2500001",
			{ min: 0.25, step: 0.5 },
			"Ensure this value increments by 0.5.",
		],
		["a decimal past a float's range", "1e400", {}, "Provide a finite numeric value."],
		["a decimal NaN", "NaN", {}, "Provide a finite numeric value."],
		["a decimal with underscores, which Python drops", "1_000", { max: 1000 }, null],
		[
			"a bound kept as text",
			0.5,
			{ max: "0.25" },
			"Ensure this value is less than or equal to 0.25.",
		],
		["a bound that is not a number, ignored", 0.5, { max: "high" }, null],
		["a step of zero", 0.5, { step: 0 }, "This scorer has an invalid numeric configuration."],
	] as const)("%s", (_name, value, config, expectedError) => {
		expect(validateScoreValue("numeric", config, { numeric_value: value })).toEqual(
			expectedError ? { numeric_value: expectedError } : {},
		);
	});

	it("refuses text that is no Decimal, as Python's Decimal() would raise", () => {
		expect(() => validateScoreValue("numeric", {}, { numeric_value: "three" })).toThrow(RangeError);
		expect(() => validateScoreValue("numeric", {}, { numeric_value: "1e-20000" })).toThrow(
			RangeError,
		);
	});

	it.each([
		[
			"single, exactly one",
			{ options: [{ key: "a" }, { key: "b" }] },
			["a", "b"],
			"This scorer allows exactly one categorical option.",
		],
		[
			"an empty mode is single",
			{ options: [{ key: "a" }], selection_mode: "" },
			[],
			"This scorer allows exactly one categorical option.",
		],
		[
			"a maximum kept as text",
			{ options: [{ key: "a" }, { key: "b" }], selection_mode: "multiple", max_selections: " 1 " },
			["a", "b"],
			"Select no more than 1 categorical options.",
		],
		[
			"a maximum of true, which Python counts as 1",
			{ options: [{ key: "a" }, { key: "b" }], selection_mode: "multiple", max_selections: true },
			["a", "b"],
			"Select no more than 1 categorical options.",
		],
		[
			"options not a list: no key is valid",
			{ options: "a" },
			["a"],
			"Select valid categorical option keys.",
		],
		["multiple, no bounds", { options: [{ key: "a" }], selection_mode: "multiple" }, [], null],
	] as const)("categorical: %s", (_name, config, values, expectedError) => {
		expect(validateScoreValue("categorical", config, { categorical_values: values })).toEqual(
			expectedError ? { categorical_values: expectedError } : {},
		);
	});

	it("takes any kind but categorical and numeric as boolean", () => {
		expect(validateScoreValue("text", {})).toEqual({
			boolean_value: "This scorer requires `boolean_value`.",
		});
		expect(validateScoreValue("text", {}, { boolean_value: true })).toEqual({});
	});
});
