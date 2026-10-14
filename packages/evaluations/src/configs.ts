/**
 * An evaluation's configs, as PostHog checks them
 * (products/ai_observability/backend/models/evaluation_configs.py at
 * 019dfc5109). Each of its pydantic models is a validator here of the plain
 * JSON a config is, checking and normalizing it as the model does: strict
 * fields where the model says `strict=True` (an int is a float there, a bool
 * is not a number, a string not a number), lax ones where it does not ("yes"
 * is a bool, " 60 " an int), `extra="forbid"`, `str_strip_whitespace`,
 * `allow_inf_nan=False`, each `Field`'s bounds, the validators PostHog wrote,
 * and `model_dump(exclude_none=True)` for what is kept: the model's fields in
 * order, those that are None left out. Then the readers the judge and the
 * Hog runner use: a numeric config's bounds and its one-step clamp, a
 * categorical config's answers, and their passing rules.
 *
 * One deliberate difference: pydantic's report of a failure (`1 validation
 * error for X`, the field's path, `Value error, …` and a link) is not
 * written out. A refused config names the first thing pydantic reports, in
 * plain words: a validator's own message as PostHog wrote it ("Prompt
 * cannot be empty", "Category keys must be unique"), else pydantic's message
 * after the path to the field ("output_config.step: Input should be greater
 * than 0"). Which failure comes first is pydantic's order: fields as the
 * model declares them, then extra keys, then the model's own checks once
 * every field is valid.
 */

import { pythonFloat, pythonStr, pythonValueRepr } from "./python.ts";
import type {
	EvaluationTarget,
	EvaluationType,
	OutputType,
	ResolvedSettleConfig,
} from "./types.ts";

// ---- Errors -----------------------------------------------------------------

/**
 * A config refused, or an answer a config refuses: PostHog's `ValueError`.
 * The two below extend it as PostHog's extend `ValueError`, so a caller
 * catching this catches them too, as `except ValueError` does.
 */
export class EvaluationConfigError extends Error {
	override name = "EvaluationConfigError";
}

/** A score past a bound by more than the one step allowed: the user's answer at fault, so the run is skipped. */
export class NumericScoreOutOfBounds extends EvaluationConfigError {
	override name = "NumericScoreOutOfBounds";
}

/** Categories an answer may not hold, by count, key or repetition: the user's answer at fault. */
export class InvalidEvaluationCategories extends EvaluationConfigError {
	override name = "InvalidEvaluationCategories";
}

// ---- Limits and defaults ----------------------------------------------------

/** At most this many categories, which keeps a config inside Temporal's activity payload limit at PostHog. */
export const MAX_CATEGORICAL_OPTIONS = 100;

// A trace target settles by a fixed window after its first matching
// generation, or once it has been quiet for a while within a maximum age.
// The defaults are generous so that heavy tool-using turns settle; the
// floors keep local testing fast; two hours bounds how long a run waits.
export const TRACE_EVAL_DEFAULT_WINDOW_SECONDS = 30 * 60;
export const TRACE_EVAL_MIN_WINDOW_SECONDS = 10;
export const TRACE_EVAL_MAX_WINDOW_SECONDS = 2 * 60 * 60;
/** How far back a test of an evaluation looks for units to run on. */
export const EVALUATION_TEST_LOOKBACK_DAYS = 7;

export const TRACE_EVAL_DEFAULT_QUIET_PERIOD_SECONDS = 5 * 60;
export const TRACE_EVAL_MIN_QUIET_PERIOD_SECONDS = 10;
export const TRACE_EVAL_MAX_QUIET_PERIOD_SECONDS = 30 * 60;

export const TRACE_EVAL_DEFAULT_MAX_AGE_SECONDS = 2 * 60 * 60;
export const TRACE_EVAL_MIN_MAX_AGE_SECONDS = 60;
export const TRACE_EVAL_MAX_MAX_AGE_SECONDS = 2 * 60 * 60;

// Sessions are long and bursty, and settling too early barely improves past a
// day of quiet, so their ceilings are a session's size rather than a trace's;
// seven days stays well inside the 30 days a settled session can be read back.
export const SESSION_EVAL_DEFAULT_WINDOW_SECONDS = 30 * 60;
export const SESSION_EVAL_MIN_WINDOW_SECONDS = 10;
export const SESSION_EVAL_MAX_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export const SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS = 60 * 60;
export const SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS = 10;
export const SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS = 24 * 60 * 60;

export const SESSION_EVAL_DEFAULT_MAX_AGE_SECONDS = 24 * 60 * 60;
export const SESSION_EVAL_MIN_MAX_AGE_SECONDS = 60;
export const SESSION_EVAL_MAX_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** The most events a session run reads, which both its settle poll and its fetch hold to. */
export const MAX_SESSION_EVAL_EVENTS = 2500;

/** Sessions a Hog test previews: fewer than traces, each fetched whole as a real run would. */
export const SESSION_TEST_HOG_MAX_SAMPLES = 3;

/**
 * How a target settles when its config names no strategy. Traces wait a fixed
 * window, which is what rows saved before strategies existed meant; sessions
 * wait for quiet, as a window from the first generation says nothing of when
 * a session ends.
 */
export const DEFAULT_SETTLE_STRATEGY_BY_TARGET: Readonly<
	Record<"trace" | "session", ResolvedSettleConfig["strategy"]>
> = { trace: "fixed_window", session: "inactivity" };

/** What reports read. */
export const REPORTABLE_OUTPUT_TYPES: readonly OutputType[] = [
	"boolean",
	"sentiment",
	"numeric",
	"categorical",
];

/** What reports read for each target: sentiment runs only on generations. */
export const REPORTABLE_OUTPUT_TYPES_BY_TARGET: Readonly<
	Record<EvaluationTarget, readonly OutputType[]>
> = {
	generation: REPORTABLE_OUTPUT_TYPES,
	trace: ["boolean", "numeric", "categorical"],
	session: ["boolean", "numeric", "categorical"],
};

// ---- Python's semantics -----------------------------------------------------

/** Python's truth value of a JSON value: None, False, 0, and an empty string, list or dict are false. */
function pythonTruthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false) return false;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** What pydantic's `str_strip_whitespace` strips: Unicode's White_Space, as Rust's `trim()` takes it. */
const WHITE_SPACE: ReadonlySet<number> = new Set([
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
	0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);
/** What Python's `str.strip()` strips (`str.isspace()`): the four information separators too. */
const PYTHON_SPACE: ReadonlySet<number> = new Set([...WHITE_SPACE, 0x1c, 0x1d, 0x1e, 0x1f]);

/**
 * A string without the given spaces at either end. Scanned rather than
 * matched: a regular expression anchored at the end retries every run of
 * spaces inside a long text, which a prompt of any size could exploit.
 * Every such space is in the Basic Multilingual Plane, one UTF-16 unit.
 */
function stripOf(text: string, spaces: ReadonlySet<number>): string {
	let start = 0;
	let end = text.length;
	while (start < end && spaces.has(text.charCodeAt(start))) start++;
	while (end > start && spaces.has(text.charCodeAt(end - 1))) end--;
	return text.slice(start, end);
}

const strip = (text: string): string => stripOf(text, WHITE_SPACE);
const pythonStrip = (text: string): string => stripOf(text, PYTHON_SPACE);

/** A string's length as Python counts it: in code points, a surrogate pair one, not two. */
function codePoints(text: string): number {
	let count = text.length;
	for (let at = 0; at < text.length - 1; at++) {
		const unit = text.charCodeAt(at);
		const next = text.charCodeAt(at + 1);
		if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			count--;
			at++;
		}
	}
	return count;
}

/** `math.nextafter(x, ±inf)` for a finite `x`: the next double up, or down. */
function nextDouble(x: number, direction: 1 | -1): number {
	if (x === 0) return direction * Number.MIN_VALUE;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	// Away from zero is one more in the bit pattern, toward zero one less, whatever the sign.
	view.setBigUint64(0, x > 0 === direction > 0 ? bits + 1n : bits - 1n);
	return view.getFloat64(0);
}

// ---- Validation, as pydantic does it ----------------------------------------

type Loc = readonly (string | number)[];

/** The first thing pydantic would report about a config: where, and why. */
class Issue extends Error {
	readonly loc: Loc;
	/** Raised by one of PostHog's own validators, whose message stands alone. */
	readonly own: boolean;
	constructor(loc: Loc, message: string, own = false) {
		super(message);
		this.loc = loc;
		this.own = own;
	}
}

/** An issue in plain words: PostHog's own message as it is, pydantic's after the path to the field. */
function reasonOf(issue: Issue, prefix: Loc = []): string {
	if (issue.own) return issue.message;
	const path = [...prefix, ...issue.loc].join(".");
	return path ? `${path}: ${issue.message}` : issue.message;
}

type Check = (value: unknown, loc: Loc) => unknown;

interface Field {
	check: Check;
	/** The default, made fresh for each config; a field without one is required. */
	default?: () => unknown;
}

interface ModelSpec {
	/** PostHog's pydantic class. */
	name: string;
	fields: readonly (readonly [string, Field])[];
	/** `extra="forbid"`; otherwise extra keys are dropped, pydantic's default. */
	forbidExtra: boolean;
	/** The model's `model_validator(mode="after")`, run once every field is valid. */
	after?: (values: Record<string, unknown>, loc: Loc) => void;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A model's fields checked in order, then its extra keys, then its own rules: what pydantic reports first. */
function checkModel(spec: ModelSpec, raw: unknown, loc: Loc): Record<string, unknown> {
	if (!isObject(raw)) throw new Issue(loc, "Input should be a valid dictionary");
	const values: Record<string, unknown> = {};
	for (const [name, field] of spec.fields) {
		// An undefined value is no value: JSON has none, and it never reaches storage.
		const given = Object.hasOwn(raw, name) ? raw[name] : undefined;
		if (given !== undefined) values[name] = field.check(given, [...loc, name]);
		else if (field.default) values[name] = field.default();
		else throw new Issue([...loc, name], "Field required");
	}
	if (spec.forbidExtra) {
		const extra = Object.keys(raw).find(
			(key) => raw[key] !== undefined && !spec.fields.some(([name]) => name === key),
		);
		if (extra !== undefined) throw new Issue([...loc, extra], "Extra inputs are not permitted");
	}
	spec.after?.(values, loc);
	return values;
}

/** `model_dump(exclude_none=True)`: the fields in the model's order, those that are None left out. */
function dump(values: Record<string, unknown>): Record<string, unknown> {
	// Only top-level fields can be None: every nested model's fields are required and not nullable.
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null));
}

const nullable =
	(check: Check): Check =>
	(value, loc) =>
		value === null ? null : check(value, loc);

/** A float field: an int is taken as a float; a bool or a string is not a number, in strict mode or lax. */
function float(value: unknown, loc: Loc): number {
	if (typeof value !== "number") throw new Issue(loc, "Input should be a valid number");
	if (!Number.isFinite(value)) throw new Issue(loc, "Input should be a finite number");
	return value;
}

/** A strict bool: true or false and nothing else. */
function bool(value: unknown, loc: Loc): boolean {
	if (typeof value !== "boolean") throw new Issue(loc, "Input should be a valid boolean");
	return value;
}

const TRUE_WORDS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_WORDS = new Set(["0", "off", "f", "false", "n", "no"]);
const UNINTERPRETABLE_BOOL = "Input should be a valid boolean, unable to interpret input";

/** A lax bool: 0 and 1 too, and the words pydantic reads as one, in any case but untrimmed. */
function laxBool(value: unknown, loc: Loc): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (value === 0 || value === 1) return value === 1;
		// Another whole number pydantic holds as a 64-bit int is one it cannot read as a bool;
		// a fraction, or a number past that range, is no bool at all.
		const whole = Number.isInteger(value) && Math.abs(value) < 2 ** 63;
		throw new Issue(loc, whole ? UNINTERPRETABLE_BOOL : "Input should be a valid boolean");
	}
	if (typeof value === "string") {
		const word = value.toLowerCase();
		if (TRUE_WORDS.has(word)) return true;
		if (FALSE_WORDS.has(word)) return false;
		throw new Issue(loc, UNINTERPRETABLE_BOOL);
	}
	throw new Issue(loc, "Input should be a valid boolean");
}

/** An integer as pydantic reads it from a string: signed digits, underscores between them, a fraction of zeros. */
const INT_TEXT = /^[+-]?\d+(?:_\d+)*(?:\.0+)?$/;

/** A lax int: a whole number, a bool as 0 or 1, or a string that spells an integer. */
function laxInt(value: unknown, loc: Loc): number {
	let number: number;
	if (typeof value === "boolean") number = value ? 1 : 0;
	else if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Issue(loc, "Input should be a finite number");
		if (!Number.isInteger(value))
			throw new Issue(loc, "Input should be a valid integer, got a number with a fractional part");
		number = value;
	} else if (typeof value === "string") {
		const text = strip(value);
		if (!INT_TEXT.test(text))
			throw new Issue(loc, "Input should be a valid integer, unable to parse string as an integer");
		number = Number(text.replaceAll("_", "").replace(/\.0+$/, ""));
	} else throw new Issue(loc, "Input should be a valid integer");
	// An int has no negative zero.
	return number === 0 ? 0 : number;
}

/** An int field between two bounds, inclusive (`ge`, `le`). */
const intBetween =
	(min: number, max: number): Check =>
	(value, loc) => {
		const number = laxInt(value, loc);
		if (number < min) throw new Issue(loc, `Input should be greater than or equal to ${min}`);
		if (number > max) throw new Issue(loc, `Input should be less than or equal to ${max}`);
		return number;
	};

interface StringRules {
	/** `str_strip_whitespace`, applied before the length and the pattern. */
	strip?: boolean;
	minLength?: number;
	maxLength?: number;
	pattern?: RegExp;
}

/** A string field: a string and nothing else, checked as pydantic does — stripped, then its length, then its pattern. */
function string(value: unknown, loc: Loc, rules: StringRules = {}): string {
	if (typeof value !== "string") throw new Issue(loc, "Input should be a valid string");
	const text = rules.strip ? strip(value) : value;
	const length = codePoints(text);
	if (rules.minLength !== undefined && length < rules.minLength)
		throw new Issue(loc, `String should have at least ${plural(rules.minLength, "character")}`);
	if (rules.maxLength !== undefined && length > rules.maxLength)
		throw new Issue(loc, `String should have at most ${plural(rules.maxLength, "character")}`);
	if (rules.pattern && !rules.pattern.test(text))
		throw new Issue(loc, `String should match pattern '${rules.pattern.source}'`);
	return text;
}

/** One of a `Literal`'s values, compared exactly. */
const literal =
	(choices: readonly string[]): Check =>
	(value, loc) => {
		if (typeof value === "string" && choices.includes(value)) return value;
		const quoted = choices.map(pythonValueRepr);
		const listed =
			quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}` : quoted.join("");
		throw new Issue(loc, `Input should be ${listed}`);
	};

interface ListRules {
	minLength?: number;
	maxLength?: number;
}

/** A list field: too many items is reported before any item is, too few only once every item is valid. */
function list(value: unknown, loc: Loc, item: Check, rules: ListRules = {}): unknown[] {
	if (!Array.isArray(value)) throw new Issue(loc, "Input should be a valid list");
	if (rules.maxLength !== undefined && value.length > rules.maxLength)
		throw new Issue(
			loc,
			`List should have at most ${plural(rules.maxLength, "item")} after validation, not ${value.length}`,
		);
	const items = value.map((element, index) => item(element, [...loc, index]));
	if (rules.minLength !== undefined && items.length < rules.minLength)
		throw new Issue(
			loc,
			`List should have at least ${plural(rules.minLength, "item")} after validation, not ${items.length}`,
		);
	return items;
}

/** A JSON value copied, so that what is kept shares nothing with what was given. */
function cloneJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(cloneJson);
	if (isObject(value))
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
	return value;
}

/** A score held to a numeric config's bounds (`validate_score`), within one representable step of each. */
function scoreWithin(min: number | null, max: number | null, value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new EvaluationConfigError("Numeric evaluations must return a finite number");
	let score = value;
	// One representable step absorbs arithmetic roundoff without rounding genuine outliers.
	if (min !== null && score < min) {
		if (score < nextDouble(min, -1))
			throw new NumericScoreOutOfBounds(`Score must be at least ${pythonFloat(min)}`);
		score = min;
	}
	if (max !== null && score > max) {
		if (score > nextDouble(max, 1))
			throw new NumericScoreOutOfBounds(`Score must be at most ${pythonFloat(max)}`);
		score = max;
	}
	return score;
}

// ---- The models ---------------------------------------------------------------

const LLM_JUDGE_CONFIG: ModelSpec = {
	name: "LLMJudgeConfig",
	forbidExtra: false,
	fields: [
		[
			"prompt",
			{
				check: (value, loc) => {
					const prompt = pythonStrip(string(value, loc, { minLength: 1 }));
					if (!prompt) throw new Issue(loc, "Prompt cannot be empty", true);
					return prompt;
				},
			},
		],
	],
};

const HOG_EVAL_CONFIG: ModelSpec = {
	name: "HogEvalConfig",
	forbidExtra: false,
	fields: [
		[
			"source",
			{
				check: (value, loc) => {
					const source = string(value, loc, { minLength: 1 });
					// Checked stripped, kept as written.
					if (!pythonStrip(source)) throw new Issue(loc, "Source code cannot be empty", true);
					return source;
				},
			},
		],
		[
			"bytecode",
			{
				check: (value, loc) => list(value, loc, cloneJson),
				// Set when the source compiles on save.
				default: () => [],
			},
		],
	],
};

const BOOLEAN_OUTPUT_CONFIG: ModelSpec = {
	name: "BooleanOutputConfig",
	forbidExtra: true,
	fields: [
		["allows_na", { check: laxBool, default: () => false }],
		// A detector looks for a problem, so its true result is the undesirable one and counts as a
		// fail. False keeps configs written before the field reading as they did.
		["true_is_failure", { check: laxBool, default: () => false }],
	],
};

const NUMERIC_PASSING_RULE: ModelSpec = {
	name: "NumericPassingRule",
	forbidExtra: true,
	fields: [
		["operator", { check: literal(["gte", "lte"]) }],
		["threshold", { check: float }],
	],
};

const NUMERIC_OUTPUT_CONFIG: ModelSpec = {
	name: "NumericOutputConfig",
	forbidExtra: true,
	fields: [
		["min", { check: nullable(float), default: () => null }],
		["max", { check: nullable(float), default: () => null }],
		[
			"step",
			{
				check: nullable((value, loc) => {
					const step = float(value, loc);
					if (!(step > 0)) throw new Issue(loc, "Input should be greater than 0");
					return step;
				}),
				default: () => null,
			},
		],
		["allows_na", { check: bool, default: () => false }],
		[
			"passing_rule",
			{
				check: nullable((value, loc) => checkModel(NUMERIC_PASSING_RULE, value, loc)),
				default: () => null,
			},
		],
	],
	after: (values, loc) => {
		const min = values.min as number | null;
		const max = values.max as number | null;
		if (min !== null && max !== null && min > max)
			throw new Issue(loc, "Minimum score cannot exceed maximum score", true);
		const rule = values.passing_rule as { threshold: number } | null;
		if (rule === null) return;
		try {
			// The threshold is held to the bounds as a score is, a step's roundoff clamped.
			rule.threshold = scoreWithin(min, max, rule.threshold);
		} catch (error) {
			if (error instanceof EvaluationConfigError) throw new Issue(loc, error.message, true);
			throw error;
		}
	},
};

const CATEGORY_KEY = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

const CATEGORICAL_OPTION: ModelSpec = {
	name: "CategoricalOption",
	forbidExtra: true,
	fields: [
		[
			"key",
			{
				check: (value, loc) =>
					string(value, loc, { strip: true, minLength: 1, maxLength: 128, pattern: CATEGORY_KEY }),
			},
		],
		[
			"label",
			{ check: (value, loc) => string(value, loc, { strip: true, minLength: 1, maxLength: 256 }) },
		],
	],
};

const CATEGORICAL_PASSING_RULE: ModelSpec = {
	name: "CategoricalPassingRule",
	forbidExtra: true,
	fields: [
		[
			"categories",
			{ check: (value, loc) => list(value, loc, (item, itemLoc) => string(item, itemLoc)) },
		],
	],
	after: (values, loc) => {
		const categories = values.categories as string[];
		if (new Set(categories).size !== categories.length)
			throw new Issue(loc, "Select each passing category only once", true);
		// Python sorts by code point and JavaScript by UTF-16 unit, which differ only past
		// U+FFFF; a rule that is kept names only option keys, which are ASCII.
		categories.sort();
	},
};

const CATEGORICAL_OUTPUT_CONFIG: ModelSpec = {
	name: "CategoricalOutputConfig",
	forbidExtra: true,
	fields: [
		[
			"options",
			{
				check: (value, loc) =>
					list(value, loc, (item, itemLoc) => checkModel(CATEGORICAL_OPTION, item, itemLoc), {
						minLength: 1,
						maxLength: MAX_CATEGORICAL_OPTIONS,
					}),
			},
		],
		["selection_mode", { check: literal(["single", "multiple"]), default: () => "single" }],
		["allows_na", { check: bool, default: () => false }],
		[
			"passing_rule",
			{
				check: nullable((value, loc) => checkModel(CATEGORICAL_PASSING_RULE, value, loc)),
				default: () => null,
			},
		],
	],
	after: (values, loc) => {
		const options = values.options as { key: string }[];
		const keys = new Set(options.map((option) => option.key));
		if (keys.size !== options.length) throw new Issue(loc, "Category keys must be unique", true);
		const rule = values.passing_rule as { categories: string[] } | null;
		if (rule === null) return;
		if (values.selection_mode === "single" && rule.categories.length === 0)
			throw new Issue(loc, "Choose at least one passing category.", true);
		if (!rule.categories.every((category) => keys.has(category)))
			throw new Issue(loc, "Passing rules must use configured category keys", true);
	},
};

/**
 * Sentiment's text source. The classifier was trained on English, so its
 * labels are unreliable in other languages, where a judge does better.
 */
const SENTIMENT_EVAL_CONFIG: ModelSpec = {
	name: "SentimentEvalConfig",
	forbidExtra: false,
	fields: [["source", { check: literal(["user_messages"]), default: () => "user_messages" }]],
};

const SENTIMENT_OUTPUT_CONFIG: ModelSpec = {
	name: "SentimentOutputConfig",
	forbidExtra: false,
	fields: [],
};

/** A settle config's models, for one target's bounds and defaults. */
function settleModels(bounds: {
	window: readonly [min: number, max: number, fallback: number];
	quiet: readonly [min: number, max: number, fallback: number];
	maxAge: readonly [min: number, max: number, fallback: number];
	/** Whether `inactivity` must name itself: a trace's has no default strategy, a session's has. */
	inactivityNamed: boolean;
}): Record<ResolvedSettleConfig["strategy"], ModelSpec> {
	const bounded = ([min, max, fallback]: readonly [number, number, number]): Field => ({
		check: intBetween(min, max),
		default: () => fallback,
	});
	return {
		fixed_window: {
			name: "FixedWindowSettleConfig",
			forbidExtra: true,
			fields: [
				["strategy", { check: literal(["fixed_window"]), default: () => "fixed_window" }],
				["window_seconds", bounded(bounds.window)],
			],
		},
		inactivity: {
			name: "InactivitySettleConfig",
			forbidExtra: true,
			fields: [
				[
					"strategy",
					bounds.inactivityNamed
						? { check: literal(["inactivity"]) }
						: { check: literal(["inactivity"]), default: () => "inactivity" },
				],
				["quiet_period_seconds", bounded(bounds.quiet)],
				["max_age_seconds", bounded(bounds.maxAge)],
			],
			after: (values, loc) => {
				if ((values.max_age_seconds as number) < (values.quiet_period_seconds as number))
					throw new Issue(
						loc,
						"max_age_seconds must be greater than or equal to quiet_period_seconds",
						true,
					);
			},
		},
	};
}

/** The settle configs of the targets that settle: membership here is what makes a target an aggregate. */
const SETTLE_MODELS: ReadonlyMap<
	string,
	Record<ResolvedSettleConfig["strategy"], ModelSpec>
> = new Map([
	[
		"trace",
		settleModels({
			window: [
				TRACE_EVAL_MIN_WINDOW_SECONDS,
				TRACE_EVAL_MAX_WINDOW_SECONDS,
				TRACE_EVAL_DEFAULT_WINDOW_SECONDS,
			],
			quiet: [
				TRACE_EVAL_MIN_QUIET_PERIOD_SECONDS,
				TRACE_EVAL_MAX_QUIET_PERIOD_SECONDS,
				TRACE_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
			],
			maxAge: [
				TRACE_EVAL_MIN_MAX_AGE_SECONDS,
				TRACE_EVAL_MAX_MAX_AGE_SECONDS,
				TRACE_EVAL_DEFAULT_MAX_AGE_SECONDS,
			],
			inactivityNamed: true,
		}),
	],
	[
		"session",
		settleModels({
			window: [
				SESSION_EVAL_MIN_WINDOW_SECONDS,
				SESSION_EVAL_MAX_WINDOW_SECONDS,
				SESSION_EVAL_DEFAULT_WINDOW_SECONDS,
			],
			quiet: [
				SESSION_EVAL_MIN_QUIET_PERIOD_SECONDS,
				SESSION_EVAL_MAX_QUIET_PERIOD_SECONDS,
				SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
			],
			maxAge: [
				SESSION_EVAL_MIN_MAX_AGE_SECONDS,
				SESSION_EVAL_MAX_MAX_AGE_SECONDS,
				SESSION_EVAL_DEFAULT_MAX_AGE_SECONDS,
			],
			inactivityNamed: false,
		}),
	],
]);

// ---- What an evaluation is made of ------------------------------------------

/** One of PostHog's config models, as `EVALUATION_CONFIG_MODELS` names it. */
export interface ConfigModel {
	/** PostHog's pydantic class. */
	readonly name: string;
	/** The fields without a default (`FieldInfo.is_required()`). */
	readonly required: readonly string[];
}

const modelOf = (spec: ModelSpec): ConfigModel => ({
	name: spec.name,
	required: spec.fields.filter(([, field]) => !field.default).map(([name]) => name),
});

const SPECS = new Map<string, readonly [ModelSpec, ModelSpec]>([
	["llm_judge/categorical", [LLM_JUDGE_CONFIG, CATEGORICAL_OUTPUT_CONFIG]],
	["hog/categorical", [HOG_EVAL_CONFIG, CATEGORICAL_OUTPUT_CONFIG]],
	["llm_judge/numeric", [LLM_JUDGE_CONFIG, NUMERIC_OUTPUT_CONFIG]],
	["hog/numeric", [HOG_EVAL_CONFIG, NUMERIC_OUTPUT_CONFIG]],
	["llm_judge/boolean", [LLM_JUDGE_CONFIG, BOOLEAN_OUTPUT_CONFIG]],
	["hog/boolean", [HOG_EVAL_CONFIG, BOOLEAN_OUTPUT_CONFIG]],
	["sentiment/sentiment", [SENTIMENT_EVAL_CONFIG, SENTIMENT_OUTPUT_CONFIG]],
]);

/**
 * The (evaluation type, output type) pairs an evaluation may be, keyed
 * `"{evaluation_type}/{output_type}"`, and the models of their two configs.
 */
export const EVALUATION_CONFIG_MODELS: ReadonlyMap<string, readonly [ConfigModel, ConfigModel]> =
	new Map(
		[...SPECS].map(([key, [evaluation, output]]) => [key, [modelOf(evaluation), modelOf(output)]]),
	);

/** The models of a pair's two configs; undefined for a pair that is not supported. */
export const evaluationConfigModels = (
	evaluationType: string,
	outputType: string,
): readonly [ConfigModel, ConfigModel] | undefined =>
	EVALUATION_CONFIG_MODELS.get(`${evaluationType}/${outputType}`);

/** Whether an evaluation runs on a model of its own: only a judge does. */
export const evaluationUsesModelConfiguration = (
	evaluationType: string | null | undefined,
): boolean => evaluationType === "llm_judge";

/** Whether reports can read an evaluation's results: a numeric or categorical one needs a passing rule. */
export function evaluationSupportsReports(
	outputType: string | null | undefined,
	target: string | null | undefined,
	outputConfig?: Record<string, unknown> | null,
): boolean {
	if (
		(outputType === "numeric" || outputType === "categorical") &&
		!pythonTruthy(isObject(outputConfig) ? outputConfig.passing_rule : undefined)
	)
		return false;
	const reportable =
		target && Object.hasOwn(REPORTABLE_OUTPUT_TYPES_BY_TARGET, target)
			? REPORTABLE_OUTPUT_TYPES_BY_TARGET[target as EvaluationTarget]
			: [];
	return reportable.some((type) => type === outputType);
}

const CONTENT_KEYS: ReadonlyMap<string, "prompt" | "source"> = new Map<
	EvaluationType,
	"prompt" | "source"
>([
	["llm_judge", "prompt"],
	["hog", "source"],
	["sentiment", "source"],
]) as ReadonlyMap<string, "prompt" | "source">;

/** The key of an evaluation config that holds what it runs: a judge's prompt, Hog's or sentiment's source. */
export const getEvaluationConfigContentKey = (
	evaluationType: string | null | undefined,
): "prompt" | "source" | null =>
	evaluationType === null || evaluationType === undefined
		? null
		: (CONTENT_KEYS.get(evaluationType) ?? null);

/** Whether a pair's configs may be saved empty: every field of both has a default. */
export function evaluationConfigsAllowEmpty(evaluationType: string, outputType: string): boolean {
	const models = evaluationConfigModels(evaluationType, outputType);
	return models !== undefined && models.every((model) => model.required.length === 0);
}

/**
 * An evaluation's two configs checked against its pair's models and
 * normalized as they keep them; an `EvaluationConfigError` naming the pair
 * and the first thing wrong, or that the pair is not supported. The
 * evaluation's config is checked before its output's.
 */
export function validateEvaluationConfigs(
	evaluationType: string,
	outputType: string,
	evaluationConfig: unknown,
	outputConfig: unknown,
): [evaluationConfig: Record<string, unknown>, outputConfig: Record<string, unknown>] {
	const specs = SPECS.get(`${evaluationType}/${outputType}`);
	if (!specs)
		throw new EvaluationConfigError(`Unsupported combination: ${evaluationType} + ${outputType}`);
	const [evaluationSpec, outputSpec] = specs;
	let prefix: Loc = ["evaluation_config"];
	try {
		const evaluation = dump(checkModel(evaluationSpec, evaluationConfig, []));
		prefix = ["output_config"];
		const output = dump(checkModel(outputSpec, outputConfig, []));
		return [evaluation, output];
	} catch (error) {
		if (error instanceof Issue)
			throw new EvaluationConfigError(
				`Invalid config for ${evaluationType}/${outputType}: ${reasonOf(error, prefix)}`,
				{ cause: error },
			);
		throw error;
	}
}

/**
 * A target's config checked and normalized: a trace's or session's settle
 * config, its strategy defaulted by target and its other fields by
 * strategy; every other target's left empty, which also drops a settle config
 * left behind when an evaluation goes back to generations. An
 * `EvaluationConfigError` names the target and the first thing wrong.
 */
export function validateTargetConfig(
	target: string,
	targetConfig: unknown,
): ResolvedSettleConfig | Record<string, never> {
	const models = SETTLE_MODELS.get(target);
	if (!models) return {};
	try {
		const raw = pythonTruthy(targetConfig) ? targetConfig : {};
		if (!isObject(raw)) throw new Issue([], "Input should be a valid dictionary");
		const config = { ...raw };
		if (config.strategy === undefined)
			config.strategy = DEFAULT_SETTLE_STRATEGY_BY_TARGET[target as "trace" | "session"];
		const { strategy } = config;
		// A union discriminated on `strategy`: the tag picks the model.
		if (strategy !== "fixed_window" && strategy !== "inactivity")
			throw new Issue(
				[],
				`Input tag '${pythonStr(strategy)}' found using 'strategy' does not match any of the expected tags: 'fixed_window', 'inactivity'`,
			);
		return checkModel(models[strategy], config, []) as ResolvedSettleConfig;
	} catch (error) {
		if (error instanceof Issue)
			throw new EvaluationConfigError(`Invalid target_config for ${target}: ${reasonOf(error)}`, {
				cause: error,
			});
		throw error;
	}
}

/** A model's config read as PostHog's `Model.model_validate(raw)` reads it, or an `EvaluationConfigError`. */
function readModel(spec: ModelSpec, raw: unknown): Record<string, unknown> {
	try {
		return checkModel(spec, raw, []);
	} catch (error) {
		if (error instanceof Issue) throw new EvaluationConfigError(reasonOf(error), { cause: error });
		throw error;
	}
}

// ---- The readers ----------------------------------------------------------------

export interface NumericPassingRule {
	operator: "gte" | "lte";
	threshold: number;
	/** Whether a score passes: at least the threshold, or at most it. */
	passes(score: number): boolean;
}

/**
 * A numeric output's config, read: PostHog's `NumericOutputConfig`. Its
 * bounds, step and threshold are floats there, which is how Python writes
 * them back (`pythonFloat`): "at least 0.0".
 */
export interface NumericOutputConfig {
	min: number | null;
	max: number | null;
	step: number | null;
	allows_na: boolean;
	passing_rule: NumericPassingRule | null;
	/**
	 * A score held to the bounds: one representable step past a bound is
	 * roundoff and becomes the bound; further is a `NumericScoreOutOfBounds`;
	 * anything but a finite number an `EvaluationConfigError`.
	 */
	validateScore(value: unknown): number;
	/** Whether a score passes the rule; null without one. */
	passes(score: number): boolean | null;
}

export function numericOutputConfig(raw: unknown): NumericOutputConfig {
	const values = readModel(NUMERIC_OUTPUT_CONFIG, raw);
	const min = values.min as number | null;
	const max = values.max as number | null;
	const rule = values.passing_rule as Pick<NumericPassingRule, "operator" | "threshold"> | null;
	const passingRule: NumericPassingRule | null = rule && {
		operator: rule.operator,
		threshold: rule.threshold,
		passes: (score) =>
			rule.operator === "gte" ? score >= rule.threshold : score <= rule.threshold,
	};
	return {
		min,
		max,
		step: values.step as number | null,
		allows_na: values.allows_na as boolean,
		passing_rule: passingRule,
		validateScore: (value) => scoreWithin(min, max, value),
		passes: (score) => (passingRule ? passingRule.passes(score) : null),
	};
}

export interface CategoricalOption {
	key: string;
	label: string;
}

export interface CategoricalPassingRule {
	/** Sorted. */
	categories: string[];
	/**
	 * Whether an answer passes: every category it holds is a passing one, and
	 * an empty answer passes only a rule that names none.
	 */
	passes(categories: readonly string[]): boolean;
}

/** A categorical output's config, read: PostHog's `CategoricalOutputConfig`. */
export interface CategoricalOutputConfig {
	options: CategoricalOption[];
	selection_mode: "single" | "multiple";
	allows_na: boolean;
	passing_rule: CategoricalPassingRule | null;
	/**
	 * An answer's categories, checked: a list of keys, or one key for a single
	 * selection. One that is no list of strings is an `EvaluationConfigError`;
	 * a wrong count, an unknown key or a key twice is an
	 * `InvalidEvaluationCategories`, the answer's fault.
	 */
	validateResult(value: unknown): string[];
}

export function categoricalOutputConfig(raw: unknown): CategoricalOutputConfig {
	const values = readModel(CATEGORICAL_OUTPUT_CONFIG, raw);
	const options = values.options as CategoricalOption[];
	const selectionMode = values.selection_mode as "single" | "multiple";
	const rule = values.passing_rule as { categories: string[] } | null;
	const keys = new Set(options.map((option) => option.key));
	return {
		options,
		selection_mode: selectionMode,
		allows_na: values.allows_na as boolean,
		passing_rule: rule && {
			categories: rule.categories,
			passes: (categories) => {
				if (categories.length === 0) return rule.categories.length === 0;
				return categories.every((category) => rule.categories.includes(category));
			},
		},
		validateResult: (value) => {
			const answer = selectionMode === "single" && typeof value === "string" ? [value] : value;
			if (!Array.isArray(answer) || !answer.every((item) => typeof item === "string"))
				throw new EvaluationConfigError(
					"Return category keys as a list, or one category key for single selection",
				);
			const categories = answer as string[];
			if (selectionMode === "single" && categories.length !== 1)
				throw new InvalidEvaluationCategories("Single selection must return exactly one category");
			if (!categories.every((category) => keys.has(category)))
				throw new InvalidEvaluationCategories("Return only configured category keys");
			if (new Set(categories).size !== categories.length)
				throw new InvalidEvaluationCategories("Return each category only once");
			return [...categories];
		},
	};
}

/** A boolean output's config, read: PostHog's `BooleanOutputConfig`. */
export interface BooleanOutputConfig {
	allows_na: boolean;
	/** Whether a true result is the failing one, as a detector's is. */
	true_is_failure: boolean;
}

export function booleanOutputConfig(raw: unknown): BooleanOutputConfig {
	const values = readModel(BOOLEAN_OUTPUT_CONFIG, raw);
	return {
		allows_na: values.allows_na as boolean,
		true_is_failure: values.true_is_failure as boolean,
	};
}
