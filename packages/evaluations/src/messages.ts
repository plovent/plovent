/**
 * What an LLM judge reads of a generation's messages and tools: PostHog's
 * `extract_text_from_messages` and `format_tool_definitions`
 * (posthog/temporal/ai_observability/message_utils.py at 019dfc5109), and
 * `flatten_parts_message`, which they run first
 * (products/ai_observability/backend/text_repr/formatters/otel_parts.py).
 * A conversation becomes a `role: text` line a message, a tool call
 * `[tool_call {id}: name(args)]` and a tool's result `tool[{id}]: …`, so
 * the judge can pair them; a tool catalog becomes a `- name: description
 * (arg, optional?)` line a tool.
 *
 * What these write is the judge's prompt, so Python's text is kept to the
 * character: `str()` of a dict or list is its `repr()`, `json.dumps`
 * escapes everything past ASCII, and a value is true or false as Python's
 * `or` and `if` take it, an empty string, list or dict false. Where PostHog
 * raises on an input, this raises too, so a run fails where PostHog's does.
 */

import { pythonJsonDumps, pythonStr } from "./python.ts";

type Dict = Record<string, unknown>;

/** Python's `isinstance(value, dict)`, for a JSON value. */
const isDict = (value: unknown): value is Dict =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Whether a dict holds a key, as Python's `key in dict` asks: its own keys
 * only, a null value held. JSON has no `undefined`, so one is a key not
 * held.
 */
const holds = (dict: Dict, key: string): boolean =>
	Object.hasOwn(dict, key) && dict[key] !== undefined;

/**
 * Python's truth of a JSON value, as `or`, `not` and `if` take it: `None`,
 * `False`, zero and an empty string, list or dict are false, and anything
 * else true, NaN too, which JavaScript takes as false.
 */
export function pythonTruthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false) return false;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

/** Python's `a or b or …`: the first true value, else the last. */
export function pythonOr(...values: unknown[]): unknown {
	for (const value of values.slice(0, -1)) if (pythonTruthy(value)) return value;
	return values.at(-1);
}

/** Python's `dict.get(key, default)`: a key held answers its value, null included. */
export const pythonGet = (dict: Dict, key: string, fallback: unknown = null): unknown =>
	holds(dict, key) ? dict[key] : fallback;

/** The name Python's error gives a JSON scalar's type, a number's as `pythonNumber` reads it. */
const pythonTypeName = (value: unknown): string => {
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number")
		return Number.isInteger(value) && Math.abs(value) < 1e16 ? "int" : "float";
	return typeof value;
};

/**
 * A message as text: a string as it is, a list a line a message, a single
 * message as a list of one. A list's items that are neither messages nor
 * strings are skipped; a message with nothing in it writes no line.
 */
export function extractTextFromMessages(messages: unknown): string {
	if (!pythonTruthy(messages)) return "";
	if (typeof messages === "string") return messages;
	const formattedParts: string[] = [];
	if (Array.isArray(messages)) {
		for (const message of messages) {
			if (isDict(message)) {
				for (const flattened of flattenPartsMessage(message)) {
					const rendered = renderMessage(flattened);
					if (rendered !== null) formattedParts.push(rendered);
				}
			} else if (typeof message === "string") formattedParts.push(message);
		}
		return formattedParts.join("\n");
	}
	// A single message renders as a list of one does, so its role and its
	// tool call id reach the judge whatever the wrapper. PostHog reads any
	// other value as a dict, and raises: a number or a boolean here.
	if (!isDict(messages))
		throw new TypeError(`'${pythonTypeName(messages)}' object has no attribute 'get'`);
	for (const flattened of flattenPartsMessage(messages)) {
		const rendered = renderMessage(flattened);
		if (rendered !== null) formattedParts.push(rendered);
	}
	return formattedParts.join("\n");
}

/** One message as a `role: body` line; null for an empty one, which the caller skips. */
function renderMessage(message: Dict): string | null {
	const role = pythonGet(message, "role", "");
	const text = extractContentText(pythonGet(message, "content", ""));
	const toolCallsText = formatToolCalls(pythonGet(message, "tool_calls"));
	const rendered = [text, toolCallsText].filter((part) => part !== "").join(" ");

	// A tool's result names the call it answers, so the judge can pair them:
	// without it, a flow of several tool calls loses which result is whose.
	let roleLabel = role;
	if (role === "tool") {
		const toolCallId = pythonGet(message, "tool_call_id");
		if (pythonTruthy(toolCallId)) roleLabel = `tool[${pythonStr(toolCallId)}]`;
	}

	if (rendered !== "")
		return pythonTruthy(roleLabel) ? `${pythonStr(roleLabel)}: ${rendered}` : rendered;
	// A role with nothing to say keeps its place in the conversation: a tool
	// that returned nothing still answered.
	if (pythonTruthy(roleLabel)) return `${pythonStr(roleLabel)}:`;
	// Data that is not a chat message, most often a structured output
	// captured by hand (`{"entities": [...]}`), is written as JSON, so the
	// judge reads the answer rather than an empty `Output:`.
	if (pythonTruthy(message)) return pythonJsonDumps(message);
	return null;
}

/**
 * A message's content as text: a string as it is; a list of blocks each
 * block's `text`, else its `content`, else the block itself, as `str()`
 * writes them, joined by spaces; anything else as `str()` writes it. A
 * judge can read messy JSON, but not an empty string.
 */
export function extractContentText(content: unknown): string {
	if (!pythonTruthy(content)) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const textParts: string[] = [];
		for (const block of content) {
			if (isDict(block)) {
				if (holds(block, "text")) textParts.push(pythonStr(block.text));
				else if (holds(block, "content")) textParts.push(pythonStr(block.content));
				else textParts.push(pythonStr(block));
			} else if (typeof block === "string") textParts.push(block);
		}
		return textParts.join(" ");
	}
	return pythonStr(content);
}

/**
 * An assistant's `tool_calls`, OpenAI's shape, each as `[tool_call {id}:
 * name(args)]`. They sit beside the content rather than in it, so a
 * message that only calls a tool would otherwise vanish from what the
 * judge reads. A call without a name is skipped.
 */
function formatToolCalls(toolCalls: unknown): string {
	if (!Array.isArray(toolCalls)) return "";
	const parts: string[] = [];
	for (const toolCall of toolCalls) {
		if (!isDict(toolCall)) continue;
		const fn = pythonGet(toolCall, "function", {});
		if (!isDict(fn)) continue;
		const name = pythonGet(fn, "name");
		if (!pythonTruthy(name)) continue;
		const args = pythonGet(fn, "arguments", "");
		const callId = pythonGet(toolCall, "id");
		const prefix = pythonTruthy(callId) ? `tool_call ${pythonStr(callId)}` : "tool_call";
		parts.push(
			`[${prefix}: ${pythonStr(name)}(${typeof args === "string" ? args : pythonJsonDumps(args)})]`,
		);
	}
	return parts.join(" ");
}

/** The keys a tool's response may be under, in the order they are read. */
const RESPONSE_KEYS = ["response", "result", "server_tool_call_response"] as const;

/**
 * An OpenTelemetry GenAI message (`{role, parts: [...]}`, as `/i/v0/ai/otel`
 * keeps `gen_ai.input.messages` and `gen_ai.output.messages`) as the flat
 * chat messages the rest reads, as the trace view's `otel.yaml` recipe
 * flattens them: text parts joined into `content`; tool calls, a provider's
 * server tool calls too, into `tool_calls`; and each tool response,
 * reasoning, media and compaction part a message after it. A response is
 * read from `response`, else the `result` the specification's example
 * showed for ten months, else `server_tool_call_response`.
 *
 * Only a message with a string role and a list of parts is flattened, so a
 * structured output with a `parts` array of its own still reaches the JSON
 * fallback; one that already has content or tool calls passes as it is.
 */
export function flattenPartsMessage(message: Dict): Dict[] {
	const parts = pythonGet(message, "parts");
	const role = pythonGet(message, "role");
	if (typeof role !== "string" || !Array.isArray(parts)) return [message];
	if (pythonTruthy(pythonGet(message, "content")) || pythonTruthy(pythonGet(message, "tool_calls")))
		return [message];

	const textChunks: string[] = [];
	const toolCalls: Dict[] = [];
	const followups: Dict[] = [];
	for (const part of parts) {
		if (!isDict(part)) continue;
		const partType = pythonGet(part, "type");
		if (partType === "text") {
			const content = pythonGet(part, "content");
			if (typeof content === "string" && content !== "") textChunks.push(content);
		} else if (partType === "tool_call" || partType === "server_tool_call") {
			// A server tool call's payload, its own shape, stands for the arguments.
			const argumentsKey = partType === "tool_call" ? "arguments" : "server_tool_call";
			toolCalls.push({
				id: pythonGet(part, "id"),
				function: {
					name: pythonGet(part, "name", ""),
					arguments: pythonGet(part, argumentsKey, ""),
				},
			});
		} else if (partType === "tool_call_response" || partType === "server_tool_call_response") {
			const key = RESPONSE_KEYS.find((candidate) => pythonGet(part, candidate) !== null);
			const response = key === undefined ? "" : part[key];
			// Its own message, so the result is paired with its call as `tool[{id}]:`.
			followups.push({
				role: "tool",
				content: typeof response === "string" ? response : pythonJsonDumps(response),
				tool_call_id: pythonGet(part, "id"),
			});
		} else if (partType === "reasoning") {
			const reasoning = pythonGet(part, "content");
			if (typeof reasoning === "string" && reasoning !== "")
				followups.push({ role: "thinking", content: reasoning });
		} else if (partType === "blob" || partType === "uri" || partType === "file") {
			followups.push({ role, content: mediaPartMarker(partType, part) });
		} else if (partType === "compaction") {
			const summary = pythonGet(part, "content");
			followups.push({
				role,
				content:
					typeof summary === "string" && summary !== "" ? summary : "[conversation compacted]",
			});
		}
	}

	// The message's other keys stay where they were, as a dict copy keeps them.
	const primary: Dict = Object.fromEntries(
		Object.entries(message).filter(([key]) => key !== "parts"),
	);
	if (textChunks.length > 0) primary.content = textChunks.join(" ");
	if (toolCalls.length > 0) primary.tool_calls = toolCalls;

	// An empty primary is kept only where nothing follows it: a message whose
	// parts made nothing still holds its `role:` slot, as an empty flat
	// message does, but no blank line goes before follow-ups.
	const flattened: Dict[] = [];
	if (textChunks.length > 0 || toolCalls.length > 0 || followups.length === 0)
		flattened.push(primary);
	flattened.push(...followups);
	return flattened;
}

/**
 * A media part as a bracketed marker (`[image]`, `[image: {uri}]`,
 * `[file: {id}]`): the trace view shows images, but to a judge a base64
 * payload is only noise.
 */
function mediaPartMarker(partType: "blob" | "uri" | "file", part: Dict): string {
	const given = pythonGet(part, "modality");
	const modality = typeof given === "string" && given !== "" ? given : "media";
	if (partType === "blob") return `[${modality}]`;
	if (partType === "uri") {
		const uri = pythonGet(part, "uri");
		return typeof uri === "string" && uri !== "" ? `[${modality}: ${uri}]` : `[${modality}]`;
	}
	const fileId = pythonGet(part, "file_id");
	return typeof fileId === "string" && fileId !== "" ? `[file: ${fileId}]` : "[file]";
}

/**
 * A generation's `$ai_tools` as a line a tool, so a judge asked whether the
 * agent picked the right tool knows which it could have picked. Takes
 * OpenAI's `[{type: "function", function: {name, description,
 * parameters}}]`, Anthropic's `[{name, description, input_schema}]`,
 * Gemini's `functionDeclarations` and a `{name: spec}` mapping; anything
 * else is written as JSON, or as `str()` writes it, rather than dropped.
 */
export function formatToolDefinitions(tools: unknown): string {
	if (!pythonTruthy(tools)) return "";
	if (typeof tools === "string") return tools;

	let specs = tools;
	if (isDict(tools)) {
		// One spec (it has `function`, `name` or Gemini's
		// `functionDeclarations`), or a mapping of names to specs, a spec
		// named by its key where it names itself no other way.
		specs =
			holds(tools, "function") || holds(tools, "name") || holds(tools, "functionDeclarations")
				? [tools]
				: Object.entries(tools).map(([key, spec]) =>
						isDict(spec) ? { ...spec, name: pythonOr(pythonGet(spec, "name"), key) } : spec,
					);
	}
	if (!Array.isArray(specs)) return pythonJsonDumps(specs);

	const parts: string[] = [];
	for (const tool of specs) {
		if (!isDict(tool)) {
			parts.push(pythonStr(tool));
			continue;
		}
		// Gemini declares several functions in one tool: a line each.
		const declarations = pythonGet(tool, "functionDeclarations");
		for (const entry of Array.isArray(declarations) ? declarations : [tool]) {
			if (!isDict(entry)) {
				parts.push(pythonStr(entry));
				continue;
			}
			const rendered = formatSingleToolDefinition(entry);
			if (rendered !== "") parts.push(rendered);
		}
	}
	return parts.join("\n");
}

/**
 * One tool as `- name: description (params)`, each field read from OpenAI's
 * nested `function` first, then from the tool itself; a tool with no name
 * is written as JSON.
 */
function formatSingleToolDefinition(tool: Dict): string {
	const fnRaw = pythonGet(tool, "function");
	const fn: Dict = isDict(fnRaw) ? fnRaw : {};
	const name = pythonOr(pythonGet(fn, "name"), pythonGet(tool, "name"), "");
	const description = pythonOr(pythonGet(fn, "description"), pythonGet(tool, "description"), "");
	// The schema's key by provider: `parameters` for OpenAI and Gemini,
	// `input_schema` for Anthropic, `inputSchema` for OpenAI's camel-cased
	// Responses API.
	const parameters = pythonOr(
		pythonGet(fn, "parameters"),
		pythonGet(tool, "parameters"),
		pythonGet(tool, "input_schema"),
		pythonGet(tool, "inputSchema"),
	);
	if (!pythonTruthy(name)) return pythonJsonDumps(tool);

	let line = `- ${pythonStr(name)}`;
	if (pythonTruthy(description)) line += `: ${pythonStr(description)}`;
	const paramsSummary = compactParams(parameters);
	if (paramsSummary !== "") line += ` (${paramsSummary})`;
	return line;
}

/**
 * A JSON schema's parameters as `arg1, arg2?, arg3`, `?` marking those not
 * required. Their names are what a judge needs to tell whether a tool was
 * called with the right information, and a catalog's whole schemas can push
 * the prompt past the model's context.
 */
function compactParams(parameters: unknown): string {
	if (!isDict(parameters)) return "";
	const properties = pythonGet(parameters, "properties");
	if (!isDict(properties) || !pythonTruthy(properties)) return "";
	const required = pythonOr(pythonGet(parameters, "required"), []);
	const requiredSet = new Set<unknown>();
	if (Array.isArray(required)) {
		for (const item of required) {
			// PostHog builds a `set`, which refuses what cannot be hashed.
			if (Array.isArray(item) || isDict(item)) {
				const kind = Array.isArray(item) ? "list" : "dict";
				throw new TypeError(`cannot use '${kind}' as a set element (unhashable type: '${kind}')`);
			}
			requiredSet.add(item);
		}
	}
	return Object.keys(properties)
		.map((key) => (requiredSet.has(key) ? key : `${key}?`))
		.join(", ");
}
