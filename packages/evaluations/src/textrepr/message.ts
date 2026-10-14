/**
 * A generation's messages as text: PostHog's message formatter
 * (products/ai_observability/backend/text_repr/formatters/message_formatter.py
 * at 019dfc5109), less `add_line_numbers` and `reduce_by_uniform_sampling`,
 * which `textsampling.ts` holds. Each message is a numbered `[n] ROLE`
 * section: its text, content blocks read whatever API wrote them (Chat
 * Completions, Anthropic, Vercel, OpenAI's Responses API items, which keep
 * their payload outside `content`), its tool calls as signatures; and long
 * content cut in the middle.
 *
 * Its options are PostHog's `FormatterOptions`, by PostHog's names, and its
 * render budget PostHog's: `max_render_length` makes each list of lines
 * refuse to grow past it, `RenderBudgetExceeded` telling the judge to try
 * again with less. Where PostHog raises on a malformed value and catches
 * it, this throws and catches the same; where PostHog's catch-all turns a
 * message it cannot format into its text, this does too.
 */

import { pythonGet, pythonOr, pythonTruthy, flattenPartsMessage } from "../messages.ts";
import { pythonJsonDumps, pythonStr, pythonValueRepr } from "../python.ts";
import { pythonLen } from "../textsampling.ts";
import {
	CHAT_COMPLETIONS_MESSAGE_KEYS,
	DEFAULT_TRUNCATE_BUFFER,
	MAX_RESPONSES_FIELD_CHARS,
	MAX_UNABLE_TO_PARSE_REPR_LENGTH,
	MAX_UNPARSED_DISPLAY_LENGTH,
	MISSING_REASONING_NOTE,
	MISSING_TOOL_OUTPUT_NOTE,
	MISSING_TOOLS_NOTE,
	PLAIN_TEXT_BLOCK_TYPES,
	RESPONSES_ITEM_METADATA_KEYS,
	RESPONSES_TOOL_CALL_TYPES,
	RESPONSES_TOOL_OUTPUT_TYPES,
	SPECIAL_BLOCK_TYPES,
} from "./constants.ts";
import {
	base64Utf8,
	LONE_SURROGATE,
	PyAttributeError,
	pyIsBlank,
	pyIter,
	pyLen,
	pySlice,
	PyTypeError,
	pyTypeName,
	PyValueError,
	withCommas,
} from "./pytext.ts";
import {
	isPyDict,
	JsonDecodeError,
	pyDictItems,
	pyJsonDumps,
	pyJsonLoads,
	pyStr,
	pyTruthy,
} from "./pyvalue.ts";
import { formatTools } from "./tools.ts";

export type Dict = Record<string, unknown>;

/** How text is formatted: PostHog's `FormatterOptions`, by its names. */
export interface FormatterOptions {
	/** Cut long content in the middle (default true). */
	truncated?: boolean;
	/** Keep a generation's output whole while its input is cut, for a judge grading the answer. */
	preserve_generation_output?: boolean;
	/** How many characters a cut keeps, half at each end (default 1,000). */
	truncate_buffer?: number;
	/** The trace view's expandable markers (default true), rather than plain text for a model. */
	include_markers?: boolean;
	/** Only the tree's structure (default false). */
	collapsed?: boolean;
	/** Prefix each line with its number (default false). */
	include_line_numbers?: boolean;
	/** The longest a trace's text may run before its lines are sampled; null for no bound. */
	max_length?: number | null;
	/** Refuse, with `RenderBudgetExceeded`, to render past this many characters at all. */
	max_render_length?: number;
	/** Tool lists longer than this collapse to a count (default 5): read by the tools section. */
	tools_collapse_threshold?: number;
}

/** The whole text cannot fit `max_render_length`: the caller tries again with less. */
export class RenderBudgetExceeded extends Error {
	override name = "RenderBudgetExceeded";
}

/** Python's truth of an options dict: one that holds anything. */
export const optionsHold = (
	options: FormatterOptions | null | undefined,
): options is FormatterOptions =>
	options !== null &&
	options !== undefined &&
	Object.values(options).some((value) => value !== undefined);

/** Python's `options.get(key, default)`. */
export function option(
	options: FormatterOptions | null | undefined,
	key: keyof FormatterOptions,
	fallback: unknown,
): unknown {
	const value = options?.[key];
	return value === undefined ? fallback : value;
}

/** Python's `isinstance(value, dict)` for a JSON value. */
export const isDict = (value: unknown): value is Dict =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** Python's `key in dict`: a key held, its value null included. */
export const holds = (dict: Dict, key: string): boolean =>
	Object.hasOwn(dict, key) && dict[key] !== undefined;

/** A dict as Python's `.get` needs one: anything else has no `.get`. */
export function asDict(value: unknown): Dict {
	if (!isDict(value))
		throw new PyAttributeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
	return value;
}

/** An event's `properties`, which every section reads with `.get`. */
export const propertiesOf = (event: Dict): Dict => asDict(pythonGet(event, "properties", {}));

/** `list.extend`, without spreading a long list into a call's arguments. */
export function extend(target: string[], lines: readonly string[]): void {
	for (const line of lines) target.push(line);
}

const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g");

/**
 * Text UTF-8 can encode: each lone surrogate, half an emoji left by a cut or
 * captured so, becomes U+FFFD. A model reads the result as prose, so the
 * replacement character is a better loss than an escape.
 */
export function sanitizeSurrogates(text: string): string {
	return LONE_SURROGATE.test(text) ? text.replace(LONE_SURROGATES, "\uFFFD") : text;
}

/**
 * PostHog's `FormatterLines`: lines that, under a render budget, refuse to
 * add up past it, each made encodable as it comes, a newline counted
 * between each two.
 */
export class FormatterLines {
	readonly lines: string[] = [];
	private readonly maxLength: number | null;
	private length = 0;

	constructor(options?: FormatterOptions | null) {
		const max = optionsHold(options) ? options.max_render_length : undefined;
		this.maxLength = max === undefined || max === null ? null : max;
	}

	checkLength(length: number): void {
		if (this.maxLength !== null && length > this.maxLength) throw new RenderBudgetExceeded();
	}

	append(line: string): void {
		if (this.maxLength === null) {
			this.lines.push(line);
			return;
		}
		const clean = sanitizeSurrogates(line);
		this.length += pythonLen(clean) + (this.lines.length > 0 ? 1 : 0);
		this.checkLength(this.length);
		this.lines.push(clean);
	}

	extend(lines: readonly string[]): void {
		for (const line of lines) this.append(line);
	}

	get isEmpty(): boolean {
		return this.lines.length === 0;
	}

	text(): string {
		return this.lines.join("\n");
	}
}

/**
 * Content cut in the middle where it is longer than `truncate_buffer`, half
 * the buffer kept at each end: around a marker the trace view expands,
 * holding the middle in base64, or a note of how much was cut, for a
 * model. And whether it was cut.
 */
export function truncateContent(
	content: string,
	options?: FormatterOptions | null,
): [string[], boolean] {
	const shouldTruncate = option(options, "truncated", true);
	const maxLength = option(options, "truncate_buffer", DEFAULT_TRUNCATE_BUFFER) as number;
	const useMarkers = option(options, "include_markers", true);
	const length = pythonLen(content);
	if (!pythonTruthy(shouldTruncate) || length <= maxLength) return [[content], false];
	const half = Math.floor(maxLength / 2);
	const firstPart = pySlice(content, 0, half);
	const lastPart = pySlice(content, -half);
	const truncatedChars = length - maxLength;
	if (pythonTruthy(useMarkers)) {
		const middle = base64Utf8(pySlice(content, half, -half));
		return [[firstPart, "", `<<<TRUNCATED|${middle}|${truncatedChars}>>>`, "", lastPart], true];
	}
	return [[`${firstPart}\n\n... (${truncatedChars} chars truncated) ...\n\n${lastPart}`], true];
}

/** Python's `json.loads(value)`, which takes text only. */
function jsonLoadsOf(value: unknown): unknown {
	if (typeof value !== "string")
		throw new PyTypeError(
			`the JSON object must be str, bytes or bytearray, not ${pyTypeName(value)}`,
		);
	return pyJsonLoads(value);
}

/**
 * A tool call as a signature: `name(key=json, …)` from a dict or JSON
 * text of one, the arguments as they are where they are anything else.
 */
export function formatSingleToolCall(name: unknown, args: unknown): string {
	let parsed: unknown = null;
	if (isPyDict(args)) parsed = args;
	else if (typeof args === "string" && args !== "") {
		try {
			parsed = pyJsonLoads(args);
		} catch (error) {
			// What is not JSON is shown raw; Python lets any other error through.
			if (!(error instanceof JsonDecodeError)) throw error;
		}
	}
	const label = pyStr(name);
	if (pyTruthy(parsed) && isPyDict(parsed)) {
		const entries = pyDictItems(parsed);
		if (entries.length > 0)
			return `${label}(${entries.map(([key, value]) => `${pyStr(key)}=${pyJsonDumps(value)}`).join(", ")})`;
		return `${label}()`;
	}
	if (pythonTruthy(args)) return `${label}(${pyStr(args)})`;
	return `${label}()`;
}

/** A message's tool calls, OpenAI's (`function: {name, arguments}`) or LangChain's (`name`, `args`). */
export function formatToolCalls(toolCalls: unknown): string[] {
	const lines = [`Tool calls: ${pyLen(toolCalls)}`];
	for (const toolCall of pyIter(toolCalls)) {
		// Some SDKs record a bare string.
		if (!isDict(toolCall)) {
			lines.push(`  - ${pythonStr(toolCall)}`);
			continue;
		}
		const fn = pythonGet(toolCall, "function");
		const [name, args] = isDict(fn)
			? [pythonGet(fn, "name", "unknown"), pythonGet(fn, "arguments", "")]
			: [pythonGet(toolCall, "name", "unknown"), pythonGet(toolCall, "args", "")];
		lines.push(`  - ${formatSingleToolCall(name, args)}`);
	}
	return lines;
}

/** Tool calls held in content blocks: `{type: "tool-call" | "function", function: {...}}`. */
export function extractToolCallsFromContent(content: unknown): Array<{ function: Dict }> {
	if (!Array.isArray(content)) return [];
	const toolCalls: Array<{ function: Dict }> = [];
	for (const block of content) {
		if (!isDict(block) || !holds(block, "type") || !holds(block, "function")) continue;
		const fn = block.function;
		if ((block.type === "tool-call" || block.type === "function") && isDict(fn))
			toolCalls.push({ function: fn });
	}
	return toolCalls;
}

/** A dict's `type` where it is text: a payload may hold any JSON there. */
function stringType(message: Dict): string | null {
	const type = pythonGet(message, "type");
	return typeof type === "string" ? type : null;
}

/** A value's `repr()`, cut to its first 500 characters and marked where it was cut. */
function reprPreview(content: unknown): string {
	const repr = pythonValueRepr(content);
	const head = pySlice(repr, 0, MAX_UNABLE_TO_PARSE_REPR_LENGTH);
	return pythonLen(repr) > MAX_UNABLE_TO_PARSE_REPR_LENGTH ? `${head}...` : head;
}

/**
 * Text out of content of any shape: a string as it is; a dict's `text`,
 * else its `content`, else its JSON; a list's blocks, each block's text
 * under a `[TYPE]` label where its type is not already plain text, a blank
 * line between; anything else its `repr()`, the first 500 characters.
 */
export function safeExtractText(content: unknown): string {
	try {
		if (typeof content === "string") return content;
		if (isDict(content)) {
			if (holds(content, "text")) return pythonStr(content.text);
			if (holds(content, "content")) return safeExtractText(content.content);
			return pythonJsonDumps(content);
		}
		if (Array.isArray(content)) {
			const textParts: string[] = [];
			content.forEach((item, index) => {
				if (isDict(item)) {
					const itemType = stringType(item);
					// A tool result keeps its text under `content`.
					const textValue = pythonOr(pythonGet(item, "text"), pythonGet(item, "content"));
					if (!pythonTruthy(textValue)) return;
					if (index > 0 && textParts.length > 0) textParts.push("");
					if (itemType && !PLAIN_TEXT_BLOCK_TYPES.has(itemType)) {
						textParts.push(`[${itemType.toUpperCase()}]`);
						textParts.push("");
					}
					textParts.push(pythonStr(textValue));
				} else if (typeof item === "string") {
					if (index > 0 && textParts.length > 0) textParts.push("");
					textParts.push(item);
				}
			});
			if (textParts.length > 0) return textParts.join("\n");
		}
		return reprPreview(content);
	} catch {
		return pySlice(pythonValueRepr(content), 0, MAX_UNABLE_TO_PARSE_REPR_LENGTH);
	}
}

/** Whether a block is a tool call or function that renders as a signature. */
function isSpecialBlock(block: unknown): boolean {
	if (!isDict(block)) return false;
	const type = stringType(block);
	if (type !== null && SPECIAL_BLOCK_TYPES.has(type)) return true;
	return holds(block, "content") && isDict(block.content) && holds(block.content, "toolName");
}

/**
 * A tool block as a signature: Vercel's `tool-call` (`toolName`, `input`),
 * Anthropic's `tool_use` (`name`, `input`, or the `partial_json` streamed
 * in its place), a `content` holding a call or its result. A `function`
 * block is skipped (null): its call is shown with the tool calls.
 */
function formatSpecialBlock(block: Dict): string | null {
	const blockType = pythonGet(block, "type");
	if (blockType === "tool-call")
		return formatSingleToolCall(
			pythonGet(block, "toolName", "unknown"),
			pythonGet(block, "input", {}),
		);
	if (blockType === "tool_use") {
		let toolInput = pythonGet(block, "input", {});
		if (!pythonTruthy(toolInput) && holds(block, "partial_json")) {
			try {
				toolInput = jsonLoadsOf(block.partial_json);
			} catch (error) {
				if (!(error instanceof PyTypeError || error instanceof PyValueError)) throw error;
			}
		}
		return formatSingleToolCall(pythonGet(block, "name", "unknown"), toolInput);
	}
	if (blockType === "function") return null;
	if (holds(block, "content")) {
		const blockContent = block.content;
		if (isDict(blockContent) && holds(blockContent, "toolName"))
			return formatSingleToolCall(
				pythonGet(blockContent, "toolName", "unknown"),
				pythonGet(blockContent, "args", ""),
			);
		if (isDict(blockContent) && holds(blockContent, "result"))
			return `[Tool result: ${pythonStr(pythonGet(blockContent, "toolName", "unknown"))}]`;
	}
	return safeExtractText(block);
}

/** Content's text, its tool blocks as signatures between the text. */
export function extractTextContent(content: unknown): string {
	if (Array.isArray(content) && content.some(isSpecialBlock)) {
		const textParts: string[] = [];
		for (const block of content) {
			if (isDict(block)) {
				const formatted = formatSpecialBlock(block);
				if (formatted !== null && formatted !== "") textParts.push(formatted);
			} else if (typeof block === "string") textParts.push(block);
		}
		if (textParts.length > 0) return textParts.join("\n\n");
	}
	return safeExtractText(content);
}

/**
 * A tool's payload as text, `""` only where nothing was recorded: a zero or
 * a false is a result, where None and an empty container are none.
 */
export function extractPayloadText(payload: unknown): string {
	if (payload === null || payload === undefined) return "";
	if (typeof payload === "string") return payload;
	if ((Array.isArray(payload) || isDict(payload)) && !pythonTruthy(payload)) return "";
	return extractTextContent(payload);
}

/**
 * Whether a dict is an OpenAI Responses API item: a `type` and none of a
 * Chat Completions message's keys, its type not plain text. Matching the
 * shape, not a list of types, renders a tool OpenAI adds later too.
 */
function isResponsesItem(message: Dict): boolean {
	const itemType = pythonGet(message, "type");
	if (!pythonTruthy(itemType) || CHAT_COMPLETIONS_MESSAGE_KEYS.some((key) => holds(message, key)))
		return false;
	return typeof itemType !== "string" || !PLAIN_TEXT_BLOCK_TYPES.has(itemType);
}

/**
 * A Responses item as a signature: its JSON `arguments` parsed into
 * keywords, a custom tool's freeform `input` as it is.
 */
function formatCallSignature(message: Dict): string {
	const name = pythonStr(
		pythonOr(pythonGet(message, "name"), pythonGet(message, "type"), "unknown"),
	);
	const args = pythonGet(message, "arguments");
	if (args !== null) return formatSingleToolCall(name, args);
	return `${name}(${pythonStr(pythonOr(pythonGet(message, "input"), ""))})`;
}

/**
 * A payload with each string longer than 2,000 characters replaced by a
 * note of its length: an unrecognized item's field may be a base64 image.
 */
function capLongStrings(value: unknown): unknown {
	if (typeof value === "string") {
		const length = pythonLen(value);
		return length > MAX_RESPONSES_FIELD_CHARS ? `[${withCommas(length)} chars not shown]` : value;
	}
	if (isDict(value))
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, capLongStrings(item)]),
		);
	if (Array.isArray(value)) return value.map(capLongStrings);
	return value;
}

/** An item of a type with no branch of its own, from its fields: a signature, then what else it holds. */
function formatResponsesItemFields(message: Dict, options?: FormatterOptions | null): string[] {
	const signature = formatCallSignature(message);
	const status = pythonGet(message, "status");
	const parts = [pythonTruthy(status) ? `${signature} (${pythonStr(status)})` : signature];
	const payload = Object.fromEntries(
		Object.entries(message).filter(([key]) => !RESPONSES_ITEM_METADATA_KEYS.has(key)),
	);
	if (pythonTruthy(payload)) parts.push(pythonJsonDumps(capLongStrings(payload), { indent: 2 }));
	return truncateContent(parts.join("\n"), options)[0];
}

/**
 * One Responses API item's lines, or null where the message is not one, so
 * the caller reads its `content`: their payloads sit outside `content`,
 * where reading it alone would print each header and nothing under it.
 */
function formatResponsesItem(message: Dict, options?: FormatterOptions | null): string[] | null {
	const itemType = stringType(message);
	if (itemType !== null && RESPONSES_TOOL_CALL_TYPES.has(itemType))
		return truncateContent(formatCallSignature(message), options)[0];
	if (itemType !== null && RESPONSES_TOOL_OUTPUT_TYPES.has(itemType)) {
		const output = pythonGet(message, "output");
		const text = extractPayloadText(output === null ? pythonGet(message, "content") : output);
		if (text === "") return [MISSING_TOOL_OUTPUT_NOTE];
		return truncateContent(text, options)[0];
	}
	if (itemType === "reasoning") {
		const text = extractPayloadText(
			pythonOr(pythonGet(message, "summary"), pythonGet(message, "content")),
		);
		// Reasoning often comes encrypted, with no summary to read.
		if (text === "") return [MISSING_REASONING_NOTE];
		return truncateContent(text, options)[0];
	}
	if (itemType === "additional_tools") {
		// A catalog of tens of thousands of characters: the tools section collapses a long one.
		const lines = formatTools(pythonGet(message, "tools"), options);
		return lines.length > 0 ? lines : [MISSING_TOOLS_NOTE];
	}
	if (itemType !== null && SPECIAL_BLOCK_TYPES.has(itemType)) {
		const formatted = formatSpecialBlock(message);
		if (formatted) return truncateContent(formatted, options)[0];
	}
	if (isResponsesItem(message)) return formatResponsesItemFields(message, options);
	return null;
}

/** A Responses API answer's items (`{object: "response", output: [...]}`), or null. */
function extractResponsesOutputItems(value: unknown): unknown[] | null {
	if (!isDict(value) || pythonGet(value, "object") !== "response") return null;
	const output = pythonGet(value, "output");
	return Array.isArray(output) ? output : null;
}

/** What sits under a message's header: its Responses item or its content, then its tool calls. */
function formatMessageBody(message: Dict, options?: FormatterOptions | null): string[] {
	const lines: string[] = [];
	const responsesLines = formatResponsesItem(message, options);
	const content = pythonGet(message, "content", "");
	if (responsesLines !== null) extend(lines, responsesLines);
	else if (pythonTruthy(content)) {
		const text = extractTextContent(content);
		if (text !== "") extend(lines, truncateContent(text, options)[0]);
	}
	const toolCalls = pythonGet(message, "tool_calls", []);
	if (pythonTruthy(toolCalls)) {
		lines.push("");
		extend(lines, formatToolCalls(toolCalls));
	}
	return lines;
}

/** Messages with each OpenTelemetry `parts` message flattened in place. */
function* flattenPartsMessages(messages: readonly unknown[]): Generator {
	for (const message of messages) {
		if (isDict(message)) yield* flattenPartsMessage(message);
		else yield message;
	}
}

/**
 * A message's body, or where its payload breaks the shapes read above, its
 * text: one malformed message does not stop the rest rendering.
 */
function safeFormatMessageBody(message: Dict, options?: FormatterOptions | null): string[] {
	try {
		return formatMessageBody(message, options);
	} catch (error) {
		if (error instanceof RenderBudgetExceeded) throw error;
		return truncateContent(safeExtractText(message), options)[0];
	}
}

/**
 * Output choices as messages: OpenAI's (`choice.message`) and Anthropic's
 * (the choice is the message), a content block's tool calls taken as the
 * message's, a Responses item passed as it is.
 */
function normalizeOutputMessages(choices: readonly unknown[]): Dict[] {
	const messages: Dict[] = [];
	for (const choice of choices) {
		if (!isDict(choice)) continue;
		// The Responses API's items have no role and no content; they are formatted as they are.
		if (isResponsesItem(choice)) {
			messages.push(choice);
			continue;
		}
		let message = pythonGet(choice, "message");
		if (!pythonTruthy(message) || !isDict(message)) {
			if (holds(choice, "role") || holds(choice, "content")) message = choice;
			else continue;
		}
		const held = message as Dict;
		let toolCalls = pythonGet(held, "tool_calls", []);
		const content = pythonGet(held, "content", "");
		const contentToolCalls = extractToolCallsFromContent(content);
		if (contentToolCalls.length > 0) toolCalls = contentToolCalls;
		const normalized: Dict = {
			role: pythonGet(held, "role", "assistant"),
			content,
			tool_calls: toolCalls,
		};
		// Parts are flattened later, as each message is formatted.
		if (holds(held, "parts")) normalized.parts = held.parts;
		messages.push(normalized);
	}
	return messages;
}

/**
 * Whether messages render anything a judge could grade: a header, or text
 * that is only whitespace, is nothing.
 */
export function hasMessageContent(
	messages: readonly unknown[],
	{ isOutput = false }: { isOutput?: boolean } = {},
): boolean {
	const listed = isOutput ? normalizeOutputMessages(messages) : messages;
	for (const message of flattenPartsMessages(listed)) {
		if (!isDict(message)) continue;
		for (const line of safeFormatMessageBody(message, { truncated: false, include_markers: false }))
			if (!pyIsBlank(line)) return true;
	}
	return false;
}

/**
 * Messages as `[n] ROLE` sections, a separator between each two: the core
 * every section of a generation, span or trace shares. A message that is no
 * dict is skipped, its number with it.
 */
export function formatMessagesArray(
	messages: readonly unknown[],
	options?: FormatterOptions | null,
): string[] {
	const lines = new FormatterLines(options);
	let needsSeparator = false;
	let index = 0;
	for (const message of flattenPartsMessages(messages)) {
		const number = ++index;
		if (needsSeparator) {
			lines.append("");
			lines.append("-".repeat(80));
		}
		needsSeparator = isDict(message);
		if (!isDict(message)) continue;
		// SDKs record roles that are not text.
		const role = pythonStr(
			pythonOr(pythonGet(message, "role"), pythonGet(message, "type"), "unknown"),
		);
		lines.append("");
		lines.append(`[${number}] ${role.toUpperCase()}`);
		lines.append("");
		lines.extend(safeFormatMessageBody(message, options));
	}
	return lines.lines;
}

/** A generation's `INPUT:` section: text, messages, or what else it is as JSON. */
export function formatInputMessages(aiInput: unknown, options?: FormatterOptions | null): string[] {
	const lines: string[] = [];
	if (!pythonTruthy(aiInput)) return lines;
	lines.push("", "INPUT:");
	if (typeof aiInput === "string") {
		lines.push("");
		extend(lines, truncateContent(aiInput, options)[0]);
		return lines;
	}
	if (Array.isArray(aiInput)) {
		extend(lines, formatMessagesArray(aiInput, options));
		return lines;
	}
	lines.push("", `[Unparsed input format: ${pyTypeName(aiInput)}]`);
	let json = pythonJsonDumps(aiInput);
	if (pythonLen(json) > MAX_UNPARSED_DISPLAY_LENGTH)
		json = `${pySlice(json, 0, MAX_UNPARSED_DISPLAY_LENGTH)}...`;
	lines.push(json);
	return lines;
}

/**
 * A generation's `OUTPUT:` section: a Responses API answer's items; else
 * `$ai_output` text; else its choices, unwrapped from `{choices: [...]}`.
 */
export function formatOutputMessages(
	aiOutput: unknown,
	aiOutputChoices: unknown,
	options?: FormatterOptions | null,
): string[] {
	const lines: string[] = [];
	// An empty item list falls through, so a recorded `$ai_output` string still renders.
	const responsesItems = pythonOr(
		extractResponsesOutputItems(aiOutputChoices),
		extractResponsesOutputItems(aiOutput),
	);
	if (pythonTruthy(responsesItems)) {
		lines.push("", "OUTPUT:");
		extend(lines, formatMessagesArray(responsesItems as unknown[], options));
		return lines;
	}
	if (pythonTruthy(aiOutput) && typeof aiOutput === "string") {
		lines.push("", "OUTPUT:", "");
		extend(lines, truncateContent(aiOutput, options)[0]);
		return lines;
	}
	let choices = aiOutputChoices;
	if (
		pythonTruthy(aiOutputChoices) &&
		isDict(aiOutputChoices) &&
		holds(aiOutputChoices, "choices") &&
		Array.isArray(aiOutputChoices.choices)
	)
		choices = aiOutputChoices.choices;
	if (Array.isArray(choices) && choices.length > 0) {
		const messages = normalizeOutputMessages(choices);
		if (messages.length > 0) {
			lines.push("", "OUTPUT:");
			extend(lines, formatMessagesArray(messages, options));
		}
	}
	return lines;
}
