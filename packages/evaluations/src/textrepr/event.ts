/**
 * One event as text: PostHog's event formatter
 * (products/ai_observability/backend/text_repr/formatters/event_formatter.py
 * at 019dfc5109). A generation reads in its natural order (its tools, its
 * input, its output, its error, an error's JSON shown as YAML-like lines);
 * an embedding its input and that a vector was made; an evaluation its
 * verdict and reasoning; a span goes to the span formatter.
 *
 * Left out: `format_event_text_repr_from_ai_events_row`, for callers that
 * read `ai_events`' separate columns. Plovent's trace read answers each
 * event's properties whole, its moved columns put back.
 */

import { pythonGet, pythonOr, pythonTruthy } from "../messages.ts";
import { pythonStr } from "../python.ts";
import { addLineNumbers } from "../textsampling.ts";
import { SEPARATOR } from "./constants.ts";
import {
	type Dict,
	FormatterLines,
	type FormatterOptions,
	formatInputMessages,
	formatOutputMessages,
	option,
	optionsHold,
	propertiesOf,
	sanitizeSurrogates,
} from "./message.ts";
import { PyValueError } from "./pytext.ts";
import { isPyDict, pyDictItems, pyJsonLoads, pyStr, pyTruthy } from "./pyvalue.ts";
import { formatSpanTextRepr } from "./span.ts";
import { formatTools } from "./tools.ts";

/** A dict, a list or a value as YAML-like lines: `key: value`, `- item`, two spaces a level. */
export function dictToYamlLines(value: unknown, indent = 0): string[] {
	const lines: string[] = [];
	const prefix = "  ".repeat(indent);
	const nested = (item: unknown) => isPyDict(item) || Array.isArray(item);
	if (isPyDict(value)) {
		for (const [key, item] of pyDictItems(value)) {
			if (nested(item)) {
				lines.push(`${prefix}${pyStr(key)}:`);
				for (const line of dictToYamlLines(item, indent + 1)) lines.push(line);
			} else lines.push(`${prefix}${pyStr(key)}: ${pyStr(item)}`);
		}
	} else if (Array.isArray(value)) {
		for (const item of value) {
			if (nested(item)) {
				lines.push(`${prefix}-`);
				for (const line of dictToYamlLines(item, indent + 1)) lines.push(line);
			} else lines.push(`${prefix}- ${pyStr(item)}`);
		}
	} else lines.push(`${prefix}${pyStr(value)}`);
	return lines;
}

/**
 * The `ERROR:` section, where `$ai_error` or `$ai_is_error` is set: an
 * error that is a dict, or JSON text of one, as YAML-like lines; any other
 * as its text.
 */
function formatErrorSection(props: Dict): string[] {
	const lines: string[] = [];
	if (!pythonTruthy(pythonOr(pythonGet(props, "$ai_error"), pythonGet(props, "$ai_is_error"))))
		return lines;
	lines.push("", SEPARATOR, "", "ERROR:", "");
	const errorValue = pythonGet(props, "$ai_error");
	if (pythonTruthy(errorValue)) {
		let parsedDict: unknown = null;
		if (typeof errorValue === "string") {
			try {
				const parsed = pyJsonLoads(errorValue);
				if (isPyDict(parsed)) parsedDict = parsed;
			} catch (error) {
				// `json.JSONDecodeError` and the `ValueError` of an int too long to read.
				if (!(error instanceof PyValueError)) throw error;
			}
		} else if (isPyDict(errorValue)) parsedDict = errorValue;
		if (pyTruthy(parsedDict)) for (const line of dictToYamlLines(parsedDict)) lines.push(line);
		else lines.push(pyStr(errorValue));
	} else lines.push("An error occurred (no details available)");
	lines.push("");
	return lines;
}

/** Line numbers on a section's text, where the options ask for them. */
const numbered = (text: string, options?: FormatterOptions | null): string =>
	optionsHold(options) && pythonTruthy(option(options, "include_line_numbers", false))
		? addLineNumbers(text)
		: text;

/** A generation's text, in its natural order: tools, input, output, error. */
export function formatGenerationTextRepr(event: Dict, options?: FormatterOptions | null): string {
	const lines = new FormatterLines(options);
	const props = propertiesOf(event);

	const toolsLines = formatTools(pythonGet(props, "$ai_tools"), options);
	if (toolsLines.length > 0) {
		lines.append(SEPARATOR);
		lines.extend(toolsLines);
	}

	const inputLines = formatInputMessages(pythonGet(props, "$ai_input"), options);
	if (inputLines.length > 0) {
		if (!lines.isEmpty) lines.append("");
		lines.append(SEPARATOR);
		lines.extend(inputLines);
	}

	// A judge grading the answer reads it whole, while its input history may be cut.
	const outputOptions =
		optionsHold(options) && pythonTruthy(option(options, "preserve_generation_output", undefined))
			? { ...options, truncated: false }
			: options;
	const outputLines = formatOutputMessages(
		pythonGet(props, "$ai_output"),
		pythonGet(props, "$ai_output_choices"),
		outputOptions,
	);
	if (outputLines.length > 0) {
		if (!lines.isEmpty) lines.append("");
		lines.append(SEPARATOR);
		lines.extend(outputLines);
	}

	const errorLines = formatErrorSection(props);
	if (errorLines.length > 0) {
		if (!lines.isEmpty) lines.append("");
		lines.extend(errorLines);
	}

	return numbered(lines.text(), options);
}

/** An embedding's text: its input, and that a vector was made (none is stored). */
export function formatEmbeddingTextRepr(event: Dict, options?: FormatterOptions | null): string {
	const lines = new FormatterLines(options);
	const props = propertiesOf(event);

	const inputLines = formatInputMessages(pythonGet(props, "$ai_input"), options);
	if (inputLines.length > 0) {
		lines.append(SEPARATOR);
		lines.extend(inputLines);
	}
	if (!lines.isEmpty) lines.append("");
	lines.append(SEPARATOR);
	lines.append("");
	lines.append("OUTPUT:");
	lines.append("");
	lines.append("Embedding vector generated");
	lines.append("");

	const errorLines = formatErrorSection(props);
	if (errorLines.length > 0) {
		lines.append("");
		lines.extend(errorLines);
	}

	return numbered(lines.text(), options);
}

/**
 * An evaluation's text: its name, its result (`true`, `false`, `N/A`,
 * `Skipped`, a score or categories), the runtime that judged it, and its
 * reasoning. A Hog evaluation is deterministic and an LLM judge's verdict a
 * model's, so the model is named.
 */
export function formatEvaluationTextRepr(event: Dict, options?: FormatterOptions | null): string {
	const lines = new FormatterLines(options);
	const props = propertiesOf(event);
	const evalName = pythonGet(props, "$ai_evaluation_name", "Unknown evaluation");
	const result = pythonGet(props, "$ai_evaluation_result");
	const applicable = pythonGet(props, "$ai_evaluation_applicable");
	const reasoning = pythonGet(props, "$ai_evaluation_reasoning");
	const runtime = pythonGet(props, "$ai_evaluation_runtime");
	const model = pythonGet(props, "$ai_evaluation_model");
	const skipped = pythonGet(props, "$ai_evaluation_skipped");
	const resultType = pythonGet(props, "$ai_evaluation_result_type");

	let resultText: string;
	if (skipped === true || skipped === "true") resultText = "Skipped";
	else if (applicable === false || applicable === "false") resultText = "N/A";
	else if (
		resultType === "categorical" &&
		Array.isArray(pythonGet(props, "$ai_evaluation_categorical_result"))
	)
		resultText = pythonStr(props.$ai_evaluation_categorical_result);
	else if (resultType === "numeric" && pythonGet(props, "$ai_evaluation_numeric_result") !== null)
		resultText = pythonStr(props.$ai_evaluation_numeric_result);
	else if (result === true || result === "true") resultText = "true";
	else if (result === false || result === "false") resultText = "false";
	else resultText = "UNKNOWN";

	if (runtime === "llm_judge" && pythonTruthy(model))
		resultText = `${resultText} (llm_judge/${pythonStr(model)})`;
	else if (pythonTruthy(runtime)) resultText = `${resultText} (${pythonStr(runtime)})`;

	lines.append(SEPARATOR);
	lines.append("");
	lines.append(
		pythonTruthy(reasoning)
			? `EVALUATION: ${pythonStr(evalName)} | Result: ${resultText} | Reasoning: ${pythonStr(reasoning)}`
			: `EVALUATION: ${pythonStr(evalName)} | Result: ${resultText}`,
	);
	lines.append("");

	return numbered(lines.text(), options);
}

/** Any event's text, by its type: a generation's for a generation and anything unknown. */
export function formatEventTextRepr(event: Dict, options?: FormatterOptions | null): string {
	const eventType = pythonGet(event, "event");
	let text: string;
	if (eventType === "$ai_span") text = formatSpanTextRepr(event, options);
	else if (eventType === "$ai_embedding") text = formatEmbeddingTextRepr(event, options);
	else if (eventType === "$ai_evaluation") text = formatEvaluationTextRepr(event, options);
	else text = formatGenerationTextRepr(event, options);
	return sanitizeSurrogates(text);
}
