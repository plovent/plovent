/**
 * OTel GenAI attributes as PostHog's `$ai_*` properties.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/attribute-mapping.ts. PostHog's
 * Prometheus counters are left out — among them the count of message parts no
 * renderer handles, which changes nothing about the event. Lookups in the
 * name tables use `Object.hasOwn` where PostHog uses `in`, so a request type or
 * event name of `constructor` is not found on the object's prototype.
 */

import type { OtelEvent } from "./convert.ts";
import { usableStopReason } from "./middleware/stop-reason.ts";

const ATTRIBUTE_MAP: Record<string, string> = {
	"gen_ai.input.messages": "$ai_input",
	"gen_ai.output.messages": "$ai_output_choices",
	"gen_ai.tool.definitions": "$ai_tools",
	"gen_ai.usage.input_tokens": "$ai_input_tokens",
	"gen_ai.usage.output_tokens": "$ai_output_tokens",
	"gen_ai.usage.cache_read.input_tokens": "$ai_cache_read_input_tokens",
	"gen_ai.usage.cache_creation.input_tokens": "$ai_cache_creation_input_tokens",
	"gen_ai.response.model": "$ai_model",
	"gen_ai.provider.name": "$ai_provider",
	"server.address": "$ai_base_url",
	"telemetry.sdk.name": "$ai_lib",
	"telemetry.sdk.version": "$ai_lib_version",
	$otel_span_name: "$ai_span_name",
};

const FALLBACK_ATTRIBUTE_MAP: Record<string, string> = {
	"gen_ai.system": "$ai_provider",
	"gen_ai.request.model": "$ai_model",
	"gen_ai.usage.prompt_tokens": "$ai_input_tokens",
	"gen_ai.usage.completion_tokens": "$ai_output_tokens",
};

const STRIP_ATTRIBUTES = new Set([
	"telemetry.sdk.language",
	"gen_ai.operation.name",
	"posthog.ai.debug",
	"user.id",
	"posthog.distinct_id",
	"llm.request.type",
]);

const JSON_PARSE_PROPERTIES = new Set(["$ai_input", "$ai_output_choices", "$ai_tools"]);

// Older OTel GenAI spec emits messages as span events rather than
// `gen_ai.input.messages` / `gen_ai.output.messages` attributes. Logfire
// serializes those span events into a single `events` span attribute.
const OLDER_SPEC_INPUT_EVENT_NAMES: Record<string, string> = {
	"gen_ai.system.message": "system",
	"gen_ai.user.message": "user",
	"gen_ai.assistant.message": "assistant",
	"gen_ai.tool.message": "tool",
};
const OLDER_SPEC_CHOICE_EVENT_NAME = "gen_ai.choice";

// Upper bound on the serialized size of an older-spec `events` attribute that
// will be parsed; past it, parsing a pathological payload costs more than it is worth.
const MAX_OLDER_SPEC_EVENTS_LENGTH = 500_000;

// A groups map is a handful of short group-type → key pairs, so this is generous.
const MAX_GROUPS_LENGTH = 10_000;

const REQUEST_TYPE_TO_EVENT: Record<string, string> = {
	chat: "$ai_generation",
	completion: "$ai_generation",
	embedding: "$ai_embedding",
	embeddings: "$ai_embedding",
};

function reclassifyByRequestType(event: OtelEvent): void {
	if (event.event !== "$ai_span") return;
	const requestType = event.properties?.["llm.request.type"];
	if (typeof requestType === "string" && Object.hasOwn(REQUEST_TYPE_TO_EVENT, requestType)) {
		event.event = REQUEST_TYPE_TO_EVENT[requestType] as string;
	}
}

export function mapOtelAttributes(event: OtelEvent): void {
	if (!event.properties) return;
	const props = event.properties;

	reclassifyByRequestType(event);

	for (const [otelKey, phKey] of Object.entries(ATTRIBUTE_MAP)) {
		if (props[otelKey] !== undefined) {
			let value = props[otelKey];
			if (JSON_PARSE_PROPERTIES.has(phKey) && typeof value === "string") {
				try {
					value = JSON.parse(value);
				} catch {
					// Keep original string value if parsing fails
				}
			}
			props[phKey] = value;
			delete props[otelKey];
		}
	}

	for (const [otelKey, phKey] of Object.entries(FALLBACK_ATTRIBUTE_MAP)) {
		if (props[otelKey] !== undefined && props[phKey] === undefined) {
			props[phKey] = props[otelKey];
		}
		delete props[otelKey];
	}

	convertOlderSpecEvents(props);
	convertSystemInstructions(props);
	normalizeGroups(props);

	computeLatency(props);
	promoteRootSpanToTrace(event);

	for (const key of STRIP_ATTRIBUTES) delete props[key];
}

function normalizeGroups(props: Record<string, unknown>): void {
	if (typeof props.$groups !== "string") return;
	if (props.$groups.length > MAX_GROUPS_LENGTH) {
		delete props.$groups;
		return;
	}
	try {
		const parsed: unknown = JSON.parse(props.$groups);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			props.$groups = parsed;
		}
	} catch {
		// Keep the original string.
	}
}

function computeLatency(props: Record<string, unknown>): void {
	const startStr = props.$otel_start_time_unix_nano;
	const endStr = props.$otel_end_time_unix_nano;

	if (typeof startStr === "string" && typeof endStr === "string") {
		try {
			const start = BigInt(startStr);
			const end = BigInt(endStr);
			if (end > start) props.$ai_latency = Number(end - start) / 1_000_000_000;
		} catch {
			// Ignore malformed nanosecond timestamps
		}
	}

	delete props.$otel_start_time_unix_nano;
	delete props.$otel_end_time_unix_nano;
}

function promoteRootSpanToTrace(event: OtelEvent): void {
	if (event.event === "$ai_span" && !event.properties?.$ai_parent_id) event.event = "$ai_trace";
}

type Parsed = { outcome: "parsed"; entries: Record<string, unknown>[] } | { outcome: "failed" };

function parseOlderSpecEventsAttribute(raw: unknown): Parsed {
	let value: unknown = raw;
	if (typeof value === "string") {
		if (value.length > MAX_OLDER_SPEC_EVENTS_LENGTH) return { outcome: "failed" };
		try {
			value = JSON.parse(value);
		} catch {
			return { outcome: "failed" };
		}
	}
	if (!Array.isArray(value)) return { outcome: "failed" };
	const entries = value.filter(
		(item): item is Record<string, unknown> =>
			typeof item === "object" && item !== null && !Array.isArray(item),
	);
	return { outcome: "parsed", entries };
}

function reconstructInputMessage(
	entry: Record<string, unknown>,
	eventName: string,
): Record<string, unknown> | null {
	const role =
		typeof entry.role === "string" ? entry.role : OLDER_SPEC_INPUT_EVENT_NAMES[eventName];
	if (!role) return null;
	const message: Record<string, unknown> = { role };
	if ("content" in entry) message.content = entry.content;
	if ("tool_calls" in entry) message.tool_calls = entry.tool_calls;
	if ("tool_call_id" in entry) message.tool_call_id = entry.tool_call_id;
	return message;
}

function reconstructOutputChoice(entry: Record<string, unknown>): Record<string, unknown> | null {
	// Emit flat messages (matching newer-spec `gen_ai.output.messages`). The older
	// spec reports `finish_reason` on the choice rather than on the message, so carry
	// it onto the flat message, which is where the middlewares' stop-reason lift reads it.
	const finishReason = usableStopReason(entry.finish_reason);
	if (
		typeof entry.message === "object" &&
		entry.message !== null &&
		!Array.isArray(entry.message)
	) {
		// Shallow-copy so the output does not share references with the parsed payload.
		const message = { ...(entry.message as Record<string, unknown>) };
		if (finishReason !== undefined && message.finish_reason === undefined) {
			message.finish_reason = finishReason;
		}
		return message;
	}
	if ("role" in entry || "content" in entry || "tool_calls" in entry) {
		const message: Record<string, unknown> = {};
		if ("role" in entry) message.role = entry.role;
		if ("content" in entry) message.content = entry.content;
		if ("tool_calls" in entry) message.tool_calls = entry.tool_calls;
		if (finishReason !== undefined) message.finish_reason = finishReason;
		return message;
	}
	return null;
}

// Gemini's OTel auto-instrumentor emits the system prompt as a top-level
// `gen_ai.system_instructions` attribute (a string or a parts array like
// `[{type:'text', content:'...'}]`) rather than as a `role:'system'` entry
// inside `gen_ai.input.messages`. Promote it into `$ai_input` as a leading
// system message so the conversation view sees it.
function convertSystemInstructions(props: Record<string, unknown>): void {
	if (!("gen_ai.system_instructions" in props)) return;

	try {
		const raw = props["gen_ai.system_instructions"];
		if (raw === undefined || raw === null) return;

		let value: unknown = raw;
		if (typeof value === "string") {
			if (value.length > MAX_OLDER_SPEC_EVENTS_LENGTH) return;
			try {
				value = JSON.parse(value);
			} catch {
				// Keep the original string — it's already the system text.
			}
		}

		let text: string;
		if (typeof value === "string") {
			text = value;
		} else if (Array.isArray(value)) {
			text = value
				.filter(
					(part): part is { type: string; content: unknown } =>
						typeof part === "object" &&
						part !== null &&
						"type" in part &&
						(part as { type: unknown }).type === "text",
				)
				.map((part) => (typeof part.content === "string" ? part.content : ""))
				.filter((s) => s.length > 0)
				.join("\n\n");
		} else {
			try {
				text = JSON.stringify(value);
			} catch {
				text = String(value);
			}
		}

		if (!text) return;

		const systemMessage = { role: "system", content: text };
		const existing = props.$ai_input;
		if (Array.isArray(existing)) {
			const first: unknown = existing[0];
			const firstIsSystem =
				typeof first === "object" &&
				first !== null &&
				(first as { role?: unknown }).role === "system";
			if (!firstIsSystem) props.$ai_input = [systemMessage, ...existing];
		} else if (existing === undefined) {
			props.$ai_input = [systemMessage];
		}
		// A non-array `$ai_input` set upstream is left alone.
	} catch {
		// Never let a malformed attribute break the rest of the mapping.
	} finally {
		delete props["gen_ai.system_instructions"];
	}
}

function convertOlderSpecEvents(props: Record<string, unknown>): void {
	if (!("events" in props)) return;

	try {
		const parsed = parseOlderSpecEventsAttribute(props.events);
		if (parsed.outcome !== "parsed") return;

		const inputs: { message: Record<string, unknown>; index: number; order: number }[] = [];
		const choices: Record<string, unknown>[] = [];

		for (let order = 0; order < parsed.entries.length; order++) {
			const entry = parsed.entries[order] as Record<string, unknown>;
			const eventName = typeof entry["event.name"] === "string" ? entry["event.name"] : undefined;
			if (!eventName) continue;

			if (Object.hasOwn(OLDER_SPEC_INPUT_EVENT_NAMES, eventName)) {
				const message = reconstructInputMessage(entry, eventName);
				if (message) {
					const index =
						typeof entry["gen_ai.message.index"] === "number"
							? entry["gen_ai.message.index"]
							: Number.NaN;
					inputs.push({ message, index, order });
				}
			} else if (eventName === OLDER_SPEC_CHOICE_EVENT_NAME) {
				const choice = reconstructOutputChoice(entry);
				if (choice) choices.push(choice);
			}
		}

		// Only populate what the attribute maps above did not already set — strictly
		// `=== undefined`, so null or an empty array counts as set.
		if (inputs.length > 0 && props.$ai_input === undefined) {
			const allIndexed = inputs.every((i) => Number.isFinite(i.index));
			// Comparator avoids subtraction so extreme indices cannot overflow float precision.
			const sorted = allIndexed
				? [...inputs].sort(
						(a, b) => (a.index > b.index ? 1 : a.index < b.index ? -1 : 0) || a.order - b.order,
					)
				: inputs;
			props.$ai_input = sorted.map((i) => i.message);
		}

		if (choices.length > 0 && props.$ai_output_choices === undefined) {
			props.$ai_output_choices = choices;
		}
	} catch {
		// Never let malformed data break the rest of the mapping pipeline.
	} finally {
		// Every exit path strips it, so a raw `events` string never leaks forward.
		delete props.events;
	}
}
