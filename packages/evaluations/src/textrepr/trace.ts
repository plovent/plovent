/**
 * A trace as text, the transcript a trace or session judge grades: PostHog's
 * trace formatter
 * (products/ai_observability/backend/text_repr/formatters/trace_formatter.py
 * at 019dfc5109). The trace's name and error, then its events as a tree,
 * each a one-line summary (name, latency, cost, model, error) and, for a
 * generation, span, embedding or evaluation, its whole text beneath; a
 * trace with no events shows its input and output states instead. Lines
 * numbered and sampled to `max_length` as the options ask, and made
 * encodable as UTF-8.
 *
 * Left out: `llm_trace_to_formatter_format`'s `nest_children`, which
 * rebuilds the trace view's tree from `$ai_parent_id`. The judges format a
 * trace flat, every event a root in the trace's order, its default.
 */

import { pythonGet, pythonOr, pythonTruthy } from "../messages.ts";
import { pythonJsonDumps, pythonStr } from "../python.ts";
import { addLineNumbers, pythonLen, reduceByUniformSampling } from "../textsampling.ts";
import { DEFAULT_MAX_LENGTH, MAX_TREE_DEPTH, SEPARATOR } from "./constants.ts";
import { formatEventTextRepr } from "./event.ts";
import {
	asDict,
	type Dict,
	extend,
	FormatterLines,
	type FormatterOptions,
	formatInputMessages,
	formatOutputMessages,
	holds,
	isDict,
	option,
	optionsHold,
	propertiesOf,
	RenderBudgetExceeded,
	sanitizeSurrogates,
	truncateContent,
} from "./message.ts";
import {
	base64Utf8,
	pyAddText,
	pyFixed,
	pyFloat,
	pyIter,
	pyJoin,
	pyLen,
	PyTypeError,
	pyUpper,
	PyValueError,
} from "./pytext.ts";

/**
 * An event of a trace, as the judges hand it over: PostHog's
 * `LLMTraceEvent`, the fields the formatter reads.
 */
export interface LlmTraceEvent {
	/** The event's uuid. */
	id: string;
	/** `$ai_generation`, `$ai_span`, `$ai_embedding`, `$ai_metric`, `$ai_feedback`, or another. */
	event: string;
	/** When it was captured, ISO 8601: carried to the formatter, which does not read it. */
	createdAt: string;
	/** Its properties whole, the `$ai_input`, `$ai_output_choices`, `$ai_tools` and states included. */
	properties: Record<string, unknown>;
}

/**
 * A trace, as the judges hand it over: PostHog's `LLMTrace`, the fields
 * `llm_trace_to_formatter_format` reads.
 */
export interface LlmTrace {
	/** The trace id. */
	id: string;
	/** Its name: the earliest `$ai_trace` event's, else the earliest named event's. */
	traceName?: string | null;
	aiSessionId?: string | null;
	/** The `$ai_trace` event's input and output states, parsed: shown only for a trace with no events. */
	inputState?: unknown;
	outputState?: unknown;
	/** Every event but `$ai_trace`, in the trace's order. */
	events: readonly LlmTraceEvent[];
}

/** An event as the formatter reads it: PostHog's `_to_formatter_event`. */
export type FormatterEvent = {
	id: string;
	event: string;
	properties: Record<string, unknown>;
	timestamp: string;
};

/** A node of the hierarchy: an event and the nodes under it. */
export type FormatterNode = { event: FormatterEvent; children: FormatterNode[] };

/**
 * A trace in the shape `formatTraceTextRepr` takes: its metadata as
 * properties, and its events, each a root of the hierarchy with no
 * children, in the trace's order.
 */
export function llmTraceToFormatterFormat(
	trace: LlmTrace,
): [Record<string, unknown>, FormatterNode[]] {
	const traceDict = {
		id: trace.id,
		properties: {
			$ai_trace_id: trace.id,
			$ai_span_name: trace.traceName ?? null,
			$ai_session_id: trace.aiSessionId ?? null,
			$ai_input_state: trace.inputState ?? null,
			$ai_output_state: trace.outputState ?? null,
		},
	};
	const hierarchy = trace.events.map((event) => ({
		event: {
			id: event.id,
			event: event.event,
			properties: event.properties,
			timestamp: event.createdAt,
		},
		children: [],
	}));
	return [traceDict, hierarchy];
}

/** A latency, two places and `s`: text read as a number, else shown as it is. */
export function formatLatency(latency: unknown): string {
	try {
		return `${pyFixed(pyFloat(latency), 2)}s`;
	} catch (error) {
		if (error instanceof PyTypeError || error instanceof PyValueError) return pythonStr(latency);
		throw error;
	}
}

/** A cost in dollars, four places: text read as a number, else shown as it is. */
export function formatCost(cost: unknown): string {
	try {
		return `$${pyFixed(pyFloat(cost), 4)}`;
	} catch (error) {
		if (error instanceof PyTypeError || error instanceof PyValueError) return pythonStr(cost);
		throw error;
	}
}

/** A name followed by its parts in brackets, as Python adds them: `my-generation (0.45s, gpt-4)`. */
const summarized = (name: unknown, parts: readonly unknown[]): unknown =>
	parts.length > 0 ? pyAddText(name, ` (${pyJoin(parts, ", ")})`) : name;

/**
 * An event's one-line summary for its node of the tree: its name, then
 * latency, time to first token, cost, model and error as it has them; an
 * evaluation's runtime and verdict. Python's value, which a malformed name
 * may make something other than text, as there.
 */
export function getEventSummary(event: Dict): unknown {
	const props = propertiesOf(event);
	const eventType = pythonGet(event, "event", "unknown");
	const isError = () =>
		pythonTruthy(pythonOr(pythonGet(props, "$ai_is_error"), pythonGet(props, "$ai_error")));

	if (eventType === "$ai_generation" || eventType === "$ai_embedding") {
		const generation = eventType === "$ai_generation";
		const name = pythonOr(
			pythonGet(props, "$ai_span_name"),
			pythonGet(props, "$ai_model"),
			generation ? "generation" : "embedding",
		);
		const parts: unknown[] = [];
		if (pythonGet(props, "$ai_latency") !== null) parts.push(formatLatency(props.$ai_latency));
		if (generation && pythonGet(props, "$ai_time_to_first_token") !== null)
			parts.push(`TTFT: ${formatLatency(props.$ai_time_to_first_token)}`);
		if (pythonGet(props, "$ai_total_cost_usd") !== null)
			parts.push(formatCost(props.$ai_total_cost_usd));
		if (pythonTruthy(pythonGet(props, "$ai_model"))) parts.push(props.$ai_model);
		if (isError()) parts.push("ERROR");
		return summarized(name, parts);
	}

	if (eventType === "$ai_span") {
		const parts: unknown[] = [];
		if (pythonGet(props, "$ai_latency") !== null) parts.push(formatLatency(props.$ai_latency));
		if (pythonTruthy(pythonGet(props, "$ai_is_error"))) parts.push("ERROR");
		return summarized(pythonGet(props, "$ai_span_name", "span"), parts);
	}

	if (eventType === "$ai_evaluation") {
		const result = pythonGet(props, "$ai_evaluation_result");
		const applicable = pythonGet(props, "$ai_evaluation_applicable");
		const runtime = pythonGet(props, "$ai_evaluation_runtime");
		const resultType = pythonGet(props, "$ai_evaluation_result_type");
		const parts: unknown[] = [];
		if (pythonTruthy(runtime)) parts.push(runtime);
		if (applicable === false || applicable === "false") parts.push("N/A");
		else if (
			resultType === "categorical" &&
			Array.isArray(pythonGet(props, "$ai_evaluation_categorical_result"))
		)
			parts.push(pythonStr(props.$ai_evaluation_categorical_result));
		else if (resultType === "numeric" && pythonGet(props, "$ai_evaluation_numeric_result") !== null)
			parts.push(pythonStr(props.$ai_evaluation_numeric_result));
		else if (result === true || result === "true") parts.push("true");
		else if (result === false || result === "false") parts.push("false");
		return summarized(pythonGet(props, "$ai_evaluation_name", "evaluation"), parts);
	}

	return eventType;
}

/**
 * A trace-level state under its label: messages as the input or output
 * section; text, a dict or a list as itself; a state that breaks them as
 * its `str()`.
 */
export function formatState(
	state: unknown,
	label: string,
	options?: FormatterOptions | null,
): string[] {
	if (!pythonTruthy(state)) return [];
	try {
		const first: unknown = Array.isArray(state) ? state[0] : undefined;
		if (isDict(first) && (holds(first, "role") || holds(first, "content"))) {
			const messages = state as unknown[];
			return label.includes("INPUT")
				? formatInputMessages(messages, options)
				: formatOutputMessages(null, messages, options);
		}
		const lines = ["", `${label}:`, ""];
		if (typeof state === "string") {
			extend(lines, truncateContent(state, options)[0]);
			return lines;
		}
		if (isDict(state) || Array.isArray(state)) {
			extend(lines, truncateContent(pythonJsonDumps(state, { indent: 2 }), options)[0]);
			return lines;
		}
		lines.push(pythonStr(state));
		return lines;
	} catch (error) {
		if (error instanceof RenderBudgetExceeded) throw error;
		return ["", `${label}:`, "", pythonStr(state)];
	}
}

/** The bracket an event's node opens with. */
function nodePrefixOf(eventType: unknown): string {
	if (eventType === "$ai_generation") return "[GEN]";
	if (eventType === "$ai_span") return "[SPAN]";
	if (eventType === "$ai_embedding") return "[EMBED]";
	if (eventType === "$ai_evaluation") return "[EVAL]";
	return "[EVENT]";
}

const EXPANDABLE_EVENTS = new Set([
	"$ai_generation",
	"$ai_span",
	"$ai_embedding",
	"$ai_evaluation",
]);

/**
 * One node's lines: its summary alone when collapsed or for an event with
 * no text; else its text, as a marker the trace view expands, or inline
 * beneath it for a model, its lines numbered with the whole trace's.
 */
function renderEventNode(
	event: Dict,
	summary: unknown,
	prefix: string,
	currentPrefix: string,
	childPrefix: string,
	options: FormatterOptions,
	collapsed: unknown,
	includeMarkers: unknown,
): string[] {
	const eventType = pythonGet(event, "event", "unknown");
	const eventId = pythonStr(pythonGet(event, "id", "unknown"));
	const nodePrefix = nodePrefixOf(eventType);
	const summaryText = pythonStr(summary);
	if (pythonTruthy(collapsed)) return [`${prefix}${currentPrefix}${nodePrefix} ${summaryText}`];
	if (typeof eventType !== "string" || !EXPANDABLE_EVENTS.has(eventType)) {
		if (pythonTruthy(includeMarkers))
			return [`${prefix}${currentPrefix}<<<EVENT_LINK|${eventId}|${nodePrefix}>>> ${summaryText}`];
		return [`${prefix}${currentPrefix}${nodePrefix} ${summaryText}`];
	}
	const eventOptions: FormatterOptions = optionsHold(options)
		? { ...options, include_line_numbers: false }
		: { include_line_numbers: false };
	const content = formatEventTextRepr(event, eventOptions);
	if (pythonTruthy(includeMarkers))
		return [
			`${prefix}${currentPrefix}<<<GEN_EXPANDABLE|${eventId}|${nodePrefix} ${summaryText}|${base64Utf8(content)}>>>`,
		];
	const lines = [`${prefix}${currentPrefix}[+] ${nodePrefix} ${summaryText}`];
	for (const line of content.split("\n")) lines.push(`${prefix}${childPrefix}    ${line}`);
	return lines;
}

/**
 * The hierarchy as an ASCII tree, `├─ ` and `└─ ` before each node and
 * `│  ` down each open branch, to `MAX_TREE_DEPTH` levels.
 */
export function renderTree(
	nodes: unknown,
	options?: FormatterOptions | null,
	prefix = "",
	isLast = true,
	depth = 0,
): string[] {
	const lines = new FormatterLines(options);
	if (depth > MAX_TREE_DEPTH) {
		lines.append(`${prefix}  [... max depth reached]`);
		return lines.lines;
	}
	const opts: FormatterOptions = optionsHold(options) ? options : {};
	const includeMarkers = option(opts, "include_markers", true);
	const collapsed = option(opts, "collapsed", false);
	const count = pyLen(nodes);
	pyIter(nodes).forEach((item, index) => {
		const isLastNode = index === count - 1;
		const currentPrefix = isLastNode ? "└─ " : "├─ ";
		const childPrefix = isLastNode ? "   " : "│  ";
		const node = asDict(item);
		// A node without an `event` is its own event.
		const event = asDict(pythonGet(node, "event", node));
		const children = pythonGet(node, "children", []);
		const summary = getEventSummary(event);
		lines.extend(
			renderEventNode(
				event,
				summary,
				prefix,
				currentPrefix,
				childPrefix,
				opts,
				collapsed,
				includeMarkers,
			),
		);
		if (pythonTruthy(children))
			lines.extend(renderTree(children, opts, prefix + childPrefix, isLastNode, depth + 1));
	});
	return lines.lines;
}

/**
 * A trace's text, and whether its lines were sampled to fit `max_length`:
 * its name and error; its tree of events, or, with none, its input and
 * output states. Under `max_render_length`, `RenderBudgetExceeded` the
 * moment it would run past it, line numbers counted.
 */
export function formatTraceTextRepr(
	trace: Record<string, unknown>,
	hierarchy: readonly unknown[] | null,
	options?: FormatterOptions | null,
): [string, boolean] {
	const lines = new FormatterLines(options);
	const props = propertiesOf(trace);

	// The name from its properties, else the API's camel-cased field, else the snake-cased one.
	const traceName = pythonOr(
		pythonGet(props, "$ai_span_name"),
		pythonGet(trace, "traceName"),
		pythonGet(trace, "trace_name"),
		"TRACE",
	);
	lines.append(pyUpper(traceName));
	lines.append("=".repeat(80));

	if (pythonTruthy(pythonGet(props, "$ai_error"))) {
		lines.append("");
		lines.append(SEPARATOR);
		lines.append("");
		lines.append("TRACE ERROR:");
		lines.append("");
		const error = props.$ai_error;
		lines.append(typeof error === "string" ? error : pythonJsonDumps(error, { indent: 2 }));
	}

	// The trace's own input and output only where there are no events: the tree tells the story.
	if (!pythonTruthy(hierarchy)) {
		const inputState = pythonOr(
			pythonGet(props, "$ai_input_state"),
			pythonGet(trace, "inputState"),
			pythonGet(trace, "input_state"),
		);
		const inputLines = formatState(inputState, "TRACE INPUT", options);
		if (inputLines.length > 0) {
			lines.append("");
			lines.append(SEPARATOR);
			lines.extend(inputLines);
		}
		const outputState = pythonOr(
			pythonGet(props, "$ai_output_state"),
			pythonGet(trace, "outputState"),
			pythonGet(trace, "output_state"),
		);
		const outputLines = formatState(outputState, "TRACE OUTPUT", options);
		if (outputLines.length > 0) {
			lines.append("");
			lines.append(SEPARATOR);
			lines.extend(outputLines);
		}
	} else {
		lines.append("");
		lines.append(SEPARATOR);
		lines.append("");
		lines.append("TRACE HIERARCHY:");
		lines.append("");
		lines.extend(renderTree(hierarchy, options));
	}

	let text = lines.text();
	if (optionsHold(options) && pythonTruthy(option(options, "include_line_numbers", false)))
		text = addLineNumbers(text);
	lines.checkLength(pythonLen(text));

	// Sampled to 2,000,000 characters unless asked otherwise, to fit a model's context.
	const maxLength = optionsHold(options)
		? option(options, "max_length", DEFAULT_MAX_LENGTH)
		: DEFAULT_MAX_LENGTH;
	let wasSampled = false;
	if (pythonTruthy(maxLength) && pythonLen(text) > (maxLength as number))
		[text, wasSampled] = reduceByUniformSampling(text, maxLength as number);
	return [sanitizeSurrogates(text), wasSampled];
}
