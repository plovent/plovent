/**
 * The tools a generation called, written onto it before it is stored.
 *
 * A `$ai_generation` whose `$ai_output_choices` hold tool calls gets
 * `$ai_tools_called`, their names in call order joined by commas, and
 * `$ai_tool_call_count`. What a trace list shows as a trace's tools is read
 * from these, so without them a trace has none unless its SDK said. A value
 * the SDK sent is kept, put in that comma form where it sent a list.
 *
 * The names are read from every shape the SDKs write:
 * - OpenAI's chat completions, `choices[].message.tool_calls[].function.name`,
 *   and the same without the `message` around it;
 * - OpenAI's Responses API, a flat `{type: "function_call", name}`;
 * - PostHog's normalized content, `{type: "function", function: {name}}`, and
 *   the Vercel AI SDK's and OpenTelemetry's `{type: "tool-call", function: {name}}`;
 * - Pydantic AI's OpenTelemetry parts, `{type: "tool_call", name}`;
 * - Anthropic's content, `{type: "tool_use", name}`;
 * - the OpenAI Agents SDK's Python repr, `ResponseFunctionToolCall(name='…')`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 938cae8f0d403267592e654158ea34577669c714:
 * nodejs/src/ingestion/pipelines/ai/tools/extract-tool-calls.ts and
 * tools/index.ts (`processAiToolCallExtraction`), without its metrics
 * counters. It takes the event, as PostHog's does, since only a
 * `$ai_generation`'s are read.
 */

import type { Properties } from "./cost-utils.ts";

export const MAX_TOOL_NAME_LENGTH = 200;
export const MAX_TOOLS_PER_EVENT = 100;

/** Output choices longer than this, as text, are not read for tool calls. */
export const MAX_OUTPUT_CHOICES_LENGTH = 500_000;

/** Text that a string of output choices holds if it holds a tool call: cheaper to look for than to parse. */
const TOOL_CALL_INDICATORS = ["tool_call", "tool_use", "function_call", '"function"', "tool-call"];

interface ToolCallItem {
	type?: unknown;
	name?: unknown;
	function?: { name?: unknown } | null;
}

interface OutputItem {
	type?: unknown;
	name?: unknown;
	content?: unknown;
	parts?: unknown;
	tool_calls?: unknown;
	message?: unknown;
}

/** A name as it is kept: trimmed, commas as underscores, 200 characters at most; null for a blank one. */
export function sanitizeToolName(name: string): string | null {
	let sanitized = name.trim();
	if (sanitized.length === 0) return null;
	sanitized = sanitized.replace(/,/g, "_");
	if (sanitized.length > MAX_TOOL_NAME_LENGTH) sanitized = sanitized.slice(0, MAX_TOOL_NAME_LENGTH);
	return sanitized;
}

function pushSanitized(names: string[], raw: string): void {
	const sanitized = sanitizeToolName(raw);
	if (sanitized !== null) names.push(sanitized);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

function functionName(item: ToolCallItem): string | null {
	const fn = item.function;
	return isObject(fn) && typeof fn.name === "string" && fn.name ? fn.name : null;
}

function extractFromToolCalls(toolCalls: unknown[], names: string[], cap: number): void {
	for (const call of toolCalls) {
		if (names.length >= cap) return;
		if (isObject(call)) {
			const name = functionName(call as ToolCallItem);
			if (name) pushSanitized(names, name);
		}
	}
}

function extractFromMessageParts(parts: unknown[], names: string[], cap: number): void {
	for (const part of parts) {
		if (names.length >= cap) return;
		if (!isObject(part)) continue;
		const item = part as ToolCallItem;
		const named = typeof item.name === "string" && item.name ? item.name : null;
		// Pydantic AI's OpenTelemetry parts, and Anthropic's content.
		if ((item.type === "tool_call" || item.type === "tool_use") && named) {
			pushSanitized(names, named);
		}
		// PostHog's normalized content, the Vercel AI SDK's and OpenTelemetry's.
		else if (item.type === "function" || item.type === "tool-call") {
			const name = functionName(item);
			if (name) pushSanitized(names, name);
		}
	}
}

/** `ResponseFunctionToolCall(… name='tool_name' …)`, from the OpenAI Agents SDK's Python repr. */
const PYTHON_REPR_TOOL_CALL = /ResponseFunctionToolCall\([^)]*name='([^']+)'/g;

function extractFromPythonRepr(raw: string): string[] {
	const names: string[] = [];
	for (const match of raw.matchAll(PYTHON_REPR_TOOL_CALL)) {
		if (names.length >= MAX_TOOLS_PER_EVENT) break;
		pushSanitized(names, match[1] as string);
	}
	return names;
}

/**
 * The tools called in output choices, in call order: none where there are
 * none, or the choices do not read. `rawString`, the choices as they were
 * sent, is read for the Python repr where nothing else is found.
 */
export function extractToolCallNames(outputChoices: unknown, rawString?: string): string[] {
	// Some SDKs store the whole API response: `{"choices": [...]}`.
	let choices = outputChoices;
	if (
		isObject(choices) &&
		!Array.isArray(choices) &&
		"choices" in choices &&
		Array.isArray(choices.choices)
	) {
		choices = choices.choices;
	}
	if (!Array.isArray(choices)) {
		return typeof rawString === "string" && rawString ? extractFromPythonRepr(rawString) : [];
	}
	const names: string[] = [];
	for (const choice of choices) {
		if (names.length >= MAX_TOOLS_PER_EVENT) break;
		if (!isObject(choice)) continue;
		const c = choice as OutputItem;
		// OpenAI's Responses API: a flat item.
		if (c.type === "function_call" && typeof c.name === "string" && c.name) {
			pushSanitized(names, c.name);
			continue;
		}
		const message = isObject(c.message) ? c.message : null;
		// Wrapped, `{message: {...}}`, or not.
		const holder: Record<string, unknown> = message ?? (c as Record<string, unknown>);
		if (Array.isArray(holder.tool_calls)) {
			extractFromToolCalls(holder.tool_calls, names, MAX_TOOLS_PER_EVENT);
		}
		if (Array.isArray(holder.content)) {
			extractFromMessageParts(holder.content, names, MAX_TOOLS_PER_EVENT);
		}
		if (Array.isArray(holder.parts)) {
			extractFromMessageParts(holder.parts, names, MAX_TOOLS_PER_EVENT);
		}
	}
	if (names.length === 0 && typeof rawString === "string" && rawString) {
		return extractFromPythonRepr(rawString);
	}
	return names;
}

function mayContainToolCalls(text: string): boolean {
	return TOOL_CALL_INDICATORS.some((indicator) => text.includes(indicator));
}

/**
 * A `$ai_tools_called` the SDK sent, in the comma form the views split: a
 * list, or a list as JSON text, each name sanitized; any other text as it
 * is. Null where nothing usable is left.
 */
function userToolsCalled(value: unknown): string | null {
	let names: unknown[] | null = null;
	if (Array.isArray(value)) {
		names = value;
	} else if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (Array.isArray(parsed)) names = parsed;
			} catch {
				// Not JSON: kept as the text it is.
			}
		}
		if (names === null) return value.trim().length > 0 ? value : null;
	} else {
		return String(value);
	}
	const sanitized: string[] = [];
	for (const name of names) {
		if (typeof name !== "string") continue;
		const clean = sanitizeToolName(name);
		if (clean !== null) sanitized.push(clean);
	}
	return sanitized.length > 0 ? sanitized.join(",") : null;
}

/**
 * `$ai_tools_called` and `$ai_tool_call_count` on a `$ai_generation`, from
 * its output choices, unless it sent them. In place; returns the event.
 */
export function processAiToolCallExtraction<
	T extends { event?: unknown; properties?: Properties | null },
>(event: T): T {
	const properties = event.properties;
	if (!properties || event.event !== "$ai_generation") return event;
	try {
		const sent = properties.$ai_tools_called;
		if (sent !== undefined && sent !== null) {
			const normalized = userToolsCalled(sent);
			if (normalized === null) {
				delete properties.$ai_tools_called;
				return event;
			}
			properties.$ai_tools_called = normalized;
			if (properties.$ai_tool_call_count === undefined || properties.$ai_tool_call_count === null) {
				properties.$ai_tool_call_count = normalized
					.split(",")
					.filter((name) => name.trim().length > 0).length;
			}
			return event;
		}
		const choices = properties.$ai_output_choices;
		if (choices === undefined || choices === null) return event;
		// Kept for the Python repr, which is no JSON.
		const raw = typeof choices === "string" ? choices : undefined;
		let parsed: unknown = choices;
		if (raw !== undefined) {
			if (raw.length > MAX_OUTPUT_CHOICES_LENGTH || !mayContainToolCalls(raw)) return event;
			try {
				parsed = JSON.parse(raw);
			} catch {
				parsed = undefined;
			}
		}
		const names = extractToolCallNames(parsed, raw);
		if (names.length === 0) return event;
		properties.$ai_tools_called = names.join(",");
		properties.$ai_tool_call_count = names.length;
		return event;
	} catch {
		return event;
	}
}
