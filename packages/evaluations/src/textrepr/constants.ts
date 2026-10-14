/**
 * The text representation formatters' constants: PostHog's
 * products/ai_observability/backend/text_repr/formatters/constants.py at
 * 019dfc5109, less the sampling ones `textsampling.ts` holds.
 */

/** Characters kept at each end of content cut short. */
export const DEFAULT_TRUNCATE_BUFFER = 1000;
/** How much of an input of no known shape is shown, as JSON. */
export const MAX_UNPARSED_DISPLAY_LENGTH = 500;
/** How much of a value's `repr()` stands for it where no text can be read out of it. */
export const MAX_UNABLE_TO_PARSE_REPR_LENGTH = 500;

/**
 * The longest a trace's text runs before lines are sampled: 2,000,000
 * characters, which fits a model's context even at two characters a token.
 */
export const DEFAULT_MAX_LENGTH = 2_000_000;

/** Tool lists longer than this collapse to a count. */
export const DEFAULT_TOOLS_COLLAPSE_THRESHOLD = 5;

/**
 * OpenAI Responses API items keep their payload outside `content`: tool
 * calls in `arguments` or `input`, results in `output`, reasoning in
 * `summary`. Reading only `content` would print their headers and nothing
 * under them.
 */
export const RESPONSES_TOOL_CALL_TYPES: ReadonlySet<string> = new Set([
	"function_call",
	"custom_tool_call",
]);
export const RESPONSES_TOOL_OUTPUT_TYPES: ReadonlySet<string> = new Set([
	"function_call_output",
	"custom_tool_call_output",
]);
/** An unrecognized item's fields its signature line shows, which its dump of the rest leaves out. */
export const RESPONSES_ITEM_METADATA_KEYS: ReadonlySet<string> = new Set([
	"type",
	"id",
	"call_id",
	"name",
	"arguments",
	"input",
	"status",
	"encrypted_content",
]);
/** Any of these makes a dict a Chat Completions message rather than a Responses item. */
export const CHAT_COMPLETIONS_MESSAGE_KEYS: readonly string[] = ["role", "content", "tool_calls"];
/** Blocks already plain text, which a `[TYPE]` label would only restate. */
export const PLAIN_TEXT_BLOCK_TYPES: ReadonlySet<string> = new Set([
	"text",
	"input_text",
	"output_text",
	"summary_text",
]);
/** Tool blocks of other APIs that `formatSpecialBlock` renders as a signature. */
export const SPECIAL_BLOCK_TYPES: ReadonlySet<string> = new Set([
	"tool-call",
	"tool_use",
	"function",
]);

/**
 * An unrecognized item dumps its own fields, and one may be a base64 image
 * or a screenshot: a field longer than this is shown by its size.
 */
export const MAX_RESPONSES_FIELD_CHARS = 2000;

/**
 * Placeholders for what an event never carried, so a judge can tell a tool
 * that returned nothing from a payload that was not recorded.
 */
export const MISSING_TOOL_OUTPUT_NOTE = "[tool output not recorded]";
export const MISSING_REASONING_NOTE = "[reasoning summary not recorded]";
export const MISSING_TOOLS_NOTE = "[tool catalog not recorded]";

/** How deep a trace's tree is drawn. */
export const MAX_TREE_DEPTH = 10;

/** The line between sections. */
export const SEPARATOR = "-".repeat(80);
