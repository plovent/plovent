/**
 * The LLM judge: an evaluation's criteria and a generation put to a model,
 * and the model's answer read as a verdict, a score or categories. A port of
 * PostHog's judge (posthog/temporal/ai_observability/evaluation_llm_judge.py
 * at 019dfc5109):
 *
 * - **The answers a judge may give**, PostHog's six pydantic models, as
 *   response formats: each one's JSON Schema exactly as pydantic writes it,
 *   and its reading of a reply, which accepts and refuses what pydantic
 *   does — a bool is not a number, a score must be finite, an N/A outcome is
 *   normalized because Anthropic does not hold a model to an enum.
 * - **The prompts**: the system prompt with the instructions for each output
 *   type, and the user prompt built from a generation (`Input: …`,
 *   `Tools available: …`, `Output: …`), held to 150,000 characters by
 *   numbering its lines, sampling them evenly and then cutting. A generation
 *   whose trace errored is not judged at all.
 * - **One call to the judge's model** (`callLlmJudge`, which the trace and
 *   session judges share): the model and key resolved (`resolution.ts`),
 *   the request made through the model client, and every failure handled as
 *   PostHog handles it — the user's errors on their own key turn the
 *   evaluation off (the key refused, without access, out of quota or still
 *   rate limited, the model gone or not a chat model); a request the model
 *   cannot answer is a skipped run (too long, cut off, unreadable, refused);
 *   anything a retry may fix is thrown for the queue to try again, a rate
 *   limit with its `Retry-After`.
 * - **The result**, shaped as PostHog shapes it: categories and a score
 *   checked against the evaluation's config, a score's bounds, applicability
 *   where N/A is allowed.
 *
 * PostHog's System One judgments map onto Clef, Cloudflare's decision models
 * on Workers AI, as PostHog maps them: a boolean is one yes/no question, a
 * single category a choice and several a yes/no question each, a score ten
 * levels between the bounds, N/A one more question; no reasoning, and a
 * verdict's probability kept.
 *
 * Where Plovent differs by design:
 * - Workers AI and AI Gateway's catalogue take no key: they are the
 *   deployment's own. A model there not found or not permitted is the user's
 *   to fix, as on their own key, and turns the evaluation off; Workers AI's
 *   daily free allocation used up skips the run instead, as it renews the
 *   next day. Their other failures are the deployment's, as PostHog's own
 *   key's are: thrown, a refusal no retry fixes too.
 * - Every result after the model is resolved says how the call was paid
 *   (`key_type`: `byok`, `workers_ai` or `ai_gateway`), and a Workers AI
 *   call that ran carries its cost from Cloudflare's price list.
 * - Clef's choice takes 2 to 255 options where System One's takes 1 to 255:
 *   a single selection of one option has only one answer, so it is not
 *   asked — only whether the criteria apply, where N/A is allowed, and with
 *   nothing to ask, no call is made and no model is named. Clef takes at
 *   most 64 questions, so a multiple selection with more categories than
 *   that is skipped, as PostHog skips a System One score without a range.
 * - PostHog's System One feature flag, its blocked endpoints and its HTTP
 *   transport have no counterpart: Clef is reached through the `AI`
 *   binding.
 */

import {
	categoricalOutputConfig,
	EvaluationConfigError,
	NumericScoreOutOfBounds,
	numericOutputConfig,
} from "./configs.ts";
import {
	getEvaluationErrorSpec,
	requireUserErrorSpec,
	terminalUserErrorResult,
	truncateErrorDetail,
} from "./errors.ts";
import { extractEventIo, extractEventTools } from "./eventio.ts";
import {
	extractTextFromMessages,
	formatToolDefinitions,
	pythonGet,
	pythonTruthy,
} from "./messages.ts";
import {
	CLEF_MAX_QUESTIONS,
	choiceQuestion,
	evaluateClef,
	isClefModel,
	MAX_SCORE_LEVELS,
	noulQuestion,
	type Question,
	scoreQuestion,
	type SystemOneResult,
} from "./models/clef.ts";
import { complete } from "./models/client.ts";
import {
	AuthenticationError,
	ContextWindowExceededError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConnectionError,
	providerErrorDetail,
	ProviderHttpError,
	ProviderRequestRejectedError,
	QuotaExceededError,
	RateLimitError,
	RetryableRateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
} from "./models/errors.ts";
import type { ChatResponse, ResponseFormat, Usage } from "./models/types.ts";
import { workersAiCost } from "./models/workers-ai.ts";
import { pythonFloat, pythonJsonDumps, pythonStr } from "./python.ts";
import {
	isByok,
	isKeylessProvider,
	ModelResolutionError,
	type ResolutionContext,
	type ResolvedModel,
	resolveModel,
	type RunErrorDetails,
} from "./resolution.ts";
import { buildSkippedEvaluationResult } from "./results.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type { RunnerKit } from "./runners.ts";
import { addLineNumbers, pythonLen, pythonSlice, reduceByUniformSampling } from "./textsampling.ts";
import type { EvaluationResult, GenerationEvent, StoredEvaluation } from "./types.ts";

/** How long the user prompt may be, in characters as Python counts them: the trace judge's cap too. */
export const JUDGE_EVENT_MAX_CHARS = 150_000;

/** Client errors a retry can fix, kept on the retry path as a 5xx is; 499 is a cancellation. */
const RETRYABLE_CLIENT_ERROR_STATUSES: ReadonlySet<number> = new Set([408, 409, 429, 499]);

// ---- Reading a reply, as pydantic validates one ------------------------------

/** One thing pydantic reports of a reply: where, and what. */
interface Issue {
	loc: string;
	message: string;
}

/** A field's value refused: why, and where inside it for a list's items, each of them. */
class FieldIssue extends Error {
	readonly issues: readonly { at: string; message: string }[];
	constructor(message: string, issues: readonly { at: string; message: string }[] = []) {
		super(message);
		this.issues = issues.length > 0 ? issues : [{ at: "", message }];
	}
}

/** pydantic's report, without its links: `1 validation error for X`, then each field and why. */
function validationError(model: string, issues: readonly Issue[]): StructuredOutputParseError {
	const lines = [`${issues.length} validation error${issues.length === 1 ? "" : "s"} for ${model}`];
	for (const issue of issues) {
		if (issue.loc) lines.push(issue.loc);
		lines.push(`  ${issue.message}`);
	}
	return new StructuredOutputParseError(lines.join("\n"));
}

type FieldCheck = (value: unknown) => unknown;

/**
 * A reply's object checked field by field, in the model's order, every
 * failure reported as pydantic reports them all; keys the model does not
 * declare are left out, pydantic's default.
 */
function validateModel(
	model: string,
	value: unknown,
	fields: readonly (readonly [string, FieldCheck])[],
): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw validationError(model, [{ loc: "", message: "Input should be an object" }]);
	const given = value as Record<string, unknown>;
	const issues: Issue[] = [];
	const values: Record<string, unknown> = {};
	for (const [name, check] of fields) {
		// A value JSON cannot hold is no value.
		if (!Object.hasOwn(given, name) || given[name] === undefined) {
			issues.push({ loc: name, message: "Field required" });
			continue;
		}
		try {
			values[name] = check(given[name]);
		} catch (error) {
			if (!(error instanceof FieldIssue)) throw error;
			for (const { at, message } of error.issues) issues.push({ loc: `${name}${at}`, message });
		}
	}
	if (issues.length > 0) throw validationError(model, issues);
	return values;
}

/** A `str` field: a string, and nothing JSON can hold is coerced into one. */
function str(value: unknown): string {
	if (typeof value !== "string") throw new FieldIssue("Input should be a valid string");
	return value;
}

const TRUE_WORDS: ReadonlySet<string> = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_WORDS: ReadonlySet<string> = new Set(["0", "off", "f", "false", "n", "no"]);

/**
 * A lax `bool` field: true and false, 0 and 1, and the words pydantic reads
 * as one, in any case but not trimmed. A whole number past 1 is a bool it
 * cannot read, anything else no bool at all.
 */
function laxBool(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (value === 0 || value === 1) return value === 1;
		throw new FieldIssue(
			Number.isInteger(value)
				? "Input should be a valid boolean, unable to interpret input"
				: "Input should be a valid boolean",
		);
	}
	if (typeof value === "string") {
		const word = value.toLowerCase();
		if (TRUE_WORDS.has(word)) return true;
		if (FALSE_WORDS.has(word)) return false;
		throw new FieldIssue("Input should be a valid boolean, unable to interpret input");
	}
	throw new FieldIssue("Input should be a valid boolean");
}

/** A `float` field with `strict=True, allow_inf_nan=False`: a finite number, and not a bool or a string. */
function finiteFloat(value: unknown): number {
	if (typeof value !== "number") throw new FieldIssue("Input should be a valid number");
	if (!Number.isFinite(value)) throw new FieldIssue("Input should be a finite number");
	return value;
}

/** A `list[str]` field: every item that is not a string reported, as pydantic reports each. */
function strList(value: unknown): string[] {
	if (!Array.isArray(value)) throw new FieldIssue("Input should be a valid array");
	const items: unknown[] = value;
	const refused = items.flatMap((item, index) =>
		typeof item === "string"
			? []
			: [{ at: `.${index}`, message: "Input should be a valid string" }],
	);
	if (refused.length > 0) throw new FieldIssue("Input should be a valid string", refused);
	return items as string[];
}

/** `X | None`, still required: null is a value. */
const orNull =
	(check: FieldCheck): FieldCheck =>
	(value) =>
		value === null ? null : check(value);

/** What Python's `str.strip()` strips (`str.isspace()`). */
const PYTHON_SPACE: ReadonlySet<number> = new Set([
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
	0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
	0x205f, 0x3000,
]);

/**
 * A string without the given characters at either end, Python's `strip`.
 * Scanned rather than matched, so a long run inside a reply costs nothing;
 * every character stripped is one UTF-16 unit.
 */
function stripOf(text: string, strip: ReadonlySet<number>): string {
	let start = 0;
	let end = text.length;
	while (start < end && strip.has(text.charCodeAt(start))) start++;
	while (end > start && strip.has(text.charCodeAt(end - 1))) end--;
	return text.slice(start, end);
}

const DOT: ReadonlySet<number> = new Set([0x2e]);

const OUTCOMES = ["pass", "fail", "not_applicable"] as const;
export type Outcome = (typeof OUTCOMES)[number];

const OUTCOME_ALIASES: Readonly<Record<string, Outcome>> = {
	"n/a": "not_applicable",
	na: "not_applicable",
	notapplicable: "not_applicable",
};

/**
 * PostHog's `_normalize_outcome`: an outcome spelled loosely read as one of
 * the three — trimmed, its dots dropped from the ends, lowercased, hyphens
 * and spaces made underscores, "N/A" and its kind made `not_applicable`.
 * Anything not a string is left for the check to refuse.
 */
export function normalizeOutcome(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const cleaned = stripOf(stripOf(value, PYTHON_SPACE), DOT)
		.toLowerCase()
		.replaceAll("-", "_")
		.replaceAll(" ", "_");
	return Object.hasOwn(OUTCOME_ALIASES, cleaned) ? OUTCOME_ALIASES[cleaned] : cleaned;
}

function outcome(value: unknown): Outcome {
	const normalized = normalizeOutcome(value);
	const found = OUTCOMES.find((candidate) => candidate === normalized);
	if (found === undefined)
		throw new FieldIssue("Input should be 'pass', 'fail' or 'not_applicable'");
	return found;
}

// ---- The six answers ---------------------------------------------------------

/** What every answer a judge gives has: PostHog's models share `reasoning`. */
abstract class JudgeAnswer {
	readonly reasoning: string;
	constructor(reasoning: string) {
		this.reasoning = reasoning;
	}
}

/** PostHog's `BooleanEvalResult`: a verdict. */
export interface BooleanEvalResult {
	readonly reasoning: string;
	readonly verdict: boolean;
}

class BooleanAnswer extends JudgeAnswer implements BooleanEvalResult {
	readonly verdict: boolean;
	constructor(reasoning: string, verdict: boolean) {
		super(reasoning);
		this.verdict = verdict;
	}
}

/**
 * PostHog's `BooleanWithNAEvalResult`: one outcome rather than a verdict
 * beside an `applicable` flag, as no provider's JSON Schema can say a verdict
 * is required when the criteria apply. The verdict and the applicability
 * follow from it.
 */
export interface BooleanWithNAEvalResult {
	readonly reasoning: string;
	readonly outcome: Outcome;
	readonly applicable: boolean;
	readonly verdict: boolean | null;
}

class BooleanWithNAAnswer extends JudgeAnswer implements BooleanWithNAEvalResult {
	readonly outcome: Outcome;
	constructor(reasoning: string, answered: Outcome) {
		super(reasoning);
		this.outcome = answered;
	}
	get applicable(): boolean {
		return this.outcome !== "not_applicable";
	}
	get verdict(): boolean | null {
		return this.outcome === "not_applicable" ? null : this.outcome === "pass";
	}
}

/** PostHog's `NumericEvalResult`: a finite score. */
export interface NumericEvalResult {
	readonly reasoning: string;
	readonly score: number;
}

class NumericAnswer extends JudgeAnswer implements NumericEvalResult {
	readonly score: number;
	constructor(reasoning: string, score: number) {
		super(reasoning);
		this.score = score;
	}
}

/** PostHog's `NumericWithNAEvalResult`: a finite score, or null where the criteria do not apply. */
export interface NumericWithNAEvalResult {
	readonly reasoning: string;
	readonly score: number | null;
	readonly applicable: boolean;
}

class NumericWithNAAnswer extends JudgeAnswer implements NumericWithNAEvalResult {
	readonly score: number | null;
	constructor(reasoning: string, score: number | null) {
		super(reasoning);
		this.score = score;
	}
	get applicable(): boolean {
		return this.score !== null;
	}
}

/** PostHog's `CategoricalEvalResult`: category keys. */
export interface CategoricalEvalResult {
	readonly reasoning: string;
	readonly categories: string[];
}

class CategoricalAnswer extends JudgeAnswer implements CategoricalEvalResult {
	readonly categories: string[];
	constructor(reasoning: string, categories: string[]) {
		super(reasoning);
		this.categories = categories;
	}
}

/** PostHog's `CategoricalWithNAEvalResult`: category keys, or null where the criteria do not apply. */
export interface CategoricalWithNAEvalResult {
	readonly reasoning: string;
	readonly categories: string[] | null;
}

class CategoricalWithNAAnswer extends JudgeAnswer implements CategoricalWithNAEvalResult {
	readonly categories: string[] | null;
	constructor(reasoning: string, categories: string[] | null) {
		super(reasoning);
		this.categories = categories;
	}
}

// Each format's schema is what pydantic 2.12 writes for PostHog's model
// (`model_json_schema()`, its docstring the description), in its key order.

const REASONING_SCHEMA = { title: "Reasoning", type: "string" };

export const BooleanEvalResult: ResponseFormat<BooleanEvalResult> = {
	name: "BooleanEvalResult",
	schema: {
		description: "Structured output for boolean evaluation results",
		properties: {
			reasoning: REASONING_SCHEMA,
			verdict: { title: "Verdict", type: "boolean" },
		},
		required: ["reasoning", "verdict"],
		title: "BooleanEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("BooleanEvalResult", value, [
			["reasoning", str],
			["verdict", laxBool],
		]);
		return new BooleanAnswer(fields.reasoning as string, fields.verdict as boolean);
	},
};

export const BooleanWithNAEvalResult: ResponseFormat<BooleanWithNAEvalResult> = {
	name: "BooleanWithNAEvalResult",
	schema: {
		description:
			'Structured output for boolean evaluation results that allow N/A.\n\nOne enum rather than an `applicable` flag beside a nullable `verdict`, because no provider\'s\nJSON Schema subset expresses "verdict is required when applicable is true", so the two-field\nshape let a model return a combination a validator here then rejected. Anthropic does not\nenforce the enum, which is what `_normalize_outcome` is for.',
		properties: {
			reasoning: REASONING_SCHEMA,
			outcome: { enum: [...OUTCOMES], title: "Outcome", type: "string" },
		},
		required: ["reasoning", "outcome"],
		title: "BooleanWithNAEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("BooleanWithNAEvalResult", value, [
			["reasoning", str],
			["outcome", outcome],
		]);
		return new BooleanWithNAAnswer(fields.reasoning as string, fields.outcome as Outcome);
	},
};

export const NumericEvalResult: ResponseFormat<NumericEvalResult> = {
	name: "NumericEvalResult",
	schema: {
		properties: {
			reasoning: REASONING_SCHEMA,
			score: { title: "Score", type: "number" },
		},
		required: ["reasoning", "score"],
		title: "NumericEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("NumericEvalResult", value, [
			["reasoning", str],
			["score", finiteFloat],
		]);
		return new NumericAnswer(fields.reasoning as string, fields.score as number);
	},
};

export const NumericWithNAEvalResult: ResponseFormat<NumericWithNAEvalResult> = {
	name: "NumericWithNAEvalResult",
	schema: {
		properties: {
			reasoning: REASONING_SCHEMA,
			score: { anyOf: [{ type: "number" }, { type: "null" }], title: "Score" },
		},
		required: ["reasoning", "score"],
		title: "NumericWithNAEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("NumericWithNAEvalResult", value, [
			["reasoning", str],
			["score", orNull(finiteFloat)],
		]);
		return new NumericWithNAAnswer(fields.reasoning as string, fields.score as number | null);
	},
};

export const CategoricalEvalResult: ResponseFormat<CategoricalEvalResult> = {
	name: "CategoricalEvalResult",
	schema: {
		properties: {
			reasoning: REASONING_SCHEMA,
			categories: { items: { type: "string" }, title: "Categories", type: "array" },
		},
		required: ["reasoning", "categories"],
		title: "CategoricalEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("CategoricalEvalResult", value, [
			["reasoning", str],
			["categories", strList],
		]);
		return new CategoricalAnswer(fields.reasoning as string, fields.categories as string[]);
	},
};

export const CategoricalWithNAEvalResult: ResponseFormat<CategoricalWithNAEvalResult> = {
	name: "CategoricalWithNAEvalResult",
	schema: {
		properties: {
			reasoning: REASONING_SCHEMA,
			categories: {
				anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }],
				title: "Categories",
			},
		},
		required: ["reasoning", "categories"],
		title: "CategoricalWithNAEvalResult",
		type: "object",
	},
	parse(value) {
		const fields = validateModel("CategoricalWithNAEvalResult", value, [
			["reasoning", str],
			["categories", orNull(strList)],
		]);
		return new CategoricalWithNAAnswer(
			fields.reasoning as string,
			fields.categories as string[] | null,
		);
	},
};

/** Any of the six answers. */
export type JudgeAnswerFormat =
	| typeof BooleanEvalResult
	| typeof BooleanWithNAEvalResult
	| typeof NumericEvalResult
	| typeof NumericWithNAEvalResult
	| typeof CategoricalEvalResult
	| typeof CategoricalWithNAEvalResult;

// ---- The prompts ---------------------------------------------------------------

/** PostHog's `OutputTypeConfig`: the answer an output type asks for, and how it is asked. */
export interface OutputTypeConfig {
	responseFormat: JudgeAnswerFormat;
	instructions: string;
}

export interface OutputTypeOptions {
	/** `boolean` where it is not given, or not one of the three. */
	outputType?: string | null;
	outputConfig?: Record<string, unknown> | null;
}

const BOOLEAN_WITH_NA_INSTRUCTIONS = `First, determine if this evaluation criteria is applicable to the given input/output. If the criteria doesn't apply to this case mark it as not applicable.

Note: If the criteria above instructs you to return "N/A", "not applicable", or similar, return an outcome of "not_applicable".

Return:
- reasoning: a brief explanation (1 sentence)
- outcome: "pass" if the generation meets the criteria, "fail" if it does not, "not_applicable" if the criteria doesn't apply to this input/output`;

/**
 * The answer an output type asks of the judge, and the instructions that
 * ask for it (`get_output_type_config`). A numeric config's bounds and step
 * are floats, written as Python writes them ("at least 0.0"); a categorical
 * config's options as `json.dumps` writes them. A config that does not
 * validate throws its `EvaluationConfigError`, as PostHog's raises.
 */
export function getOutputTypeConfig(
	allowsNa: boolean,
	options: OutputTypeOptions = {},
): OutputTypeConfig {
	const outputConfig = options.outputConfig ?? {};
	if (options.outputType === "categorical") {
		const config = categoricalOutputConfig(outputConfig);
		const listed = pythonJsonDumps(config.options.map(({ key, label }) => ({ key, label })));
		const count =
			config.selection_mode === "single"
				? "exactly one category key"
				: "zero or more distinct category keys";
		let instructions = `Provide a brief reasoning (1 sentence) and categories containing ${count} from these options: ${listed}. Return keys, not display labels.`;
		if (allowsNa) instructions += " Return categories=null when the criteria does not apply.";
		if (config.selection_mode === "multiple")
			instructions += " An empty list means no categories apply.";
		return {
			responseFormat: allowsNa ? CategoricalWithNAEvalResult : CategoricalEvalResult,
			instructions,
		};
	}
	if (options.outputType === "numeric") {
		const config = numericOutputConfig(outputConfig);
		let instructions = "Provide a brief reasoning (1 sentence) and a finite numeric score.";
		if (config.min !== null)
			instructions += ` The score must be at least ${pythonFloat(config.min)}.`;
		if (config.max !== null)
			instructions += ` The score must be at most ${pythonFloat(config.max)}.`;
		if (config.step !== null)
			instructions += ` Suggested score increment: ${pythonFloat(config.step)}; do not round an otherwise valid score.`;
		if (allowsNa) instructions += " Return score=null when the criteria does not apply.";
		return {
			responseFormat: allowsNa ? NumericWithNAEvalResult : NumericEvalResult,
			instructions,
		};
	}
	if (allowsNa)
		return { responseFormat: BooleanWithNAEvalResult, instructions: BOOLEAN_WITH_NA_INSTRUCTIONS };
	return {
		responseFormat: BooleanEvalResult,
		instructions: "Provide a brief reasoning (1 sentence) and a boolean verdict (true/false).",
	};
}

/** The judge's system prompt (`build_system_prompt`): its role, the evaluation's criteria, then the output type's instructions. */
export function buildSystemPrompt(
	prompt: string,
	allowsNa: boolean,
	options: OutputTypeOptions = {},
): string {
	const config = getOutputTypeConfig(allowsNa, options);
	return `You are an evaluator. Evaluate the following generation according to this criteria:

${prompt}

${config.instructions}`;
}

// ---- What a run that is not judged answers ---------------------------------------

/** Who paid for a call, and with which key. */
interface Payer {
	isByok: boolean;
	keyId: string | null;
}

/**
 * A generation whose trace errored has no output worth grading
 * (`_build_errored_trace_result`): skipped with no call, so no model is
 * named and nothing is attributed to a call that never ran.
 */
function erroredTraceResult(allowsNa: boolean, outputType: string): EvaluationResult {
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: "Source trace errored before producing output; evaluation skipped.",
			skipReason: "trace_errored",
		}),
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		is_byok: false,
		key_id: null,
	};
}

/** A prompt longer than the model's context window (`_build_context_window_skip_result`): this run, not the evaluation. */
function contextWindowSkipResult(
	allowsNa: boolean,
	payer: Payer,
	outputType: string,
): EvaluationResult {
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: "Evaluation input exceeded the model's context window; evaluation skipped.",
			skipReason: "context_window_exceeded",
		}),
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		is_byok: payer.isByok,
		key_id: payer.keyId,
	};
}

/**
 * A reply cut off at the model's output limit (`_build_output_limit_skip_result`):
 * the model ran and the call was billed, so it is named, but the failure came
 * as an error, which carries no token counts.
 */
function outputLimitSkipResult(
	allowsNa: boolean,
	payer: Payer & { provider: string; model: string },
	outputType: string,
): EvaluationResult {
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: "Evaluation model hit its output limit before it finished; evaluation skipped.",
			skipReason: "output_limit_exceeded",
		}),
		is_byok: payer.isByok,
		key_id: payer.keyId,
		model: payer.model,
		provider: payer.provider,
	};
}

/**
 * A reply that does not match the asked schema (`_build_unparsable_response_skip_result`):
 * the model ran and is named; its tokens are known only where the reply
 * arrived, not where the failure came as an error.
 */
function unparsableResponseSkipResult(
	allowsNa: boolean,
	payer: Payer & { provider: string; model: string; usage: Usage | null },
	outputType: string,
): EvaluationResult {
	const { usage } = payer;
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: "Evaluation model returned an unreadable response; evaluation skipped.",
			skipReason: "unparsable_response",
		}),
		input_tokens: usage ? usage.input_tokens : 0,
		output_tokens: usage ? usage.output_tokens : 0,
		total_tokens: usage ? usage.total_tokens : 0,
		is_byok: payer.isByok,
		key_id: payer.keyId,
		model: payer.model,
		provider: payer.provider,
	};
}

/**
 * The 4xx status of a provider's refusal no retry can fix, or null
 * (`_rejected_request_status`): a timeout, a conflict, a rate limit and a
 * cancellation are on the retry path.
 */
export function rejectedRequestStatus(error: unknown): number | null {
	if (!(error instanceof ProviderHttpError)) return null;
	const { status } = error;
	if (!Number.isInteger(status)) return null;
	return status >= 400 && status < 500 && !RETRYABLE_CLIENT_ERROR_STATUSES.has(status)
		? status
		: null;
}

/**
 * A provider's refusal with no class of its own (`_build_rejected_request_skip_result`):
 * a bad input and a bad configuration look alike here, so the run is skipped
 * and the evaluation left alone, the provider's own words in the reasoning,
 * as nothing else says why it refused.
 */
function rejectedRequestSkipResult(
	allowsNa: boolean,
	payer: Payer & { status: number; error: unknown },
	outputType: string,
): EvaluationResult {
	let reasoning = `The model provider rejected the evaluation request with status ${payer.status}, so this run was skipped. Check the model and provider settings if this keeps happening.`;
	const said =
		providerErrorDetail(payer.error) ||
		(payer.error instanceof Error ? payer.error.message : String(payer.error));
	const detail = truncateErrorDetail(said);
	if (detail) reasoning = `${reasoning} Provider message: ${detail}`;
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning,
			skipReason: "request_rejected",
		}),
		is_byok: payer.isByok,
		key_id: payer.keyId,
	};
}

/**
 * Workers AI's daily free allocation used up (its error 3036): this run is
 * skipped rather than the evaluation turned off, as the allocation renews.
 */
function quotaSkipResult(allowsNa: boolean, payer: Payer, outputType: string): EvaluationResult {
	return {
		...buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning:
				"The Cloudflare account has used its daily free Workers AI allocation, so this run was skipped. The allocation renews daily; the Workers Paid plan lifts the limit.",
			skipReason: "quota_error",
		}),
		is_byok: payer.isByok,
		key_id: payer.keyId,
	};
}

/**
 * The user's error a failed resolution is, from its details
 * (`terminal_user_error_result_from_application_error`): its key makes it
 * the user's own, so a model not found on their key is theirs to fix. Null
 * for an error that is not the user's, or carries no details.
 */
export function terminalUserErrorResultFromApplicationError(
	error: unknown,
	options: {
		allowsNa: boolean;
		outputType?: string;
		provider?: string | null;
		model?: string | null;
		keyId?: string | null;
		isByok?: boolean;
	},
): EvaluationResult | null {
	if (!(error instanceof NonRetryableRunError)) return null;
	const details: Partial<RunErrorDetails> =
		error instanceof ModelResolutionError
			? error.details
			: error.errorType
				? { error_type: error.errorType }
				: {};
	const detailKeyId = details.key_id;
	const resolvedIsByok = (options.isByok ?? false) || Boolean(detailKeyId);
	const spec = getEvaluationErrorSpec(details.error_type ? String(details.error_type) : null, {
		isByok: resolvedIsByok,
	});
	if (spec === null || spec.owner !== "user") return null;
	return terminalUserErrorResult({
		spec,
		message: error.message,
		allowsNa: options.allowsNa,
		outputType: options.outputType ?? "boolean",
		provider: details.provider ? String(details.provider) : (options.provider ?? null),
		model: details.model ? String(details.model) : (options.model ?? null),
		keyId: detailKeyId ? String(detailKeyId) : (options.keyId ?? null),
		isByok: resolvedIsByok,
	});
}

// ---- Clef, for PostHog's System One ----------------------------------------------

/**
 * A score of PostHog's ten System One levels, `index` of them from `minimum`
 * toward `maximum` (`_system_one_numeric_score`); an index between levels
 * lands between them. Bounds so large that their product would overflow are
 * weighted first.
 */
export function systemOneNumericScore(minimum: number, maximum: number, index: number): number {
	const lastIndex = MAX_SCORE_LEVELS - 1;
	if (index === 0) return minimum;
	if (index === lastIndex) return maximum;
	const score = (minimum * (lastIndex - index) + maximum * index) / lastIndex;
	if (Number.isFinite(score)) return score;
	const weight = index / lastIndex;
	return minimum * (1 - weight) + maximum * weight;
}

const APPLICABILITY_INSTRUCTIONS =
	"Do these evaluation criteria apply to this input? Answer true when the criteria can be evaluated, even if they are not met. Answer false only when they are not relevant.\n\n";

/** What is asked of Clef for an evaluation, and what its answers are read against. */
interface ClefAsk {
	questions: Record<string, Question>;
	/** A numeric evaluation's ten levels, lowest first. */
	levels: number[] | null;
	/** A single selection of one option: its one answer, which is not asked. */
	onlyOption: string | null;
}

/**
 * The questions PostHog's System One mapping asks for an evaluation: a
 * boolean is one yes/no question, a single selection one choice and a
 * multiple selection a yes/no question a category, a numeric score ten
 * levels from `min` to `max`, and N/A one more yes/no question. A skip where
 * the evaluation cannot be asked: a numeric one without a range, or more
 * questions than Clef takes.
 */
function clefAsk(
	prompt: string,
	outputType: string,
	outputConfig: Record<string, unknown>,
	allowsNa: boolean,
): ClefAsk | { skip: EvaluationResult } {
	let instructions = prompt;
	const questions: Record<string, Question> = {};
	let levels: number[] | null = null;
	let onlyOption: string | null = null;
	if (outputType === "numeric") {
		const config = numericOutputConfig(outputConfig);
		if (config.min === null || config.max === null || config.min >= config.max)
			return {
				skip: buildSkippedEvaluationResult({
					outputType,
					allowsNa,
					reasoning: "Clef numeric evaluations require a minimum score below the maximum score.",
					skipReason: "request_rejected",
				}),
			};
		const { min, max } = config;
		levels = Array.from({ length: MAX_SCORE_LEVELS }, (_, index) =>
			systemOneNumericScore(min, max, index),
		);
		if (config.step !== null)
			instructions += `\nSuggested score increment: ${pythonFloat(config.step)}; do not round an otherwise valid score.`;
		questions.score = scoreQuestion({
			instructions,
			criteria: levels.map(
				(value) => `The score according to the evaluation criteria is ${pythonFloat(value)}.`,
			),
		});
	} else if (outputType === "categorical") {
		const config = categoricalOutputConfig(outputConfig);
		if (config.selection_mode === "single") {
			const [first] = config.options;
			// A choice of one has one answer: Clef's choice takes two options or more, and needs none here.
			if (config.options.length === 1 && first) onlyOption = first.key;
			else
				questions.category = choiceQuestion({
					instructions,
					criteria: Object.fromEntries(config.options.map(({ key, label }) => [key, label])),
				});
		} else {
			config.options.forEach(({ label }, index) => {
				questions[`category_${index}`] = noulQuestion({
					instructions,
					criteria_true: `Matches category: ${label}`,
					criteria_false: `Does not match category: ${label}`,
				});
			});
		}
	} else {
		questions.verdict = noulQuestion({ instructions });
	}
	if (allowsNa)
		questions.applicable = noulQuestion({
			instructions: APPLICABILITY_INSTRUCTIONS + instructions,
		});
	if (Object.keys(questions).length > CLEF_MAX_QUESTIONS)
		return {
			skip: buildSkippedEvaluationResult({
				outputType,
				allowsNa,
				reasoning: `Clef answers at most ${CLEF_MAX_QUESTIONS} questions a request, one for each category of a multiple selection and one more where N/A is allowed, so this evaluation has too many categories for it.`,
				skipReason: "request_rejected",
			}),
		};
	return { questions, levels, onlyOption };
}

/**
 * Clef's answers read as PostHog reads System One's: applicability at a
 * probability of 0.5 or more, a score between the levels, a choice's
 * option, a category a yes at 0.5 or more, a verdict at 0.5 or more with
 * its probability kept. No reasoning: Clef gives none. An answer of the
 * wrong kind is an unreadable reply.
 */
function readClefAnswers(
	asked: ClefAsk,
	result: SystemOneResult,
	outputType: string,
	outputConfig: Record<string, unknown>,
	allowsNa: boolean,
): { parsed: JudgeAnswer; probability: number | null } {
	let applicable = true;
	if (allowsNa) {
		const answer = result.answers.applicable;
		if (answer?.type !== "noul")
			throw new StructuredOutputParseError(
				"The endpoint returned an invalid applicability answer.",
			);
		applicable = answer.probability >= 0.5;
	}
	const { levels } = asked;
	if (levels !== null) {
		const answer = result.answers.score;
		if (answer?.type !== "score")
			throw new StructuredOutputParseError("The endpoint returned an invalid score answer.");
		const score = systemOneNumericScore(levels[0] ?? 0, levels.at(-1) ?? 0, answer.score);
		return {
			parsed: allowsNa
				? new NumericWithNAAnswer("", applicable ? score : null)
				: new NumericAnswer("", score),
			probability: null,
		};
	}
	if (outputType === "categorical") {
		const config = categoricalOutputConfig(outputConfig);
		const categories: string[] = [];
		if (asked.onlyOption !== null) categories.push(asked.onlyOption);
		else if (config.selection_mode === "single") {
			const answer = result.answers.category;
			if (answer?.type !== "choice")
				throw new StructuredOutputParseError("The endpoint returned an invalid category answer.");
			categories.push(answer.choice);
		} else {
			config.options.forEach(({ key }, index) => {
				const answer = result.answers[`category_${index}`];
				if (answer?.type !== "noul")
					throw new StructuredOutputParseError("The endpoint returned an invalid category answer.");
				if (answer.probability >= 0.5) categories.push(key);
			});
		}
		return {
			parsed: allowsNa
				? new CategoricalWithNAAnswer("", applicable ? categories : null)
				: new CategoricalAnswer("", categories),
			probability: null,
		};
	}
	const answer = result.answers.verdict;
	if (answer?.type !== "noul")
		throw new StructuredOutputParseError("The endpoint returned an invalid verdict answer.");
	const { probability } = answer;
	return {
		parsed: allowsNa
			? new BooleanWithNAAnswer(
					"",
					!applicable ? "not_applicable" : probability >= 0.5 ? "pass" : "fail",
				)
			: new BooleanAnswer("", probability >= 0.5),
		probability,
	};
}

// ---- One call to the judge -------------------------------------------------------

/** What the judge reads of an evaluation, as `call_llm_judge` reads PostHog's evaluation dict. */
export type JudgedEvaluation = Pick<StoredEvaluation, "evaluation_config"> &
	Partial<Pick<StoredEvaluation, "output_type" | "output_config" | "model_configuration">>;

/** One judgment asked: the evaluation, the prompts, and whether N/A is allowed. */
export interface JudgeCall {
	evaluation: JudgedEvaluation;
	systemPrompt: string;
	userPrompt: string;
	allowsNa: boolean;
}

/** What a judgment reads of its run: the project's keys and its active key. */
export type JudgeContext = ResolutionContext;

/** How a judge's call was paid: on a key of the project's, or the deployment's own Workers AI or AI Gateway. */
const keyTypeOf = (resolved: ResolvedModel): "byok" | "workers_ai" | "ai_gateway" =>
	resolved.key !== null ? "byok" : resolved.provider === "ai_gateway" ? "ai_gateway" : "workers_ai";

/** A Workers AI call's cost where its tokens are known: unknown is not zero. */
function withWorkersAiCost(
	result: EvaluationResult,
	provider: string,
	model: string,
	usage: { input_tokens: number | null; output_tokens: number | null } | null,
): EvaluationResult {
	if (provider !== "workers_ai" || usage === null) return result;
	const { input_tokens: input, output_tokens: output } = usage;
	if (input === null || output === null) return result;
	const cost = workersAiCost(model, { input_tokens: input, output_tokens: output });
	return cost === null ? result : { ...result, ...cost };
}

/**
 * One judgment (`call_llm_judge`): the evaluation's model and key resolved,
 * the judge asked, its answer shaped into the result. Shared by the
 * generation, trace and session judges, which differ only in the prompts
 * they ask with. A result is a judgment, a skipped run or the user's error
 * that turns the evaluation off; a throw is for the queue to try again, or,
 * a `NonRetryableRunError`, to drop.
 */
export async function callLlmJudge(
	call: JudgeCall,
	context: JudgeContext,
	kit: RunnerKit,
): Promise<EvaluationResult> {
	const { evaluation, allowsNa } = call;
	const outputType = evaluation.output_type ?? "boolean";
	const outputConfig = evaluation.output_config ?? {};
	let resolved: ResolvedModel;
	try {
		resolved = await resolveModel(evaluation.model_configuration ?? null, context, kit.box);
	} catch (error) {
		const terminal = terminalUserErrorResultFromApplicationError(error, { allowsNa, outputType });
		if (terminal !== null) return terminal;
		throw error;
	}
	const result = await judgeWith(resolved, call, outputType, outputConfig, kit);
	return { ...result, key_type: keyTypeOf(resolved) };
}

/** A judgment once its model is resolved. */
async function judgeWith(
	resolved: ResolvedModel,
	call: JudgeCall,
	outputType: string,
	outputConfig: Record<string, unknown>,
	kit: RunnerKit,
): Promise<EvaluationResult> {
	const { evaluation, allowsNa } = call;
	const { provider, model } = resolved;
	const byok = isByok(resolved);
	const keyId = resolved.key?.id ?? null;
	const payer: Payer = { isByok: byok, keyId };
	const clef = provider === "workers_ai" && isClefModel(model);

	if (clef && outputType !== "boolean" && outputType !== "categorical" && outputType !== "numeric")
		return buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: "Clef supports boolean, categorical, and numeric evaluations.",
			skipReason: "unsupported_output_type",
		});

	const typeConfig = getOutputTypeConfig(allowsNa, { outputType, outputConfig });

	let response: ChatResponse;
	let probability: number | null = null;
	let clefResult: SystemOneResult | null = null;
	try {
		if (clef) {
			const asked = clefAsk(
				pythonStr(evaluation.evaluation_config.prompt),
				outputType,
				outputConfig,
				allowsNa,
			);
			if ("skip" in asked) return asked.skip;
			if (asked.onlyOption !== null && Object.keys(asked.questions).length === 0)
				// One option to choose and no N/A: nothing to ask. No call ran, so no model is named.
				return {
					result_type: "categorical",
					reasoning: "",
					input_tokens: 0,
					output_tokens: 0,
					total_tokens: 0,
					is_byok: byok,
					key_id: keyId,
					allows_na: allowsNa,
					categories: [asked.onlyOption],
				};
			clefResult = await evaluateClef(model, call.userPrompt, asked.questions, kit.transport);
			const read = readClefAnswers(asked, clefResult, outputType, outputConfig, allowsNa);
			probability = read.probability;
			const input = clefResult.input_tokens ?? 0;
			const output = clefResult.output_tokens ?? 0;
			response = {
				content: "",
				model,
				parsed: read.parsed,
				usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
			};
		} else {
			response = await complete(
				{
					provider,
					model,
					system: call.systemPrompt,
					messages: [{ role: "user", content: call.userPrompt }],
					responseFormat: typeConfig.responseFormat,
				},
				resolved.credentials,
				kit.transport,
				resolved.key?.provider ?? null,
			);
		}
	} catch (error) {
		return failedCall(error, resolved, allowsNa, outputType);
	}

	const parsed = response.parsed;
	if (parsed === null)
		return withWorkersAiCost(
			unparsableResponseSkipResult(
				allowsNa,
				{ ...payer, provider, model, usage: response.usage },
				outputType,
			),
			provider,
			model,
			response.usage,
		);
	if (!(parsed instanceof JudgeAnswer))
		throw new TypeError(`Unexpected result type: ${typeof parsed}`);

	const usage = response.usage;
	let result: EvaluationResult = {
		result_type: "boolean",
		reasoning: parsed.reasoning,
		input_tokens: usage ? usage.input_tokens : 0,
		output_tokens: usage ? usage.output_tokens : 0,
		total_tokens: usage ? usage.total_tokens : 0,
		is_byok: byok,
		key_id: keyId,
		allows_na: allowsNa,
		model,
		provider,
	};
	if (clefResult !== null) {
		result.input_tokens = clefResult.input_tokens;
		result.output_tokens = clefResult.output_tokens;
	}
	result = withWorkersAiCost(
		result,
		provider,
		model,
		clefResult ??
			(usage ? { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens } : null),
	);

	if (parsed instanceof CategoricalAnswer || parsed instanceof CategoricalWithNAAnswer) {
		result.result_type = "categorical";
		if (parsed.categories !== null) {
			try {
				result.categories = categoricalOutputConfig(outputConfig).validateResult(parsed.categories);
			} catch (error) {
				if (!(error instanceof EvaluationConfigError)) throw error;
				return {
					...result,
					...buildSkippedEvaluationResult({
						outputType: "categorical",
						allowsNa,
						reasoning: `The judge returned invalid categories: ${error.message}. This run was skipped.`,
						skipReason: "parse_error",
					}),
				};
			}
		}
		if (allowsNa) result.applicable = parsed.categories !== null;
		return result;
	}

	if (parsed instanceof NumericAnswer || parsed instanceof NumericWithNAAnswer) {
		result.result_type = "numeric";
		if (parsed.score !== null) {
			const config = numericOutputConfig(outputConfig);
			try {
				result.score = config.validateScore(parsed.score);
			} catch (error) {
				if (!(error instanceof NumericScoreOutOfBounds)) throw error;
				return {
					...result,
					...buildSkippedEvaluationResult({
						outputType: "numeric",
						allowsNa,
						reasoning: `${parsed.reasoning}\n\nThe judge returned a score outside the configured bounds: ${error.message}. This run was skipped.`,
						skipReason: "score_out_of_bounds",
					}),
				};
			}
			if (config.min !== null) result.score_min = config.min;
			if (config.max !== null) result.score_max = config.max;
		}
		if (parsed instanceof NumericWithNAAnswer) result.applicable = parsed.applicable;
		return result;
	}

	if (parsed instanceof BooleanWithNAAnswer && allowsNa) {
		result.verdict = parsed.verdict;
		result.applicable = parsed.applicable;
	} else if (parsed instanceof BooleanAnswer) {
		result.verdict = parsed.verdict;
	} else {
		throw new TypeError(`Unexpected result type: ${parsed.constructor.name}`);
	}
	if (probability !== null && result.verdict !== null) result.probability = probability;
	return result;
}

/**
 * What a failed call answers, or throws (the `except` clauses of
 * `call_llm_judge`), by the failure's class: a refusal the model cannot get
 * past is a skipped run; the user's error on their key, or their model on
 * the deployment's own, turns the evaluation off; what a retry may fix is
 * thrown for the queue, a rate limit with its `Retry-After`.
 */
function failedCall(
	error: unknown,
	resolved: ResolvedModel,
	allowsNa: boolean,
	outputType: string,
): EvaluationResult {
	const { provider, model } = resolved;
	const byok = isByok(resolved);
	const keyless = isKeylessProvider(provider);
	const keyId = resolved.key?.id ?? null;
	const payer: Payer = { isByok: byok, keyId };
	const terminal = (errorType: string, message: string): EvaluationResult => {
		const result = terminalUserErrorResult({
			// The deployment's own models are the user's to fix as their own key's are.
			spec: requireUserErrorSpec(errorType, { isByok: byok || keyless }),
			message,
			allowsNa,
			outputType,
			provider,
			model,
			keyId,
			isByok: byok,
		});
		// No key, no key state to move.
		if (resolved.key === null) delete result.provider_key_state;
		return result;
	};

	if (error instanceof ProviderRequestRejectedError)
		return buildSkippedEvaluationResult({
			outputType,
			allowsNa,
			reasoning: error.message,
			skipReason: "request_rejected",
		});
	// Thrown with its delay, which the queue waits out before the next attempt.
	if (error instanceof RetryableRateLimitError) throw error;
	if (error instanceof AuthenticationError) {
		if (byok) return terminal("auth_error", "API key is invalid or has been deleted.");
		throw error;
	}
	if (error instanceof ModelPermissionError)
		return terminal(
			"permission_error",
			byok
				? "API key doesn't have access to this model."
				: "This deployment's Cloudflare account doesn't have access to this model.",
		);
	if (error instanceof QuotaExceededError) {
		if (byok) return terminal("quota_error", "API key has exceeded its quota.");
		if (keyless) return quotaSkipResult(allowsNa, payer, outputType);
		throw error;
	}
	if (error instanceof RateLimitError) {
		if (byok) return terminal("rate_limit", "API key is being rate limited.");
		throw error;
	}
	if (error instanceof ModelNotFoundError)
		return terminal("model_not_found", `Model '${model}' not found.`);
	if (error instanceof UnsupportedModelError)
		return terminal(
			"model_not_supported",
			`Model '${model}' does not support chat completions. Choose a chat model.`,
		);
	// A reply that does not fit the schema is the model's, not a defect to retry.
	if (error instanceof StructuredOutputParseError)
		return unparsableResponseSkipResult(
			allowsNa,
			{ ...payer, provider, model, usage: null },
			outputType,
		);
	// No retry makes an over-long prompt fit.
	if (error instanceof ContextWindowExceededError)
		return contextWindowSkipResult(allowsNa, payer, outputType);
	// The reply was billed; a later backfill can ask again rather than an automatic retry.
	if (error instanceof OutputTokenLimitError)
		return outputLimitSkipResult(allowsNa, { ...payer, provider, model }, outputType);
	// A reset connection or a timeout: the next attempt usually gets through.
	if (error instanceof ProviderConnectionError) throw error;
	const status = rejectedRequestStatus(error);
	// On the deployment's own models a refusal is the deployment's to look into, as on PostHog's key.
	if (status !== null && byok)
		return rejectedRequestSkipResult(allowsNa, { ...payer, status, error }, outputType);
	throw error;
}

// ---- A generation judged ---------------------------------------------------------

/**
 * Whether the generation's trace recorded an error (`_is_errored_trace`):
 * `$ai_is_error` true, as a bool or as text, which SDKs and capture paths
 * send either way.
 */
function isErroredTrace(properties: Record<string, unknown>): boolean {
	const raw = pythonGet(properties, "$ai_is_error");
	if (typeof raw === "boolean") return raw;
	if (typeof raw === "string") return stripOf(raw, PYTHON_SPACE).toLowerCase() === "true";
	return false;
}

/** What a generation's judgment reads of its evaluation. */
export type JudgedGenerationEvaluation = JudgedEvaluation &
	Pick<StoredEvaluation, "evaluation_type">;

/**
 * One generation judged by an LLM judge evaluation
 * (`_execute_llm_judge_activity`): an evaluation that is not a judge, has
 * no prompt or asks for another output is dropped (`NonRetryableRunError`);
 * a generation whose trace errored is skipped with no call; otherwise the
 * judge reads its input, its tools where it had any, and its output — lines
 * numbered and sampled, then cut, past 150,000 characters — and answers.
 */
export async function executeLlmJudge(
	evaluation: JudgedGenerationEvaluation,
	event: GenerationEvent,
	context: JudgeContext,
	kit: RunnerKit,
): Promise<EvaluationResult> {
	if (evaluation.evaluation_type !== "llm_judge")
		throw new NonRetryableRunError(`Unsupported evaluation type: ${evaluation.evaluation_type}`);
	const prompt = pythonGet(evaluation.evaluation_config, "prompt");
	if (!pythonTruthy(prompt)) throw new NonRetryableRunError("Missing prompt in evaluation_config");
	const outputType = evaluation.output_type ?? "boolean";
	if (outputType !== "boolean" && outputType !== "numeric" && outputType !== "categorical")
		throw new NonRetryableRunError(
			`Unsupported output type: ${outputType}. Supported types: 'boolean', 'numeric', 'categorical'.`,
		);
	const outputConfig = evaluation.output_config ?? {};
	const allowsNa = pythonTruthy(pythonGet(outputConfig, "allows_na", false));

	const { properties } = event;
	if (isErroredTrace(properties)) return erroredTraceResult(allowsNa, outputType);

	const io = extractEventIo(event.event, properties);
	const toolsRaw = extractEventTools(properties);
	const inputData = extractTextFromMessages(io.input_raw);
	const outputData = extractTextFromMessages(io.output_raw);
	const toolsData = formatToolDefinitions(toolsRaw);

	const systemPrompt = buildSystemPrompt(pythonStr(prompt), allowsNa, { outputType, outputConfig });

	const sections = [`Input: ${inputData}`];
	if (toolsData) sections.push(`Tools available:\n${toolsData}`);
	sections.push(`Output: ${outputData}`);
	let userPrompt = sections.join("\n\n");
	if (pythonLen(userPrompt) > JUDGE_EVENT_MAX_CHARS) {
		// Numbered first, so the sampler's note that gaps are omitted lines is true; then cut,
		// for a prompt of few lines the sampler leaves whole.
		[userPrompt] = reduceByUniformSampling(addLineNumbers(userPrompt), JUDGE_EVENT_MAX_CHARS);
		userPrompt = pythonSlice(userPrompt, JUDGE_EVENT_MAX_CHARS);
	}

	return callLlmJudge({ evaluation, systemPrompt, userPrompt, allowsNa }, context, kit);
}
