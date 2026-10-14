/**
 * A span as text: PostHog's span formatter
 * (products/ai_observability/backend/text_repr/formatters/span_formatter.py
 * at 019dfc5109). Its name, its error, and its input and output states,
 * each read for what it holds: messages, LangGraph's tool call with its
 * context, a tool's result, or JSON; text written as a Python literal (a
 * Python SDK's `str()` of a dict) is read with `ast.literal_eval` and shown
 * as JSON.
 */

import { pythonGet, pythonTruthy } from "../messages.ts";
import { addLineNumbers } from "../textsampling.ts";
import { pythonJsonDumps, pythonStr } from "../python.ts";
import { MISSING_TOOL_OUTPUT_NOTE } from "./constants.ts";
import {
	type Dict,
	extend,
	extractPayloadText,
	FormatterLines,
	type FormatterOptions,
	formatMessagesArray,
	formatSingleToolCall,
	holds,
	isDict,
	option,
	optionsHold,
	propertiesOf,
	RenderBudgetExceeded,
	truncateContent,
} from "./message.ts";
import { pyJoin, PySyntaxError, pyUpper, PyValueError } from "./pytext.ts";
import { isPyDict, pyJsonDumps, pyLiteralEval } from "./pyvalue.ts";

/**
 * A state written as text: a dict or list written as a Python literal is
 * shown as JSON; anything else, or what does not parse, as the text. What
 * Python raises past `ValueError` and `SyntaxError` (an unhashable key, a
 * set JSON cannot write) goes up to the state's own catch.
 */
function formatStringState(state: string, options?: FormatterOptions | null): string[] {
	try {
		const parsed = pyLiteralEval(state);
		if (isPyDict(parsed) || Array.isArray(parsed))
			return truncateContent(pyJsonDumps(parsed, 2), options)[0];
	} catch (error) {
		if (!(error instanceof PyValueError || error instanceof PySyntaxError)) throw error;
	}
	return truncateContent(state, options)[0];
}

/** A list of messages, where the list's first item is one. */
function formatMessagesArrayState(
	state: readonly unknown[],
	options?: FormatterOptions | null,
): string[] | null {
	const first = state[0];
	if (isDict(first) && (holds(first, "role") || holds(first, "content")))
		return formatMessagesArray(state, options);
	return null;
}

/** LangGraph's `tool_call_with_context`: its state's messages and steps left, then the call. */
function formatToolCallWithContext(
	state: Dict,
	options?: FormatterOptions | null,
): string[] | null {
	if (pythonGet(state, "__type") !== "tool_call_with_context") return null;
	const lines: string[] = [];
	const nestedState = pythonGet(state, "state", {});
	const toolCall = pythonGet(state, "tool_call", {});
	if (isDict(nestedState)) {
		const messages = pythonGet(nestedState, "messages", []);
		if (Array.isArray(messages) && messages.length > 0)
			extend(lines, formatMessagesArray(messages, options));
		const remainingSteps = pythonGet(nestedState, "remaining_steps");
		if (remainingSteps !== null) lines.push("", `Remaining steps: ${pythonStr(remainingSteps)}`);
	}
	if (isDict(toolCall) && pythonTruthy(toolCall)) {
		lines.push("", "Tool Call:");
		lines.push(
			`  ${formatSingleToolCall(pythonGet(toolCall, "name", "unknown"), pythonGet(toolCall, "args", {}))}`,
		);
	}
	return lines;
}

/** A dict holding a list of messages. */
function formatDictWithMessages(state: Dict, options?: FormatterOptions | null): string[] | null {
	if (!holds(state, "messages")) return null;
	const messages = state.messages;
	if (Array.isArray(messages) && messages.length > 0) return formatMessagesArray(messages, options);
	return null;
}

/** A tool's result: `[TOOL RESULT] name (status)`, then its content as text, or that none was recorded. */
function formatToolResult(state: Dict, options?: FormatterOptions | null): string[] | null {
	if (pythonGet(state, "type") !== "tool") return null;
	const lines: string[] = [];
	const toolName = pythonGet(state, "name");
	const status = pythonGet(state, "status");
	const headerParts: unknown[] = ["[TOOL RESULT]"];
	if (pythonTruthy(toolName)) headerParts.push(toolName);
	if (pythonTruthy(status)) headerParts.push(`(${pythonStr(status)})`);
	lines.push(pyJoin(headerParts, " "));
	lines.push("");
	// Content is often a list of blocks, which `str()` would write as a Python repr.
	const text = extractPayloadText(pythonGet(state, "content", ""));
	if (text !== "") extend(lines, truncateContent(text, options)[0]);
	else lines.push(MISSING_TOOL_OUTPUT_NOTE);
	return lines;
}

function formatGenericJson(state: unknown, options?: FormatterOptions | null): string[] {
	return truncateContent(pythonJsonDumps(state, { indent: 2 }), options)[0];
}

const DICT_STATES = [formatToolCallWithContext, formatDictWithMessages, formatToolResult];

/** A state under its label, each shape to its formatter; a state that breaks them as its `str()`. */
function formatState(state: unknown, label: string, options?: FormatterOptions | null): string[] {
	if (!pythonTruthy(state)) return [];
	const lines = ["", `${label}:`, ""];
	try {
		if (typeof state === "string") {
			extend(lines, formatStringState(state, options));
			return lines;
		}
		if (Array.isArray(state)) {
			extend(lines, formatMessagesArrayState(state, options) ?? formatGenericJson(state, options));
			return lines;
		}
		if (isDict(state)) {
			for (const formatter of DICT_STATES) {
				const contentLines = formatter(state, options);
				if (contentLines !== null) {
					extend(lines, contentLines);
					return lines;
				}
			}
			extend(lines, formatGenericJson(state, options));
			return lines;
		}
		lines.push(pythonStr(state));
		return lines;
	} catch (error) {
		if (error instanceof RenderBudgetExceeded) throw error;
		lines.push(pythonStr(state));
		return lines;
	}
}

/** A span's text: its name, its error, its input and output states. */
export function formatSpanTextRepr(event: Dict, options?: FormatterOptions | null): string {
	const lines = new FormatterLines(options);
	const props = propertiesOf(event);
	lines.append(pyUpper(pythonGet(props, "$ai_span_name", "Span")));
	lines.append("=".repeat(80));

	if (pythonTruthy(pythonGet(props, "$ai_error"))) {
		lines.append("-".repeat(80));
		lines.append("");
		lines.append("ERROR:");
		lines.append("");
		const errorValue = props.$ai_error;
		if (typeof errorValue === "string") lines.append(errorValue);
		else if (isDict(errorValue)) lines.append(pythonJsonDumps(errorValue, { indent: 2 }));
		else lines.append(pythonStr(errorValue));
	}

	const inputLines = formatState(pythonGet(props, "$ai_input_state"), "INPUT STATE", options);
	if (inputLines.length > 0) {
		lines.append("-".repeat(80));
		lines.extend(inputLines);
	}
	const outputLines = formatState(pythonGet(props, "$ai_output_state"), "OUTPUT STATE", options);
	if (outputLines.length > 0) {
		lines.append("-".repeat(80));
		lines.extend(outputLines);
	}

	const text = lines.text();
	return optionsHold(options) && pythonTruthy(option(options, "include_line_numbers", false))
		? addLineNumbers(text)
		: text;
}
