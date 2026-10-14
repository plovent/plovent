/**
 * Hog code tried on recent units before it is saved, the way it would run
 * on them. One sample's run and preview as PostHog's `test_hog` endpoint
 * answers it (products/ai_observability/backend/api/evaluations.py at
 * 019dfc5109: `EvaluationViewSet.test_hog`, `_test_hog_over_traces`,
 * `_test_hog_over_sessions`), a trace's or session's preview as
 * run_trace_evaluation.py's `_trace_io_preview` and
 * run_session_evaluation.py's `_session_io_preview` make it; and the text
 * the AI assistant's tool makes of the samples
 * (products/ai_observability/backend/tools/run_hog_eval.py: `_format_sample`
 * and the answers of `RunHogEvalTestTool`, whose MaxTool plumbing, an import
 * of PostHog's proprietary `ee` package, is neither followed nor ported).
 *
 * Choosing the samples — the recent generations that match the conditions,
 * the traces and sessions that have settled — and fetching a trace or a
 * session are the caller's, as they are queries; so is a request's output
 * config, defaulted and checked as the caller's surface defaults it. A
 * sample runs exactly as the evaluation would run online, a trace's and a
 * session's over their own globals, and none of them emits anything.
 */

import type { Bytecode } from "@plovent/hog";
import {
	EVALUATION_TEST_LOOKBACK_DAYS,
	SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
} from "./configs.ts";
import { extractEventIo } from "./eventio.ts";
import {
	buildSessionHogGlobals,
	buildTraceHogGlobals,
	executeHogEvalBytecode,
	type HogEvalRawResult,
	type HogEventData,
	type HogUnitTrace,
	runHogEval,
} from "./hog.ts";
import { extractTextFromMessages, pythonGet, pythonTruthy } from "./messages.ts";
import { pythonFloat, pythonStr, pythonValueRepr } from "./python.ts";
import { pythonSlice } from "./textsampling.ts";
import type { EvaluationTarget } from "./types.ts";

/** How much of a unit's input and output a sample shows: "First 200 characters", code points as Python counts them. */
export const HOG_SAMPLE_PREVIEW_LENGTH = 200;

/** One sampled unit's run, as PostHog's `test_hog` answers it (`TestHogResultItemSerializer`). */
export interface HogTestSample {
	/** The generation's uuid, the trace's id or the session's. */
	sample_id: string;
	sample_type: EvaluationTarget;
	/** The generation's uuid; null for a trace or session. */
	event_uuid: string | null;
	/** The generation's `$ai_trace_id`, or the trace's id; null for a session. */
	trace_id: string | null;
	input_preview: string;
	output_preview: string;
	/** A boolean answer; null for N/A, an error, or a numeric or categorical output. */
	result: boolean | null;
	/** For a numeric output only: the score, null where none came of the run. */
	score?: number | null;
	/** For a categorical output only: the keys, null where none came of the run; `[]` is an answer. */
	categories?: string[] | null;
	reasoning: string;
	error: string | null;
}

/** What a sample's run is held to, as the caller's request settled it. */
export interface HogSampleOptions {
	allowsNa: boolean;
	/** `boolean` where unset. */
	outputType?: string | null;
	outputConfig?: Record<string, unknown> | null;
}

/** The first characters of an input or output as text, as a sample shows it. */
const preview = (raw: unknown): string =>
	pythonSlice(extractTextFromMessages(raw), HOG_SAMPLE_PREVIEW_LENGTH);

/**
 * A unit's first non-empty input and last non-empty output, across its
 * events in order (`_trace_io_preview`, `_session_io_preview`). The code
 * still reads the whole unit; this is only what the sample shows.
 */
function unitPreview(
	traces: readonly HogUnitTrace[],
): Pick<HogTestSample, "input_preview" | "output_preview"> {
	let inputPreview = "";
	let outputPreview = "";
	for (const trace of traces)
		for (const event of trace.events) {
			const io = extractEventIo(event.event, event.properties);
			if (!inputPreview) inputPreview = preview(io.input_raw);
			const outputText = preview(io.output_raw);
			if (outputText) outputPreview = outputText;
		}
	return { input_preview: inputPreview, output_preview: outputPreview };
}

/** A run's answer as a sample shows it: the boolean, and the score or the keys where the output is one. */
function sampleAnswer(
	result: HogEvalRawResult,
	outputType: string | null | undefined,
): Pick<HogTestSample, "result" | "score" | "categories" | "reasoning" | "error"> {
	return {
		result: result.verdict ?? null,
		...(outputType === "numeric" ? { score: result.score ?? null } : {}),
		...(outputType === "categorical" ? { categories: result.categories ?? null } : {}),
		reasoning: result.reasoning,
		error: result.error,
	};
}

const textOrNull = (value: unknown): string | null =>
	value === null || value === undefined ? null : pythonStr(value);

const readProperties = (properties: Record<string, unknown> | string): Record<string, unknown> =>
	typeof properties === "string" ? (JSON.parse(properties) as Record<string, unknown>) : properties;

/** One recent generation's sample: the run over it (`run_hog_eval`), and its input and output previewed. */
export function generationHogSample(
	bytecode: Bytecode,
	event: HogEventData,
	options: HogSampleOptions,
): HogTestSample {
	const properties = readProperties(event.properties);
	const result = runHogEval(bytecode, { ...event, properties }, options);
	const io = extractEventIo(event.event, properties);
	const uuid = event.uuid ?? "";
	return {
		sample_id: uuid,
		sample_type: "generation",
		event_uuid: uuid,
		trace_id: textOrNull(pythonGet(properties, "$ai_trace_id")),
		input_preview: preview(io.input_raw),
		output_preview: preview(io.output_raw),
		...sampleAnswer(result, options.outputType),
	};
}

/** One settled trace's sample: the run over its globals, as a trace evaluation runs. */
export function traceHogSample(
	bytecode: Bytecode,
	trace: HogUnitTrace,
	traceId: string,
	options: HogSampleOptions,
): HogTestSample {
	const result = executeHogEvalBytecode(
		bytecode,
		buildTraceHogGlobals(trace, traceId, bytecode),
		options.allowsNa,
		{ outputType: options.outputType, outputConfig: options.outputConfig },
	);
	return {
		sample_id: traceId,
		sample_type: "trace",
		event_uuid: null,
		trace_id: traceId,
		...unitPreview([trace]),
		...sampleAnswer(result, options.outputType),
	};
}

/** One quiet session's sample, its traces in order: the run over its globals, as a session evaluation runs. */
export function sessionHogSample(
	bytecode: Bytecode,
	traces: readonly HogUnitTrace[],
	sessionId: string,
	options: HogSampleOptions,
): HogTestSample {
	const result = executeHogEvalBytecode(
		bytecode,
		buildSessionHogGlobals(traces, sessionId, bytecode),
		options.allowsNa,
		{ outputType: options.outputType, outputConfig: options.outputConfig },
	);
	return {
		sample_id: sessionId,
		sample_type: "session",
		event_uuid: null,
		trace_id: null,
		...unitPreview(traces),
		...sampleAnswer(result, options.outputType),
	};
}

/**
 * One sample as the assistant's tool writes it (`_format_sample`): its
 * previews, its result — an error over anything, then the keys, the score
 * as Python writes a float (`0.0`), the boolean, else `N/A` — and what it
 * printed and the error, each where there is one, then a blank line.
 */
export function formatHogSample(
	label: string,
	unitId: string,
	sample: Pick<
		HogTestSample,
		"result" | "error" | "input_preview" | "output_preview" | "reasoning" | "score" | "categories"
	>,
): string[] {
	let result: string;
	if (sample.error) result = "ERROR";
	else if (sample.categories !== undefined && sample.categories !== null)
		result = pythonValueRepr(sample.categories);
	else if (sample.score !== undefined && sample.score !== null) result = pythonFloat(sample.score);
	else if (sample.result === true) result = "true";
	else if (sample.result === false) result = "false";
	else result = "N/A";

	const lines = [
		`${label} ${unitId}:`,
		`  Input:  ${sample.input_preview}`,
		`  Output: ${sample.output_preview}`,
		`  Result: ${result}`,
	];
	if (sample.reasoning) lines.push(`  Reasoning: ${sample.reasoning}`);
	if (sample.error) lines.push(`  Error: ${sample.error}`);
	lines.push("");
	return lines;
}

/**
 * The tool's answer for recent generations: what properties the sampled
 * events carry, so the model writing the code learns their shape, a sample
 * of their model and provider, and each event's sample; or that there were
 * none.
 */
export function generationSamplesText(
	bytecode: Bytecode,
	events: readonly HogEventData[],
	options: HogSampleOptions,
): string {
	if (events.length === 0)
		return `No recent AI events found in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days. Ingest some $ai_generation or $ai_metric events first.`;
	const parsed = events.map((event) => ({
		...event,
		properties: readProperties(event.properties),
	}));
	const keys = [...new Set(parsed.flatMap((event) => Object.keys(event.properties)))].sort();
	const aiKeys = keys.filter((key) => key.startsWith("$ai_"));
	const otherKeys = keys.filter((key) => !key.startsWith("$ai_"));
	const lines = [
		`Sampled ${parsed.length} event(s). Available properties on these events:`,
		`  AI properties: ${aiKeys.length > 0 ? aiKeys.join(", ") : "(none)"}`,
		`  Other properties: ${otherKeys.slice(0, 20).join(", ")}${otherKeys.length > 20 ? " ..." : ""}`,
	];
	const first = parsed[0]?.properties ?? {};
	for (const key of ["$ai_model", "$ai_provider"])
		if (pythonTruthy(pythonGet(first, key)))
			lines.push(`  Sample ${key}: ${pythonStr(first[key])}`);
	lines.push("");
	for (const event of parsed) {
		const sample = generationHogSample(bytecode, event, options);
		lines.push(...formatHogSample("Event", `${sample.sample_id} (${event.event})`, sample));
	}
	return lines.join("\n");
}

/**
 * The tool's answer for settled traces or quiet sessions, each run over its
 * own globals; or that there were none, a session's saying for how long
 * none had been quiet.
 */
export function unitSamplesText(
	target: "trace" | "session",
	samples: readonly HogTestSample[],
	quietPeriodSeconds: number = SESSION_EVAL_DEFAULT_QUIET_PERIOD_SECONDS,
): string {
	if (samples.length === 0)
		return target === "trace"
			? `No recent AI traces found in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days. Ingest some $ai_generation events first.`
			: `No sessions have been quiet for ${quietPeriodSeconds} seconds in the last ${EVALUATION_TEST_LOOKBACK_DAYS} days. Shorten the quiet period, or ingest $ai_generation events carrying $ai_session_id.`;
	const label = target === "trace" ? "Trace" : "Session";
	const lines = [
		`Sampled ${samples.length} ${target}(s). Ran against ${target}-level globals.`,
		"",
	];
	for (const sample of samples) lines.push(...formatHogSample(label, sample.sample_id, sample));
	return lines.join("\n");
}
