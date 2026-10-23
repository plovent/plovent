/**
 * Hog evaluations: an evaluation's Hog code run over one generation, or a
 * whole trace or session, and what it returns made a result. PostHog's
 * posthog/temporal/ai_observability/evaluation_hog.py at 019dfc5109, with
 * the trace and session globals of run_trace_evaluation.py
 * (`build_trace_hog_globals`) and run_session_evaluation.py
 * (`build_session_hog_globals`), and the part of their Hog activities that
 * follows the unit's fetch.
 *
 * Code saved for generations reads `input` and `output` as text,
 * `properties` and `event`; code written for any target reads `target` and
 * `evaluation_events`, whose items add `input_text` and `output_text`, and
 * those two are built only where the bytecode reads them, as PostHog
 * decides it, since a trace's events are the run's largest cost. The code
 * runs for 10 s and 64 MB at most, what it prints is the reasoning, and it
 * returns a boolean, null for N/A where the evaluation allows it, a finite
 * number within the configured bounds, or configured category keys.
 *
 * A failure is one of three things, as PostHog splits them. The code is
 * broken — the VM refused it (an unknown global or function, a wrong
 * arity, a `throw` nothing caught), it ran out of time or memory, or it
 * returned the wrong type — and the evaluation is turned off (`hog_error`).
 * This unit's data is not the shape the code assumed — a string operation
 * on a list, JSON cut short, a division by a token count of zero, a score
 * past its bounds — and the unit alone is skipped (`hog_input_error`,
 * `score_out_of_bounds`). Or the failure is Plovent's own, and it is thrown
 * for the consumer to drop and log, as PostHog raises it to be paged.
 *
 * Where Plovent differs: PostHog runs this code on its Python VM, Plovent on
 * `@plovent/hog`, the TypeScript VM PostHog's CDP runs destinations on,
 * which raises less. The regex hooks below refuse what Python's refuses, as
 * it refuses it: `like` on anything but a string is a type error (a skip),
 * `=~` and `match()` on one a VM error (`hog_error`), an invalid pattern
 * too. And a numeric answer that is not finite is taken for the division
 * by zero or arithmetic on a non-number that made it, which Python raises
 * at the operator as an input error. The rest of the TypeScript VM's
 * leniency stays: a property of a scalar reads as null where Python raises
 * AttributeError, a division by zero inside a comparison compares
 * Infinity, an assignment past an array's end extends it where Python
 * raises "Index out of range", and a string ordered against a number is
 * false where Python raises. Those units are graded here where PostHog
 * skips them or turns the evaluation off; closing that needs a stricter
 * mode in the VM.
 */

import {
	type Bytecode,
	convertHogToJS,
	exec,
	type ExecOptions,
	HOG_EXTERNAL,
	HogVMException,
	Operation,
	printHogStringOutput,
	UncaughtHogVMException,
	type VMState,
} from "@plovent/hog";
import {
	categoricalOutputConfig,
	EvaluationConfigError,
	InvalidEvaluationCategories,
	NumericScoreOutOfBounds,
	numericOutputConfig,
} from "./configs.ts";
import {
	requireUserErrorSpec,
	statusReasonDetailForTerminalUserError,
	truncateErrorDetail,
} from "./errors.ts";
import { extractEventIo } from "./eventio.ts";
import { extractTextFromMessages, pythonGet, pythonTruthy } from "./messages.ts";
import { pythonJsonDumps, pythonStr, pythonValueRepr } from "./python.ts";
import { buildSkippedEvaluationResult } from "./results.ts";
import { NonRetryableRunError } from "./runerror.ts";
import { pythonLen } from "./textsampling.ts";
import type { EvaluationResult } from "./types.ts";

/** How long the code may run: PostHog's `timedelta(seconds=10)`. */
export const HOG_EVAL_TIMEOUT_MS = 10_000;

/** How much the code may hold: PostHog's default `MAX_MEMORY`, 64 MB as the VM counts it. */
export const HOG_EVAL_MEMORY_LIMIT = 64 * 1024 * 1024;

/**
 * The properties that hold a conversation, which an event global's
 * `properties` leaves out, its `input` and `output` carrying it instead:
 * PostHog's `HEAVY_PROPERTY_NAMES` (posthog/hogql_queries/ai/utils.py), as
 * `@plovent/query`'s `HEAVY_PROPERTIES` lists them.
 */
const HEAVY_PROPERTY_NAMES: ReadonlySet<string> = new Set([
	"$ai_input",
	"$ai_output",
	"$ai_output_choices",
	"$ai_input_state",
	"$ai_output_state",
	"$ai_tools",
]);

/** PostHog's `MAX_REGEX_PATTERN_LENGTH` (common/hogvm/python/utils.py): the longest pattern a regex operator compiles. */
const MAX_REGEX_PATTERN_LENGTH = 16 * 1024;

/** What the VM counts a string as, `COST_PER_UNIT` and a unit a character, which a printed line is charged too. */
const COST_PER_UNIT = 8;

/**
 * The event a generation run reads: PostHog's `event_data`, of which
 * `GenerationEvent` is one. Its properties may come as JSON text, which is
 * read as PostHog reads it.
 */
export interface HogEventData {
	uuid?: string | null;
	event: string;
	distinct_id?: string | null;
	/** ISO 8601. */
	timestamp?: string | null;
	properties: Record<string, unknown> | string;
}

/** What a run reads of an evaluation, of which `StoredEvaluation` is one. */
export interface HogEvaluation {
	evaluation_type: string;
	/** `{source, bytecode}`. */
	evaluation_config?: Record<string, unknown> | null;
	output_type?: string | null;
	output_config?: Record<string, unknown> | null;
}

/** What a run of the code is held to: PostHog's `allows_na`, `output_type` and `output_config` arguments. */
export interface HogEvalOptions {
	allowsNa?: boolean;
	/** `boolean` where unset. */
	outputType?: string | null;
	outputConfig?: Record<string, unknown> | null;
}

/**
 * One run of the code, before it is made a result: PostHog's dict of
 * `execute_hog_eval_bytecode`, which the test endpoint answers as it is.
 */
export interface HogEvalRawResult {
	/** A boolean output's answer; null where none came of the run. Numeric and categorical answers carry none. */
	verdict?: boolean | null;
	score?: number;
	categories?: string[];
	/** Whether the evaluation applied: false for N/A; set where N/A is allowed, and on a categorical answer. */
	applicable?: boolean;
	/** What the code printed, a line each; empty where it failed. */
	reasoning: string;
	error: string | null;
	/** This unit's data defeated the code, which says nothing of the next unit: a skip, the evaluation left on. */
	user_input_error?: true;
	/** The skip a `user_input_error` is, where it is not `hog_input_error`. */
	skip_reason?: string;
	/** The failure is Plovent's own, not the code's or its data's. */
	unexpected?: true;
}

/**
 * An extracted input or output as a Hog string global, so string functions
 * work on it whatever its shape: a list or dict as `json.dumps` writes it,
 * the code free to `jsonParse` it back; nothing as an empty string; any
 * other value as Python's `str()` (PostHog's `coerce_hog_io_value`).
 */
export function coerceHogIoValue(value: unknown): string {
	if (typeof value === "object" && value !== null) return pythonJsonDumps(value);
	return value === null || value === undefined || value === "" ? "" : pythonStr(value);
}

const isDict = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Python's `isinstance(value, str | list | dict)`, for a JSON value. */
const isTextOrContainer = (value: unknown): boolean =>
	typeof value === "string" || (typeof value === "object" && value !== null);

/** Messages as readable text; a value that is neither text nor a container as Python's `str()` writes it. */
function extractHogMessageText(messages: unknown): string {
	if (messages === null || messages === undefined || isTextOrContainer(messages))
		return extractTextFromMessages(messages);
	return pythonStr(messages);
}

/** A choice's content, else its refusal, else its text, each passed over when empty; null without one. */
function hogOutputChoiceContent(choice: Record<string, unknown>): unknown {
	for (const key of ["content", "refusal", "text"]) {
		const value = pythonGet(choice, key);
		if (value === null || (isTextOrContainer(value) && !pythonTruthy(value))) continue;
		return value;
	}
	return null;
}

/**
 * One output choice as a message the text reader takes, its role dropped:
 * a chat completion's `message`, else the choice itself. A choice that
 * holds none of the fields is read as it is; one whose fields are all
 * empty, with no tool call either, is no message at all, so an empty answer
 * reads as empty rather than as `{}`. A content that is neither text nor a
 * container (`0`) is written as text.
 */
function normalizeHogOutputChoice(choice: Record<string, unknown>): Record<string, unknown> | null {
	const message = pythonGet(choice, "message");
	const current = isDict(message) ? message : choice;
	if (!["content", "refusal", "text", "tool_calls"].some((key) => Object.hasOwn(current, key)))
		return current;
	let content = hogOutputChoiceContent(current);
	if (content === null && !pythonTruthy(pythonGet(current, "tool_calls"))) return null;
	if (content !== null && !isTextOrContainer(content)) content = coerceHogIoValue(content);
	return { content, tool_calls: pythonGet(current, "tool_calls") };
}

/**
 * An output as readable text, whatever shape the SDK sent it in: a chat
 * completion's `choices`, a list of choices or messages, one of them, or a
 * scalar, an OpenAI refusal read where the content is empty.
 */
function extractHogOutputText(output: unknown): string {
	const choices = isDict(output) && Array.isArray(output.choices) ? output.choices : output;
	const messages: unknown[] = [];
	for (const choice of Array.isArray(choices) ? choices : [choices]) {
		if (isDict(choice)) {
			const normalized = normalizeHogOutputChoice(choice);
			if (normalized !== null) messages.push(normalized);
		} else messages.push(typeof choice === "string" ? choice : coerceHogIoValue(choice));
	}
	return extractHogMessageText(messages);
}

/**
 * Whether compiled code reads a global: the global's name just before a
 * `GET_GLOBAL` (PostHog's `hog_bytecode_references_global`). It is how a
 * run decides which globals to build, so code saved before `target` and
 * `evaluation_events` existed costs what it always did.
 */
export function hogBytecodeReferencesGlobal(bytecode: readonly unknown[], name: string): boolean {
	for (let index = 1; index < bytecode.length; index++)
		if (bytecode[index] === Operation.GET_GLOBAL && bytecode[index - 1] === name) return true;
	return false;
}

/**
 * One event as the code reads it, whatever the target (PostHog's
 * `build_hog_event_global`): its uuid, name and time, its input and output
 * as text globals, and its properties without the conversation they
 * already carry. `includeText` adds the readable `input_text` and
 * `output_text`; a trace's `events`, kept for code saved before them, goes
 * without, so that code keeps its shape and its memory cost.
 */
export function buildHogEventGlobal(
	eventType: string,
	properties: Record<string, unknown>,
	options: { eventUuid: unknown; timestamp: unknown; includeText?: boolean },
): Record<string, unknown> {
	const io = extractEventIo(eventType, properties);
	const eventGlobal: Record<string, unknown> = {
		uuid: options.eventUuid,
		event: eventType,
		timestamp: options.timestamp,
		input: coerceHogIoValue(io.input_raw),
		output: coerceHogIoValue(io.output_raw),
		properties: Object.fromEntries(
			Object.entries(properties).filter(([key]) => !HEAVY_PROPERTY_NAMES.has(key)),
		),
	};
	if (options.includeText ?? true) {
		eventGlobal.input_text = extractHogMessageText(io.input_raw);
		eventGlobal.output_text = extractHogOutputText(io.output_raw);
	}
	return eventGlobal;
}

// ---- The VM's host ------------------------------------------------------------

/** Python's truth of a Hog value: a dict is a `Map` here, false when empty as an empty dict is. */
const hogTruthy = (value: unknown): boolean =>
	value instanceof Map ? value.size > 0 : pythonTruthy(value);

const isHogTuple = (value: unknown[]): boolean =>
	(value as unknown[] & { __isHogTuple?: boolean }).__isHogTuple === true;

/** The name Python gives a Hog value's type (`type(value).__name__`), for the messages that name it. */
function pythonTypeName(value: unknown): string {
	if (value === null || value === undefined) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (typeof value === "string") return "str";
	if (Array.isArray(value)) return isHogTuple(value) ? "tuple" : "list";
	// A dict, and a date, an error or a function, which are dicts on Python's VM.
	return "dict";
}

/** Python's `repr()` of a Hog value, a dict's keys in their order, a value inside itself as `[...]`. */
function hogRepr(value: unknown, seen: Set<object> = new Set()): string {
	if (value instanceof Map || Array.isArray(value)) {
		const tuple = Array.isArray(value) && isHogTuple(value);
		const [open, close] = value instanceof Map ? ["{", "}"] : tuple ? ["(", ")"] : ["[", "]"];
		if (seen.has(value)) return `${open}...${close}`;
		seen.add(value);
		const items =
			value instanceof Map
				? [...value].map(([key, item]) => `${hogRepr(key, seen)}: ${hogRepr(item, seen)}`)
				: value.map((item) => hogRepr(item, seen));
		seen.delete(value);
		return tuple && items.length === 1 ? `(${items[0]},)` : `${open}${items.join(", ")}${close}`;
	}
	if (typeof value === "object" && value !== null)
		return hogRepr(new Map(Object.entries(value)), seen);
	return pythonValueRepr(value);
}

/** Python's `str()` of a Hog value: a string as it is, anything else its `repr()`. */
const hogStr = (value: unknown): string => (typeof value === "string" ? value : hogRepr(value));

/** PostHog's `_validate_regex_pattern`: a pattern compiles in one operation, which the VM cannot time out. */
function validatePattern(pattern: string): void {
	// A string has no more code points than UTF-16 units, so most patterns need no count.
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH && pythonLen(pattern) > MAX_REGEX_PATTERN_LENGTH)
		throw new HogVMException(
			`Pattern exceeds ${MAX_REGEX_PATTERN_LENGTH} characters. Use a shorter pattern.`,
			"contract",
		);
}

const hostMatch = (regex: string, value: string): boolean =>
	HOG_EXTERNAL.regex?.match(regex, value) ?? false;

/**
 * The regex hooks an evaluation's code runs with: RE2, as destinations'
 * (`HOG_EXTERNAL`), refusing what PostHog's Python VM refuses, as it
 * refuses it. The VM hands the same `match` to `like` and to the regex
 * operators and `match()`, and the two fail differently on Python's: `like`
 * gives the value to RE2's search, whose TypeError on a list is the unit's
 * data at fault, a skip; `=~` and `match()` check it first and raise a VM
 * error, which turns the evaluation off, as an invalid pattern does. The VM
 * calls the hook as a method of this object for those, and passes it to
 * `like` bare, so the receiver tells them apart.
 */
const EVALUATION_REGEX = {
	match(this: unknown, regex: string, value: unknown): boolean {
		if (this !== EVALUATION_REGEX) {
			if (typeof value !== "string")
				throw new TypeError(`expected string or bytes-like object, got '${pythonTypeName(value)}'`);
			return hostMatch(regex, value);
		}
		// `=~` passes over a value Python takes as false, an empty list or dict too.
		if (!hogTruthy(value) || !hogTruthy(regex)) return false;
		if (typeof value !== "string")
			throw new HogVMException(
				`Function match requires input to be a string, got ${pythonTypeName(value)}`,
				"contract",
			);
		if (typeof regex !== "string")
			throw new HogVMException(
				`Function match requires pattern to be a string, got ${pythonTypeName(regex)}`,
				"contract",
			);
		validatePattern(regex);
		try {
			return hostMatch(regex, value);
		} catch (error) {
			throw new HogVMException(`Invalid regex pattern: ${errorParts(error).message}`, "contract", {
				cause: error,
			});
		}
	},
	/** `extractRegex()`: an invalid pattern extracts nothing, as PostHog's `regex_extract` answers it. */
	extract(regex: string, value: string): string {
		validatePattern(regex);
		try {
			return HOG_EXTERNAL.regex?.extract?.(regex, value) ?? "";
		} catch {
			return "";
		}
	},
};

const EVALUATION_EXTERNAL: NonNullable<ExecOptions["external"]> = {
	regex: EVALUATION_REGEX,
	crypto: HOG_EXTERNAL.crypto,
};

/** An error's class name and message, from this realm or another. */
function errorParts(error: unknown): { name: string; message: string } {
	if (typeof error === "object" && error !== null) {
		const { name, message } = error as { name?: unknown; message?: unknown };
		if (typeof message === "string")
			return { name: typeof name === "string" ? name : "Error", message };
	}
	return { name: typeof error, message: String(error) };
}

/**
 * The code run to its end. `print` keeps each call's arguments as a line,
 * as Python's STL writes them, and charges them as the VM charges a string,
 * so endless printing ends at the memory limit rather than exhausting the
 * isolate, where PostHog's worker keeps its output outside the limit.
 * `sleep` is the only async function the VM offers: Python's sleeps inside
 * the 10 seconds and then times out; here it returns at once, its seconds
 * counted against them.
 */
function runToEnd(bytecode: Bytecode, globals: Record<string, unknown>, lines: string[]): unknown {
	let printed = 0;
	const options: ExecOptions = {
		globals,
		timeout: HOG_EVAL_TIMEOUT_MS,
		memoryLimit: HOG_EVAL_MEMORY_LIMIT,
		external: EVALUATION_EXTERNAL,
		functions: {
			print: (...args: unknown[]) => {
				const line = args.map((arg) => printHogStringOutput(arg)).join(" ");
				printed += COST_PER_UNIT + line.length;
				if (printed > HOG_EVAL_MEMORY_LIMIT)
					throw new HogVMException(
						`Memory limit of ${HOG_EVAL_MEMORY_LIMIT} bytes exceeded. Tried to allocate ${printed} bytes.`,
						"limit",
					);
				lines.push(line);
				return null;
			},
		},
	};
	let input: unknown[] | VMState = bytecode;
	let sleptMs = 0;
	for (;;) {
		const outcome = exec(input, options);
		if (outcome.error !== undefined) throw outcome.error;
		if (outcome.finished) return outcome.result;
		const { state } = outcome;
		if (!state || outcome.asyncFunctionName !== "sleep")
			throw new HogVMException(
				`Unsupported function call: ${String(outcome.asyncFunctionName)}`,
				"contract",
			);
		const seconds: unknown = outcome.asyncFunctionArgs?.[0];
		if (typeof seconds !== "number") {
			const cause = new TypeError(
				`sleep() takes a number of seconds, got ${pythonTypeName(seconds)}`,
			);
			throw new HogVMException(cause.message, "data", { cause });
		}
		sleptMs += Math.max(0, seconds) * 1000;
		if (state.syncDuration + sleptMs > HOG_EVAL_TIMEOUT_MS)
			throw new HogVMException(
				`Execution timed out after ${HOG_EVAL_TIMEOUT_MS / 1000} seconds. Performed ${state.ops} ops.`,
				"limit",
			);
		state.stack.push(null);
		input = state;
	}
}

const failure = (error: string): HogEvalRawResult => ({ verdict: null, reasoning: "", error });

/**
 * A run that did not finish, made the dict PostHog makes of its exception:
 * the time or memory limit; a VM error, which is the code's
 * (`Runtime error: …`); an error a value raised in the engine — a type, a
 * parse, a range — which is this unit's data's (PostHog's TypeError,
 * AttributeError, KeyError, ZeroDivisionError and JSONDecodeError); or
 * anything else, which is Plovent's own. A plain `Error` the standard
 * library throws refuses the call itself ("Hog arrays start from index
 * 1"), as Python's VM raises it, so it is the code's too.
 */
function failed(error: unknown): HogEvalRawResult {
	if (error instanceof UncaughtHogVMException) return failure(`Runtime error: ${error.toString()}`);
	if (error instanceof HogVMException) {
		if (error.kind === "limit" && error.message.startsWith("Execution timed out"))
			return failure("Execution timed out (10s limit exceeded)");
		if (error.kind === "limit" && error.message.startsWith("Memory limit"))
			return failure("Memory limit exceeded");
		if (error.kind === "data" && error.cause !== undefined) {
			const cause = errorParts(error.cause);
			if (cause.name !== "Error")
				return { ...failure(`${cause.name}: ${cause.message}`), user_input_error: true };
		}
		return failure(`Runtime error: ${error.message}`);
	}
	const { name, message } = errorParts(error);
	return {
		...failure(`Unexpected error during evaluation: ${name}: ${message}`),
		unexpected: true,
	};
}

/**
 * Compiled code run over globals already built, its answer held to the
 * output type (PostHog's `execute_hog_eval_bytecode`, which the generation,
 * trace and session runs share; only their globals differ). A null answer
 * where N/A is allowed is N/A whatever the type. A categorical answer is
 * checked against the options, a numeric one against the bounds, and
 * anything else must be a boolean. A config the answer breaks is the
 * unit's fault where PostHog's says so (`InvalidEvaluationCategories`,
 * `NumericScoreOutOfBounds`) and the code's otherwise.
 */
export function executeHogEvalBytecode(
	bytecode: Bytecode,
	globals: Record<string, unknown>,
	allowsNa: boolean,
	options: Pick<HogEvalOptions, "outputType" | "outputConfig"> = {},
): HogEvalRawResult {
	const outputType = options.outputType ?? "boolean";
	const outputConfig = pythonTruthy(options.outputConfig) ? options.outputConfig : {};
	const lines: string[] = [];
	let returned: unknown;
	try {
		returned = runToEnd(bytecode, globals, lines);
	} catch (error) {
		return failed(error);
	}
	const reasoning = lines.join("\n");

	if ((returned === null || returned === undefined) && allowsNa)
		return { verdict: null, applicable: false, reasoning, error: null };

	const answer: unknown = convertHogToJS(returned);
	if (outputType === "categorical") {
		let categories: string[];
		try {
			categories = categoricalOutputConfig(outputConfig).validateResult(answer);
		} catch (error) {
			if (error instanceof InvalidEvaluationCategories)
				return { verdict: null, reasoning, error: error.message, user_input_error: true };
			if (error instanceof EvaluationConfigError)
				return { verdict: null, reasoning, error: error.message };
			throw error;
		}
		return { categories, reasoning, error: null, applicable: true };
	}

	if (outputType === "numeric") {
		let score: number;
		try {
			score = numericOutputConfig(outputConfig).validateScore(answer);
		} catch (error) {
			if (error instanceof NumericScoreOutOfBounds)
				return {
					verdict: null,
					reasoning,
					error: error.message,
					user_input_error: true,
					skip_reason: "score_out_of_bounds",
				};
			// Infinity or NaN is what the VM makes of a division by zero, or of
			// arithmetic on a string or a list, where Python's raises at the
			// operator, a ZeroDivisionError or TypeError of this unit's data.
			if (
				error instanceof EvaluationConfigError &&
				typeof answer === "number" &&
				!Number.isFinite(answer)
			)
				return { verdict: null, reasoning, error: error.message, user_input_error: true };
			if (error instanceof EvaluationConfigError)
				return { verdict: null, reasoning, error: error.message };
			throw error;
		}
		const numeric: HogEvalRawResult = { score, reasoning, error: null };
		if (allowsNa) numeric.applicable = true;
		return numeric;
	}

	if (typeof returned !== "boolean") {
		const hint = allowsNa ? " (or null if N/A is enabled)" : "";
		return {
			verdict: null,
			reasoning,
			error: `Must return boolean${hint}, got ${pythonTypeName(returned)}: ${hogStr(returned)}`,
		};
	}
	const result: HogEvalRawResult = { verdict: returned, reasoning, error: null };
	if (allowsNa) result.applicable = true;
	return result;
}

/**
 * A run made a result (PostHog's `finalize_hog_eval_result`, which the
 * generation, trace and session runs share, so a broken evaluation cannot
 * drift into retrying every unit on one path). A failure of Plovent's own
 * is thrown, naming the unit for whoever reads the log (`unitLabel`, none
 * for a generation). A unit whose data defeated the code is skipped with a
 * readable sentence first, the raw error after it. Any other failure is the
 * code's: a skip that is a user's error, which turns the evaluation off
 * with `hog_error` and says why.
 */
export function finalizeHogEvalResult(
	result: HogEvalRawResult,
	options: {
		evaluation: Pick<HogEvaluation, "output_type" | "output_config">;
		allowsNa: boolean;
		unitLabel: "trace" | "session" | null;
	},
): EvaluationResult {
	const { evaluation, allowsNa, unitLabel } = options;
	const outputType = evaluation.output_type ?? "boolean";
	if (result.error) {
		if (result.unexpected)
			throw new NonRetryableRunError(
				`Hog evaluation error${unitLabel ? ` (${unitLabel})` : ""}: ${result.error}`,
			);
		if (result.user_input_error) {
			const spec = requireUserErrorSpec(result.skip_reason ?? "hog_input_error");
			const detail = truncateErrorDetail(result.error);
			return buildSkippedEvaluationResult({
				outputType,
				allowsNa,
				// The sentence first: the detail may be an engine's error, not a Hog idea.
				reasoning: detail ? `${spec.safe_message} (${detail})` : spec.safe_message,
				skipReason: spec.error_type,
			});
		}
		const spec = requireUserErrorSpec("hog_error");
		return {
			...buildSkippedEvaluationResult({
				outputType,
				allowsNa,
				reasoning: statusReasonDetailForTerminalUserError(spec, result.error) || spec.safe_message,
				skipReason: "hog_error",
			}),
			terminal_user_error: true,
			status_reason: spec.status_reason,
		};
	}

	const finalized: EvaluationResult = {
		result_type: "boolean",
		reasoning: result.reasoning,
		allows_na: allowsNa,
	};
	if (outputType === "categorical") {
		finalized.result_type = "categorical";
		if (result.categories !== undefined) finalized.categories = result.categories;
	} else if (outputType === "numeric") {
		finalized.result_type = "numeric";
		if (result.score !== undefined) {
			const config = numericOutputConfig(
				pythonTruthy(evaluation.output_config) ? evaluation.output_config : {},
			);
			finalized.score = config.validateScore(result.score);
			if (config.min !== null) finalized.score_min = config.min;
			if (config.max !== null) finalized.score_max = config.max;
		}
	} else finalized.verdict = result.verdict ?? null;
	if (allowsNa) finalized.applicable = result.applicable ?? true;
	return finalized;
}

// ---- A generation -------------------------------------------------------------

const readProperties = (properties: Record<string, unknown> | string): Record<string, unknown> =>
	typeof properties === "string" ? (JSON.parse(properties) as Record<string, unknown>) : properties;

/** What `event_data.get(key, "")` answers: the value where the key is held, null included. */
const eventField = (eventData: HogEventData, key: "uuid" | "distinct_id"): unknown =>
	Object.hasOwn(eventData, key) ? eventData[key] : "";

/**
 * The globals one generation's run reads (the first half of PostHog's
 * `run_hog_eval`): `input`, `output`, `properties` and `event`, kept for
 * code saved for generations, and `target` and `evaluation_events` where
 * the code reads them.
 */
export function buildGenerationHogGlobals(
	bytecode: readonly unknown[],
	eventData: HogEventData,
): Record<string, unknown> {
	const properties = readProperties(eventData.properties);
	const eventType = eventData.event;
	const io = extractEventIo(eventType, properties);
	const globals: Record<string, unknown> = {
		input: coerceHogIoValue(io.input_raw),
		output: coerceHogIoValue(io.output_raw),
		properties,
		event: {
			uuid: eventField(eventData, "uuid"),
			event: eventType,
			distinct_id: eventField(eventData, "distinct_id"),
		},
	};
	if (hogBytecodeReferencesGlobal(bytecode, "target"))
		globals.target = {
			type: "generation",
			id: eventField(eventData, "uuid"),
			total_cost_usd: pythonGet(properties, "$ai_total_cost_usd"),
			total_latency_seconds: pythonGet(properties, "$ai_latency"),
		};
	if (hogBytecodeReferencesGlobal(bytecode, "evaluation_events"))
		globals.evaluation_events = [
			buildHogEventGlobal(eventType, properties, {
				eventUuid: eventField(eventData, "uuid"),
				timestamp: eventData.timestamp ?? null,
			}),
		];
	return globals;
}

/**
 * Compiled code run over one generation (PostHog's `run_hog_eval`), as the
 * consumer's run and the test endpoint run it: a `null` answer is N/A where
 * `allowsNa`.
 */
export function runHogEval(
	bytecode: Bytecode,
	eventData: HogEventData,
	options: HogEvalOptions = {},
): HogEvalRawResult {
	return executeHogEvalBytecode(
		bytecode,
		buildGenerationHogGlobals(bytecode, eventData),
		options.allowsNa ?? false,
		{ outputType: options.outputType ?? "boolean", outputConfig: options.outputConfig ?? null },
	);
}

/**
 * The compiled code a Hog evaluation runs, or the reason none can run, which
 * no retry fixes: an evaluation of another type, or one saved without
 * bytecode. A trace or session run checks it before it fetches the unit, as
 * PostHog's activities do.
 */
export function hogEvaluationBytecode(evaluation: HogEvaluation): Bytecode {
	if (evaluation.evaluation_type !== "hog")
		throw new NonRetryableRunError(`Unsupported evaluation type: ${evaluation.evaluation_type}`);
	const bytecode = evaluation.evaluation_config?.bytecode;
	if (!Array.isArray(bytecode) || bytecode.length === 0)
		throw new NonRetryableRunError("Missing bytecode in evaluation_config");
	return bytecode;
}

/** An evaluation's output settings as a run takes them; a validated config holds a boolean `allows_na`. */
function hogEvaluationOutput(evaluation: HogEvaluation): {
	outputType: string;
	outputConfig: Record<string, unknown>;
	allowsNa: boolean;
} {
	const outputConfig = evaluation.output_config ?? {};
	return {
		outputType: evaluation.output_type ?? "boolean",
		outputConfig,
		allowsNa: pythonTruthy(outputConfig.allows_na),
	};
}

/**
 * A Hog evaluation run over the generation that matched it, as the
 * consumer runs it (PostHog's `run_hog_eval_for_event`, behind
 * `execute_hog_eval_activity`): a result, a skip or a user's error among
 * them, or a `NonRetryableRunError`.
 */
export async function runHogEvalForEvent(
	evaluation: HogEvaluation,
	eventData: HogEventData,
): Promise<EvaluationResult> {
	const bytecode = hogEvaluationBytecode(evaluation);
	const { outputType, outputConfig, allowsNa } = hogEvaluationOutput(evaluation);
	const result = runHogEval(bytecode, eventData, { allowsNa, outputType, outputConfig });
	return finalizeHogEvalResult(result, { evaluation, allowsNa, unitLabel: null });
}

// ---- A trace or a session -----------------------------------------------------

/**
 * One event of a trace or session, as its globals are built from it:
 * PostHog's `LLMTraceEvent`, under the names a trace answers it with here.
 */
export interface HogUnitEvent {
	/** PostHog's `id`. */
	uuid: string;
	event: string;
	/** ISO 8601: PostHog's `createdAt`. */
	timestamp: string;
	properties: Record<string, unknown>;
}

/**
 * A trace, as its globals are built from it: what PostHog's `LLMTrace`
 * gives them, under the names a trace answers it with here (`total_cost`,
 * `total_latency`), its events in order. A session is its traces in order.
 */
export interface HogUnitTrace {
	/** In USD: PostHog's `totalCost`, null where nothing was priced. */
	total_cost: number | null;
	/** In seconds: PostHog's `totalLatency`. */
	total_latency: number | null;
	events: readonly HogUnitEvent[];
}

const unitEventGlobal = (event: HogUnitEvent, includeText: boolean): Record<string, unknown> =>
	buildHogEventGlobal(event.event, event.properties, {
		eventUuid: event.uuid,
		timestamp: event.timestamp,
		includeText,
	});

/**
 * A trace's globals (PostHog's `build_trace_hog_globals`): `trace` and
 * `events`, the shapes code saved for traces reads, and `target` and
 * `evaluation_events`, which code for any target reads. With bytecode, only
 * what it reads is built, and `events` only where it reads it or reads
 * neither of the new two, so no code pays for both event lists; without,
 * everything.
 */
export function buildTraceHogGlobals(
	trace: HogUnitTrace,
	traceId: string,
	bytecode?: readonly unknown[] | null,
): Record<string, unknown> {
	const events = trace.events;
	const all = bytecode === undefined || bytecode === null;
	const referencesTarget = !all && hogBytecodeReferencesGlobal(bytecode, "target");
	const referencesEvents = !all && hogBytecodeReferencesGlobal(bytecode, "events");
	const referencesEvaluationEvents =
		!all && hogBytecodeReferencesGlobal(bytecode, "evaluation_events");
	const canSkipCompatibilityEvents =
		(referencesTarget || referencesEvaluationEvents) && !referencesEvents;
	const globals: Record<string, unknown> = {
		trace: { id: traceId, event_count: events.length },
	};
	if (all || referencesTarget)
		globals.target = {
			type: "trace",
			id: traceId,
			total_cost_usd: trace.total_cost,
			total_latency_seconds: trace.total_latency,
		};
	if (all || !canSkipCompatibilityEvents)
		globals.events = events.map((event) => unitEventGlobal(event, false));
	if (all || referencesEvaluationEvents)
		globals.evaluation_events = events.map((event) => unitEventGlobal(event, true));
	return globals;
}

/**
 * A session's globals (PostHog's `build_session_hog_globals`): `target`,
 * its cost and latency summed over its traces, the time spent on AI work as
 * a generation's and a trace's are, and `evaluation_events`, every trace's
 * events in order. No code saved before these two can target a session, so
 * the trace-only `trace` and `events` are not built.
 */
export function buildSessionHogGlobals(
	traces: readonly HogUnitTrace[],
	sessionId: string,
	bytecode?: readonly unknown[] | null,
): Record<string, unknown> {
	const all = bytecode === undefined || bytecode === null;
	const globals: Record<string, unknown> = {};
	if (all || hogBytecodeReferencesGlobal(bytecode, "target"))
		globals.target = {
			type: "session",
			id: sessionId,
			total_cost_usd: traces.reduce((sum, trace) => sum + (trace.total_cost ?? 0), 0),
			total_latency_seconds: traces.reduce((sum, trace) => sum + (trace.total_latency ?? 0), 0),
		};
	if (all || hogBytecodeReferencesGlobal(bytecode, "evaluation_events"))
		globals.evaluation_events = traces.flatMap((trace) =>
			trace.events.map((event) => unitEventGlobal(event, true)),
		);
	return globals;
}

/**
 * A Hog evaluation run over a trace that has settled, once it is fetched
 * (PostHog's `execute_trace_hog_eval_activity` after its fetch): no
 * transcript is needed, a trace with no events is graded on its cost and
 * latency.
 */
export async function runHogEvalForTrace(
	evaluation: HogEvaluation,
	trace: HogUnitTrace,
	traceId: string,
): Promise<EvaluationResult> {
	const bytecode = hogEvaluationBytecode(evaluation);
	const { outputType, outputConfig, allowsNa } = hogEvaluationOutput(evaluation);
	const globals = buildTraceHogGlobals(trace, traceId, bytecode);
	const result = executeHogEvalBytecode(bytecode, globals, allowsNa, { outputType, outputConfig });
	return finalizeHogEvalResult(result, { evaluation, allowsNa, unitLabel: "trace" });
}

/**
 * A Hog evaluation run over a session that has settled, its traces fetched
 * in order (PostHog's `execute_session_hog_eval_activity` after its fetch).
 */
export async function runHogEvalForSession(
	evaluation: HogEvaluation,
	traces: readonly HogUnitTrace[],
	sessionId: string,
): Promise<EvaluationResult> {
	const bytecode = hogEvaluationBytecode(evaluation);
	const { outputType, outputConfig, allowsNa } = hogEvaluationOutput(evaluation);
	const globals = buildSessionHogGlobals(traces, sessionId, bytecode);
	const result = executeHogEvalBytecode(bytecode, globals, allowsNa, { outputType, outputConfig });
	return finalizeHogEvalResult(result, { evaluation, allowsNa, unitLabel: "session" });
}
