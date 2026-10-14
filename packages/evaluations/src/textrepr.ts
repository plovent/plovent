/**
 * The text a trace or session judge grades: PostHog's text representation
 * formatters (products/ai_observability/backend/text_repr/formatters/ at
 * 019dfc5109), as `format_trace_for_judge` and `format_session_for_judge`
 * (posthog/temporal/ai_observability/run_trace_evaluation.py and
 * run_session_evaluation.py) call them: `llmTraceToFormatterFormat` turns a
 * trace into its metadata and its events, `formatTraceTextRepr` writes it,
 * under PostHog's `FormatterOptions` and render budget.
 *
 * The judges' input is a trace as PostHog's `LLMTrace` holds one
 * (`LlmTrace`): its id, name, session id, its `$ai_trace` event's input and
 * output states parsed, and every event but `$ai_trace` by time, each with
 * its uuid, event name, ISO timestamp and its properties whole.
 */

export { DEFAULT_MAX_LENGTH, MAX_TREE_DEPTH } from "./textrepr/constants.ts";
export { formatEventTextRepr, formatGenerationTextRepr } from "./textrepr/event.ts";
export {
	type FormatterOptions,
	hasMessageContent,
	RenderBudgetExceeded,
	sanitizeSurrogates,
} from "./textrepr/message.ts";
export {
	type FormatterEvent,
	type FormatterNode,
	formatTraceTextRepr,
	type LlmTrace,
	type LlmTraceEvent,
	llmTraceToFormatterFormat,
} from "./textrepr/trace.ts";
