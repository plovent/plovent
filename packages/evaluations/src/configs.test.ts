/**
 * An evaluation's configs, held to PostHog's tests of them
 * (`products/ai_observability/backend/models/test/test_evaluation_configs.py`
 * at `019dfc5109`): all 82 of its cases. Each test is named after PostHog's,
 * a parameterized one's rows after what they hold. PostHog's
 * `NumericOutputConfig.model_validate(raw)` is `numericOutputConfig(raw)`
 * here, `CategoricalOutputConfig.model_validate(raw)` is
 * `categoricalOutputConfig(raw)`, and `pytest.raises(ValueError)` is a throw
 * of `EvaluationConfigError`, this module's `ValueError`.
 *
 * Asserted as PostHog asserts, and where plovent says more:
 * - A refused config's reason is asserted too, in plovent's words: PostHog's
 *   own messages as it writes them, and pydantic's after the path to the
 *   field, where PostHog's text is pydantic's whole report.
 * - pydantic makes a strict float of a JSON int, so `{"min": 0}` dumps as
 *   `0.0`. JavaScript has one number for both, so `toEqual(0)` stands for
 *   `0.0`, and the float shows where Python writes one: "Score must be at
 *   least 0.0".
 * - A rejected categorical result names its class: PostHog's Hog runner tells
 *   `InvalidEvaluationCategories` (the user's code at fault) from a plain
 *   `ValueError`, so the rows say which they raise.
 *
 * Then plovent's own, checked against PostHog's module run under pydantic
 * 2.13 while porting: the coercions pydantic's lax fields make, what is
 * stripped and how lengths count, the key order a dump keeps, the readers the
 * judge and the Hog runner use, and the small lookups PostHog's API and
 * reports call, which no PostHog test of this module pins.
 */

import { describe, expect, it } from "vitest";
import {
	booleanOutputConfig,
	categoricalOutputConfig,
	DEFAULT_SETTLE_STRATEGY_BY_TARGET,
	EVALUATION_CONFIG_MODELS,
	EvaluationConfigError,
	evaluationConfigModels,
	evaluationConfigsAllowEmpty,
	evaluationSupportsReports,
	evaluationUsesModelConfiguration,
	getEvaluationConfigContentKey,
	InvalidEvaluationCategories,
	MAX_CATEGORICAL_OPTIONS,
	NumericScoreOutOfBounds,
	numericOutputConfig,
	REPORTABLE_OUTPUT_TYPES_BY_TARGET,
	validateEvaluationConfigs,
	validateTargetConfig,
} from "./configs.ts";

/** Python's `math.nextafter(x, toward, steps=…)`: the double `steps` representable steps from `x` toward `toward`. */
function nextafter(x: number, toward: number, steps = 1): number {
	const view = new DataView(new ArrayBuffer(8));
	let value = x;
	for (let step = 0; step < steps && value !== toward; step++) {
		if (value === 0) {
			value = toward > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
			continue;
		}
		view.setFloat64(0, value);
		const bits = view.getBigUint64(0);
		// Away from zero is one more in the bit pattern, toward zero one less.
		view.setBigUint64(0, value < toward === value > 0 ? bits + 1n : bits - 1n);
		value = view.getFloat64(0);
	}
	return value;
}

/** What a call threw, for asserting its class and message together. */
function thrown(call: () => unknown): Error {
	try {
		call();
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error(`threw a non-Error: ${String(error)}`, { cause: error });
	}
	throw new Error("did not throw");
}

/** The whole message a call is refused with, which must be an `EvaluationConfigError`'s. */
function reason(call: () => unknown): string {
	const error = thrown(call);
	expect(error).toBeInstanceOf(EvaluationConfigError);
	return error.message;
}

const RESOLVED = [{ key: "resolved", label: "Resolved" }];

// Characters a reader cannot see, or a formatter would rewrite, named by their code points.
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);
const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
const IDEOGRAPHIC_SPACE = String.fromCodePoint(0x3000);
const NEXT_LINE = String.fromCodePoint(0x85);
const FILE_SEPARATOR = String.fromCodePoint(0x1c);
const UNIT_SEPARATOR = String.fromCodePoint(0x1f);
/** MUSICAL SYMBOL G CLEF: one code point, two UTF-16 units. */
const G_CLEF = String.fromCodePoint(0x1d11e);

describe("TestNumericOutputConfig", () => {
	it.each([
		["max 0.7, 7 * 0.1", { max: 0.7 }, 7 * 0.1, 0.7],
		["min -0.7, -7 * 0.1", { min: -0.7 }, -7 * 0.1, -0.7],
		["min 0.7, one step below", { min: 0.7 }, nextafter(0.7, -Infinity), 0.7],
		["max -0.7, one step above", { max: -0.7 }, nextafter(-0.7, Infinity), -0.7],
		["min 0, max 1, inside", { min: 0, max: 1 }, 0.123456789, 0.123456789],
		["max 0.7, two steps above", { max: 0.7 }, nextafter(0.7, Infinity, 2), null],
		["min -0.7, two steps below", { min: -0.7 }, nextafter(-0.7, -Infinity, 2), null],
		["max 0.7, 0.700001", { max: 0.7 }, 0.700001, null],
		["max 1e12, 1e12 + 1", { max: 1e12 }, 1e12 + 1, null],
	] as const)("test_score_boundary_roundoff %s", (_name, bounds, score, expected) => {
		const config = numericOutputConfig(bounds);
		if (expected === null) {
			expect(() => config.validateScore(score)).toThrow(NumericScoreOutOfBounds);
		} else {
			expect(config.validateScore(score)).toBe(expected);
		}
	});

	it.each([
		["llm_judge", { prompt: "Score completeness" }],
		["hog", { source: "return 0;" }],
	] as const)("test_numeric_configuration %s", (runtime, config) => {
		const [, output] = validateEvaluationConfigs(runtime, "numeric", config, {
			min: 0,
			max: 10,
			passing_rule: { operator: "gte", threshold: 7 },
		});
		expect(output).toEqual({
			min: 0,
			max: 10,
			allows_na: false,
			passing_rule: { operator: "gte", threshold: 7 },
		});
	});

	it.each([
		[{ min: 2, max: 1 }, "Minimum score cannot exceed maximum score"],
		[{ min: true }, "output_config.min: Input should be a valid number"],
		[{ max: "10" }, "output_config.max: Input should be a valid number"],
		[{ max: Infinity }, "output_config.max: Input should be a finite number"],
		[{ step: 0 }, "output_config.step: Input should be greater than 0"],
		[{ step: -1 }, "output_config.step: Input should be greater than 0"],
		[{ typo: 1 }, "output_config.typo: Extra inputs are not permitted"],
		[
			{ passing_rule: { operator: "gt", threshold: 0 } },
			"output_config.passing_rule.operator: Input should be 'gte' or 'lte'",
		],
		[{ passing_rule: { operator: "gte" } }, "output_config.passing_rule.threshold: Field required"],
		[
			{ passing_rule: { operator: "gte", threshold: true } },
			"output_config.passing_rule.threshold: Input should be a valid number",
		],
		[
			{ passing_rule: { operator: "gte", threshold: Number.NaN } },
			"output_config.passing_rule.threshold: Input should be a finite number",
		],
		[{ min: 0, passing_rule: { operator: "gte", threshold: -1 } }, "Score must be at least 0.0"],
	] as const)("test_invalid_numeric_configuration %o", (output, reason) => {
		const error = thrown(() =>
			validateEvaluationConfigs("hog", "numeric", { source: "return 0;" }, output),
		);
		expect(error).toBeInstanceOf(EvaluationConfigError);
		expect(error.message).toBe(`Invalid config for hog/numeric: ${reason}`);
	});

	it("test_unbounded_and_nullable_configuration", () => {
		const [, output] = validateEvaluationConfigs(
			"hog",
			"numeric",
			{ source: "return 0;" },
			{ min: null, max: null, step: null, passing_rule: null, allows_na: true },
		);
		expect(output).toEqual({ allows_na: true });
	});
});

describe("TestCategoricalOutputConfig", () => {
	const rows = (["hog", "llm_judge"] as const).flatMap((runtime) =>
		(["single", "multiple"] as const).flatMap((selectionMode) =>
			([2, 100] as const).map((optionCount) => [runtime, selectionMode, optionCount] as const),
		),
	);

	it.each(rows)(
		"test_categorical_configuration %s %s %i",
		(runtime, selectionMode, optionCount) => {
			const evaluationConfig =
				runtime === "hog" ? { source: "return 'resolved';" } : { prompt: "Classify the response" };
			const outputConfig = {
				options: [
					{ key: "resolved", label: "Resolved" },
					{ key: "incorrect", label: "Incorrect" },
					...Array.from({ length: optionCount - 2 }, (_, i) => ({
						key: `category_${i}`,
						label: `Category ${i}`,
					})),
				],
				selection_mode: selectionMode,
				allows_na: true,
				passing_rule: { categories: ["resolved"] },
			};
			const [, validated] = validateEvaluationConfigs(
				runtime,
				"categorical",
				evaluationConfig,
				outputConfig,
			);
			expect(validated).toEqual(outputConfig);
		},
	);

	const LIST_OR_KEY = "Return category keys as a list, or one category key for single selection";
	it.each([
		[
			"single",
			[],
			InvalidEvaluationCategories,
			"Single selection must return exactly one category",
		],
		[
			"single",
			["resolved", "resolved"],
			InvalidEvaluationCategories,
			"Single selection must return exactly one category",
		],
		["single", ["unknown"], InvalidEvaluationCategories, "Return only configured category keys"],
		["single", [1], EvaluationConfigError, LIST_OR_KEY],
		["single", true, EvaluationConfigError, LIST_OR_KEY],
		["single", null, EvaluationConfigError, LIST_OR_KEY],
		["single", { resolved: true }, EvaluationConfigError, LIST_OR_KEY],
		[
			"multiple",
			["resolved", "resolved"],
			InvalidEvaluationCategories,
			"Return each category only once",
		],
	] as const)("test_selection_rejects_invalid_results %s %j", (mode, value, kind, message) => {
		const config = categoricalOutputConfig({ options: RESOLVED, selection_mode: mode });
		const error = thrown(() => config.validateResult(value));
		expect(error).toBeInstanceOf(kind);
		// A plain ValueError is not one of the user's: only the subclass marks the result as theirs.
		expect(error instanceof InvalidEvaluationCategories).toBe(kind === InvalidEvaluationCategories);
		expect(error.message).toBe(message);
	});

	it.each([
		[{ options: [] }, "options: List should have at least 1 item after validation, not 0"],
		[
			{
				options: Array.from({ length: 101 }, (_, i) => ({
					key: `category_${i}`,
					label: `Category ${i}`,
				})),
			},
			"options: List should have at most 100 items after validation, not 101",
		],
		[
			{
				options: [
					{ key: "a", label: "A" },
					{ key: "a", label: "B" },
				],
			},
			"Category keys must be unique",
		],
		[
			{ options: [{ key: "A", label: "A" }] },
			"options.0.key: String should match pattern '^[a-z0-9]+(?:[_-][a-z0-9]+)*$'",
		],
		[
			{ options: [{ key: "a", label: " " }] },
			"options.0.label: String should have at least 1 character",
		],
		[
			{ passing_rule: { categories: ["unknown"] } },
			"Passing rules must use configured category keys",
		],
		[{ passing_rule: { categories: [] } }, "Choose at least one passing category."],
		[
			{ passing_rule: { categories: ["resolved", "resolved"] } },
			"Select each passing category only once",
		],
		[
			{ passing_rule: { categories: ["resolved"], operator: "any" } },
			"passing_rule.operator: Extra inputs are not permitted",
		],
		[{ selection_mode: "other" }, "selection_mode: Input should be 'single' or 'multiple'"],
		[{ unknown: true }, "unknown: Extra inputs are not permitted"],
	] as const)("test_invalid_category_configuration_is_rejected %#", (patch, reason) => {
		const error = thrown(() => categoricalOutputConfig({ options: RESOLVED, ...patch }));
		expect(error).toBeInstanceOf(EvaluationConfigError);
		expect(error.message).toBe(reason);
	});
});

const TAGS =
	"Input tag 'sliding' found using 'strategy' does not match any of the expected tags: 'fixed_window', 'inactivity'";

describe("TestValidateTargetConfig", () => {
	it.each([
		[{}, { strategy: "fixed_window", window_seconds: 1800 }],
		[null, { strategy: "fixed_window", window_seconds: 1800 }],
		[{ window_seconds: 60 }, { strategy: "fixed_window", window_seconds: 60 }],
		[
			{ strategy: "fixed_window", window_seconds: 7200 },
			{ strategy: "fixed_window", window_seconds: 7200 },
		],
		[
			{ strategy: "inactivity" },
			{ strategy: "inactivity", quiet_period_seconds: 300, max_age_seconds: 7200 },
		],
		[
			{ strategy: "inactivity", quiet_period_seconds: 60, max_age_seconds: 600 },
			{ strategy: "inactivity", quiet_period_seconds: 60, max_age_seconds: 600 },
		],
	] as const)("test_trace_configs_normalize %j", (config, expected) => {
		expect(validateTargetConfig("trace", config)).toEqual(expected);
	});

	it.each([
		[{ window_seconds: 5 }, "window_seconds: Input should be greater than or equal to 10"],
		[{ window_seconds: 7201 }, "window_seconds: Input should be less than or equal to 7200"],
		[
			{ strategy: "inactivity", quiet_period_seconds: 5 },
			"quiet_period_seconds: Input should be greater than or equal to 10",
		],
		[
			{ strategy: "inactivity", quiet_period_seconds: 1801 },
			"quiet_period_seconds: Input should be less than or equal to 1800",
		],
		[
			{ strategy: "inactivity", max_age_seconds: 30 },
			"max_age_seconds: Input should be greater than or equal to 60",
		],
		[
			{ strategy: "inactivity", quiet_period_seconds: 600, max_age_seconds: 300 },
			"max_age_seconds must be greater than or equal to quiet_period_seconds",
		],
		[
			{ strategy: "inactivity", window_seconds: 100 },
			"window_seconds: Extra inputs are not permitted",
		],
		[
			{ strategy: "fixed_window", quiet_period_seconds: 100 },
			"quiet_period_seconds: Extra inputs are not permitted",
		],
		[{ strategy: "sliding" }, TAGS],
		[{ unknown_key: 1 }, "unknown_key: Extra inputs are not permitted"],
	] as const)("test_invalid_trace_configs_rejected %j", (config, reason) => {
		const error = thrown(() => validateTargetConfig("trace", config));
		expect(error).toBeInstanceOf(EvaluationConfigError);
		expect(error.message).toBe(`Invalid target_config for trace: ${reason}`);
	});

	it("test_generation_strips_config", () => {
		expect(validateTargetConfig("generation", { strategy: "inactivity" })).toEqual({});
	});
});

describe("TestValidateSessionTargetConfig", () => {
	it.each([
		// No strategy means inactivity for sessions, unlike traces: there are no
		// strategy-less session rows from before strategies existed.
		[{}, { strategy: "inactivity", quiet_period_seconds: 3600, max_age_seconds: 86400 }],
		[null, { strategy: "inactivity", quiet_period_seconds: 3600, max_age_seconds: 86400 }],
		[
			{ strategy: "inactivity", quiet_period_seconds: 86400, max_age_seconds: 604800 },
			{ strategy: "inactivity", quiet_period_seconds: 86400, max_age_seconds: 604800 },
		],
		[
			{ strategy: "fixed_window", window_seconds: 604800 },
			{ strategy: "fixed_window", window_seconds: 604800 },
		],
	] as const)("test_session_configs_normalize %j", (config, expected) => {
		expect(validateTargetConfig("session", config)).toEqual(expected);
	});

	it.each([
		[
			{ strategy: "inactivity", quiet_period_seconds: 86401 },
			"quiet_period_seconds: Input should be less than or equal to 86400",
		],
		[
			{ strategy: "inactivity", max_age_seconds: 604801 },
			"max_age_seconds: Input should be less than or equal to 604800",
		],
		[
			{ strategy: "inactivity", quiet_period_seconds: 5 },
			"quiet_period_seconds: Input should be greater than or equal to 10",
		],
		[
			{ strategy: "inactivity", quiet_period_seconds: 7200, max_age_seconds: 3600 },
			"max_age_seconds must be greater than or equal to quiet_period_seconds",
		],
		[
			{ strategy: "fixed_window", window_seconds: 604801 },
			"window_seconds: Input should be less than or equal to 604800",
		],
		[{ strategy: "sliding" }, TAGS],
		[{ unknown_key: 1 }, "unknown_key: Extra inputs are not permitted"],
	] as const)("test_invalid_session_configs_rejected %j", (config, reason) => {
		const error = thrown(() => validateTargetConfig("session", config));
		expect(error).toBeInstanceOf(EvaluationConfigError);
		expect(error.message).toBe(`Invalid target_config for session: ${reason}`);
	});

	// The widened OpenAPI range lets a client send these; the server is the enforcement point.
	it.each([
		[
			"trace",
			{ strategy: "inactivity", quiet_period_seconds: 86400 },
			"quiet_period_seconds: Input should be less than or equal to 1800",
		],
		[
			"trace",
			{ strategy: "inactivity", max_age_seconds: 604800 },
			"max_age_seconds: Input should be less than or equal to 7200",
		],
		[
			"trace",
			{ strategy: "fixed_window", window_seconds: 604800 },
			"window_seconds: Input should be less than or equal to 7200",
		],
	] as const)("test_session_sized_values_rejected_for_trace %s %j", (target, config, reason) => {
		const error = thrown(() => validateTargetConfig(target, config));
		expect(error).toBeInstanceOf(EvaluationConfigError);
		expect(error.message).toBe(`Invalid target_config for ${target}: ${reason}`);
	});
});

describe("plovent: what pydantic makes of a config", () => {
	it("dumps fields in the model's order, leaving out what is None", () => {
		const [evaluation, output] = validateEvaluationConfigs(
			"hog",
			"numeric",
			{ bytecode: ["_H", 1], extra: "dropped", source: "return 1" },
			{
				passing_rule: { threshold: 7, operator: "lte" },
				allows_na: true,
				step: 0.5,
				max: 10,
				min: 0,
			},
		);
		expect(Object.keys(evaluation)).toEqual(["source", "bytecode"]);
		expect(evaluation).toEqual({ source: "return 1", bytecode: ["_H", 1] });
		expect(Object.keys(output)).toEqual(["min", "max", "step", "allows_na", "passing_rule"]);
		expect(Object.keys(output.passing_rule as object)).toEqual(["operator", "threshold"]);
	});

	it("gives a Hog config an empty bytecode until it compiles, and keeps its source unstripped", () => {
		expect(validateEvaluationConfigs("hog", "boolean", { source: "  return true  " }, {})).toEqual([
			{ source: "  return true  ", bytecode: [] },
			{ allows_na: false, true_is_failure: false },
		]);
	});

	it.each([
		["  Is it kind?  ", "Is it kind?"],
		// Python's str.strip() takes the information separators too, and leaves a byte order mark.
		[`${FILE_SEPARATOR}Is it kind?${UNIT_SEPARATOR}`, "Is it kind?"],
		[`${BYTE_ORDER_MARK}Is it kind?`, `${BYTE_ORDER_MARK}Is it kind?`],
	])("strips a judge's prompt as Python strips it: %j", (prompt, expected) => {
		expect(validateEvaluationConfigs("llm_judge", "boolean", { prompt }, {})[0]).toEqual({
			prompt: expected,
		});
	});

	it.each([
		[{ prompt: "" }, "evaluation_config.prompt: String should have at least 1 character"],
		[{ prompt: "   " }, "Prompt cannot be empty"],
		[{ prompt: NEXT_LINE }, "Prompt cannot be empty"],
		[{ prompt: 7 }, "evaluation_config.prompt: Input should be a valid string"],
		[{}, "evaluation_config.prompt: Field required"],
	])("refuses a judge's prompt %j", (config, expected) => {
		expect(reason(() => validateEvaluationConfigs("llm_judge", "boolean", config, {}))).toBe(
			`Invalid config for llm_judge/boolean: ${expected}`,
		);
	});

	it.each([
		[{ source: "" }, "evaluation_config.source: String should have at least 1 character"],
		[{ source: " \n " }, "Source code cannot be empty"],
		[
			{ source: "return 1", bytecode: null },
			"evaluation_config.bytecode: Input should be a valid list",
		],
	])("refuses a Hog config %j", (config, expected) => {
		expect(reason(() => validateEvaluationConfigs("hog", "boolean", config, {}))).toBe(
			`Invalid config for hog/boolean: ${expected}`,
		);
	});

	it("validates the evaluation's config before its output's", () => {
		expect(
			reason(() =>
				validateEvaluationConfigs("llm_judge", "numeric", { prompt: " " }, { min: "x" }),
			),
		).toBe("Invalid config for llm_judge/numeric: Prompt cannot be empty");
	});

	it("reports the first field pydantic reports: fields in order, then extra keys, then the model's rules", () => {
		expect(reason(() => numericOutputConfig({ typo: 1, step: 0, min: "x" }))).toBe(
			"min: Input should be a valid number",
		);
		expect(reason(() => numericOutputConfig({ typo: 1, min: 2, max: 1 }))).toBe(
			"typo: Extra inputs are not permitted",
		);
		expect(
			reason(() =>
				categoricalOutputConfig({
					options: [{ key: "A", label: "x" }],
					passing_rule: { categories: ["a", "a"] },
				}),
			),
		).toBe("options.0.key: String should match pattern '^[a-z0-9]+(?:[_-][a-z0-9]+)*$'");
		// Too many options is reported before what is wrong with any one of them.
		expect(
			reason(() =>
				categoricalOutputConfig({
					options: [
						{ key: "A", label: "x" },
						...Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, label: "x" })),
					],
				}),
			),
		).toBe("options: List should have at most 100 items after validation, not 101");
	});

	it.each([
		["not an object", null, "evaluation_config: Input should be a valid dictionary"],
		["a list", [], "evaluation_config: Input should be a valid dictionary"],
	])("refuses a config that is %s", (_name, config, expected) => {
		expect(reason(() => validateEvaluationConfigs("llm_judge", "boolean", config, {}))).toBe(
			`Invalid config for llm_judge/boolean: ${expected}`,
		);
	});

	it.each([
		["llm_judge", "sentiment"],
		["sentiment", "boolean"],
		["bogus", "boolean"],
	])("refuses the combination %s + %s", (evaluationType, outputType) => {
		expect(reason(() => validateEvaluationConfigs(evaluationType, outputType, {}, {}))).toBe(
			`Unsupported combination: ${evaluationType} + ${outputType}`,
		);
	});

	it.each([
		[true, true],
		[1, true],
		[1.0, true],
		["yes", true],
		["TRUE", true],
		["off", false],
		[0, false],
	])("reads a boolean output's lax bool %j", (value, expected) => {
		expect(
			validateEvaluationConfigs("hog", "boolean", { source: "x" }, { allows_na: value })[1],
		).toEqual({ allows_na: expected, true_is_failure: false });
	});

	it.each([
		[2, "Input should be a valid boolean, unable to interpret input"],
		[0.5, "Input should be a valid boolean"],
		// A whole number past a 64-bit int is no bool at all to pydantic, not one it cannot read.
		[1e20, "Input should be a valid boolean"],
		[" true", "Input should be a valid boolean, unable to interpret input"],
		[null, "Input should be a valid boolean"],
	])("refuses a boolean output's %j", (value, expected) => {
		expect(
			reason(() =>
				validateEvaluationConfigs("hog", "boolean", { source: "x" }, { true_is_failure: value }),
			),
		).toBe(`Invalid config for hog/boolean: output_config.true_is_failure: ${expected}`);
	});

	it("holds numeric and categorical fields strict: no strings for numbers, no ints for booleans", () => {
		expect(reason(() => numericOutputConfig({ allows_na: 1 }))).toBe(
			"allows_na: Input should be a valid boolean",
		);
		expect(reason(() => categoricalOutputConfig({ options: RESOLVED, allows_na: "true" }))).toBe(
			"allows_na: Input should be a valid boolean",
		);
		expect(reason(() => categoricalOutputConfig({ options: [{ key: 1, label: "x" }] }))).toBe(
			"options.0.key: Input should be a valid string",
		);
		expect(reason(() => numericOutputConfig({ passing_rule: "gte" }))).toBe(
			"passing_rule: Input should be a valid dictionary",
		);
	});

	it("strips a category's key and label as pydantic does, and counts characters, not UTF-16 units", () => {
		const config = categoricalOutputConfig({
			options: [
				{ key: " resolved\n", label: `${IDEOGRAPHIC_SPACE}Resolved${NO_BREAK_SPACE}` },
				{ key: "other", label: G_CLEF.repeat(256) },
			],
		});
		expect(config.options).toEqual([
			{ key: "resolved", label: "Resolved" },
			{ key: "other", label: G_CLEF.repeat(256) },
		]);
		// pydantic strips Unicode's White_Space, which leaves the separators Python's strip() takes.
		expect(
			categoricalOutputConfig({ options: [{ key: "a", label: FILE_SEPARATOR }] }).options,
		).toEqual([{ key: "a", label: FILE_SEPARATOR }]);
		expect(
			reason(() => categoricalOutputConfig({ options: [{ key: "a", label: NEXT_LINE }] })),
		).toBe("options.0.label: String should have at least 1 character");
		expect(
			reason(() => categoricalOutputConfig({ options: [{ key: "a".repeat(129), label: "x" }] })),
		).toBe("options.0.key: String should have at most 128 characters");
		expect(
			reason(() => categoricalOutputConfig({ options: [{ key: "a", label: G_CLEF.repeat(257) }] })),
		).toBe("options.0.label: String should have at most 256 characters");
	});

	it("sorts a passing rule's categories, and lets a multiple selection pass on none", () => {
		const options = ["b", "a", "c", "a_b", "a-b", "10", "9"].map((key) => ({ key, label: key }));
		const config = categoricalOutputConfig({
			options,
			selection_mode: "multiple",
			passing_rule: { categories: ["c", "a", "b", "a_b", "a-b", "9", "10"] },
		});
		expect(config.passing_rule?.categories).toEqual(["10", "9", "a", "a-b", "a_b", "b", "c"]);
		expect(
			categoricalOutputConfig({
				options,
				selection_mode: "multiple",
				passing_rule: { categories: [] },
			}).passing_rule?.categories,
		).toEqual([]);
	});

	it.each([
		[{ window_seconds: "60" }, 60],
		[{ window_seconds: " 1_000.0 " }, 1000],
		[{ window_seconds: 60.0 }, 60],
	])("reads a settle window's lax int %j", (config, expected) => {
		expect(validateTargetConfig("trace", config)).toEqual({
			strategy: "fixed_window",
			window_seconds: expected,
		});
	});

	it.each([
		[
			{ window_seconds: 60.5 },
			"Input should be a valid integer, got a number with a fractional part",
		],
		[
			{ window_seconds: "6e1" },
			"Input should be a valid integer, unable to parse string as an integer",
		],
		[{ window_seconds: true }, "Input should be greater than or equal to 10"],
		[{ window_seconds: null }, "Input should be a valid integer"],
	])("refuses a settle window's %j", (config, expected) => {
		expect(reason(() => validateTargetConfig("trace", config))).toBe(
			`Invalid target_config for trace: window_seconds: ${expected}`,
		);
	});

	it.each([
		["an empty list", []],
		["false", false],
		["zero", 0],
		["an empty string", ""],
	])("reads %s as no target config, as Python's `or {}` does", (_name, config) => {
		expect(validateTargetConfig("trace", config)).toEqual({
			strategy: "fixed_window",
			window_seconds: 1800,
		});
	});

	it.each([
		["a non-empty list", [1], "Input should be a valid dictionary"],
		// NaN is true in Python, so it is no empty config but a value that is no dict.
		["NaN", Number.NaN, "Input should be a valid dictionary"],
		["a strategy of null", { strategy: null }, TAGS.replace("'sliding'", "'None'")],
	])("refuses %s as a trace's config", (_name, config, expected) => {
		expect(reason(() => validateTargetConfig("trace", config))).toBe(
			`Invalid target_config for trace: ${expected}`,
		);
	});

	it("leaves out the config of a target that has none", () => {
		expect(validateTargetConfig("bogus", { window_seconds: 5 })).toEqual({});
		expect(validateTargetConfig("generation", [1])).toEqual({});
	});
});

describe("plovent: the readers", () => {
	it("reads a numeric config's bounds and rule, the threshold held within them", () => {
		const config = numericOutputConfig({
			min: 0,
			max: 0.7,
			passing_rule: { operator: "gte", threshold: 7 * 0.1 },
		});
		expect(config).toMatchObject({ min: 0, max: 0.7, step: null, allows_na: false });
		expect(config.passing_rule).toMatchObject({ operator: "gte", threshold: 0.7 });
		expect(config.passes(0.7)).toBe(true);
		expect(config.passes(0.69)).toBe(false);
		expect(numericOutputConfig({ passing_rule: { operator: "lte", threshold: 3 } }).passes(3)).toBe(
			true,
		);
		expect(numericOutputConfig({}).passes(3)).toBeNull();
	});

	it("tells a score out of bounds from one that is no number at all", () => {
		const config = numericOutputConfig({ min: 5, max: 2.5e300 });
		const below = thrown(() => config.validateScore(4));
		expect(below).toBeInstanceOf(NumericScoreOutOfBounds);
		expect(below.message).toBe("Score must be at least 5.0");
		expect(thrown(() => config.validateScore(1e301)).message).toBe(
			"Score must be at most 2.5e+300",
		);
		for (const value of [true, "7", null, Number.POSITIVE_INFINITY, Number.NaN]) {
			const error = thrown(() => config.validateScore(value));
			expect(error).toBeInstanceOf(EvaluationConfigError);
			expect(error).not.toBeInstanceOf(NumericScoreOutOfBounds);
			expect(error.message).toBe("Numeric evaluations must return a finite number");
		}
		expect(numericOutputConfig({ min: 0 }).validateScore(-5e-324)).toBe(0);
		expect(numericOutputConfig({ max: 0 }).validateScore(5e-324)).toBe(0);
	});

	it("reads a categorical config and passes categories by its rule", () => {
		const config = categoricalOutputConfig({
			options: [
				{ key: "a", label: "A" },
				{ key: "b", label: "B" },
				{ key: "c", label: "C" },
			],
			selection_mode: "multiple",
			passing_rule: { categories: ["b", "a"] },
		});
		expect(config.selection_mode).toBe("multiple");
		expect(config.validateResult(["a", "c"])).toEqual(["a", "c"]);
		expect(config.validateResult([])).toEqual([]);
		const rule = config.passing_rule;
		expect(rule?.passes(["a"])).toBe(true);
		expect(rule?.passes(["a", "b"])).toBe(true);
		expect(rule?.passes(["a", "c"])).toBe(false);
		// An empty answer passes only a rule that names no category.
		expect(rule?.passes([])).toBe(false);
		const none = categoricalOutputConfig({
			options: [{ key: "a", label: "A" }],
			selection_mode: "multiple",
			passing_rule: { categories: [] },
		}).passing_rule;
		expect(none?.passes([])).toBe(true);
		expect(none?.passes(["a"])).toBe(false);
		// One key stands for a single selection's list.
		expect(categoricalOutputConfig({ options: RESOLVED }).validateResult("resolved")).toEqual([
			"resolved",
		]);
		expect(
			reason(() =>
				categoricalOutputConfig({ options: RESOLVED, selection_mode: "multiple" }).validateResult(
					"resolved",
				),
			),
		).toBe("Return category keys as a list, or one category key for single selection");
	});

	it("reads a boolean config, laxly", () => {
		expect(booleanOutputConfig({})).toEqual({ allows_na: false, true_is_failure: false });
		expect(booleanOutputConfig({ allows_na: "y", true_is_failure: 1 })).toEqual({
			allows_na: true,
			true_is_failure: true,
		});
		expect(reason(() => booleanOutputConfig({ allows_na: true, verdict: true }))).toBe(
			"verdict: Extra inputs are not permitted",
		);
	});
});

describe("plovent: the lookups PostHog's API and reports call", () => {
	it("knows the seven supported combinations and which may be saved empty", () => {
		expect([...EVALUATION_CONFIG_MODELS.keys()].sort()).toEqual([
			"hog/boolean",
			"hog/categorical",
			"hog/numeric",
			"llm_judge/boolean",
			"llm_judge/categorical",
			"llm_judge/numeric",
			"sentiment/sentiment",
		]);
		expect(evaluationConfigModels("hog", "numeric")?.map((model) => model.name)).toEqual([
			"HogEvalConfig",
			"NumericOutputConfig",
		]);
		expect(evaluationConfigModels("constructor", "boolean")).toBeUndefined();
		expect(evaluationConfigsAllowEmpty("sentiment", "sentiment")).toBe(true);
		expect(evaluationConfigsAllowEmpty("llm_judge", "boolean")).toBe(false);
		expect(evaluationConfigsAllowEmpty("hog", "boolean")).toBe(false);
		expect(evaluationConfigsAllowEmpty("llm_judge", "sentiment")).toBe(false);
	});

	it("gives only a judge a model, and names each kind's content", () => {
		expect(evaluationUsesModelConfiguration("llm_judge")).toBe(true);
		expect(evaluationUsesModelConfiguration("hog")).toBe(false);
		expect(evaluationUsesModelConfiguration(null)).toBe(false);
		expect(getEvaluationConfigContentKey("llm_judge")).toBe("prompt");
		expect(getEvaluationConfigContentKey("hog")).toBe("source");
		expect(getEvaluationConfigContentKey("sentiment")).toBe("source");
		expect(getEvaluationConfigContentKey("toString")).toBeNull();
		expect(getEvaluationConfigContentKey(null)).toBeNull();
	});

	it.each([
		["boolean", "generation", {}, true],
		["sentiment", "generation", {}, true],
		["sentiment", "trace", {}, false],
		["numeric", "trace", { passing_rule: { operator: "gte", threshold: 1 } }, true],
		["numeric", "generation", {}, false],
		["categorical", "session", { passing_rule: {} }, false],
		["categorical", "session", { passing_rule: { categories: ["a"] } }, true],
		["boolean", null, {}, false],
	] as const)("supports reports for %s on %s: %j", (outputType, target, outputConfig, expected) => {
		expect(evaluationSupportsReports(outputType, target, outputConfig)).toBe(expected);
	});

	it("keeps PostHog's defaults and bounds", () => {
		expect(DEFAULT_SETTLE_STRATEGY_BY_TARGET).toEqual({
			trace: "fixed_window",
			session: "inactivity",
		});
		expect(REPORTABLE_OUTPUT_TYPES_BY_TARGET.trace).toEqual(["boolean", "numeric", "categorical"]);
		expect(MAX_CATEGORICAL_OPTIONS).toBe(100);
	});
});
