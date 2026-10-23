/**
 * How much a trace or session evaluation may read, in bytes: PostHog's
 * payload budget (posthog/temporal/ai_observability/evaluation_payload.py at
 * 019dfc5109). A count of events is a poor proxy for what a run holds —
 * 2,500 one-line events and 2,500 near-limit ones are the same count — so
 * the fetch also sums the bytes of what it would read, after the count has
 * passed: the count is cheap, the sum reads the conversations.
 *
 * The budget is eight bytes of payload for each character of the judge's
 * transcript budget: properties, states and tool catalogs are bytes in the
 * Worker but mostly never reach the judge. A session over it is skipped. A
 * trace's is not enforced: PostHog only records that it would have been, as
 * trace evaluations already ran without it, and Plovent, with nothing to
 * record, does not read it for a trace at all.
 */

/**
 * PostHog's `PAYLOAD_BYTES_PER_JUDGE_CHAR`. What its sum reads of an event,
 * `properties` and the six columns `ai_events` moves a conversation into,
 * are all inside `properties` here, as the SDK sent them, so the sum is that
 * text's length in bytes (`@plovent/query`'s `aiSessionPayloadQuery`).
 */
export const PAYLOAD_BYTES_PER_JUDGE_CHAR = 8;

/** A target's payload ceiling, from its judge transcript budget (`payload_budget_bytes`). */
export const payloadBudgetBytes = (judgeMaxChars: number): number =>
	judgeMaxChars * PAYLOAD_BYTES_PER_JUDGE_CHAR;

/**
 * Whether a fetch skips its unit for its payload (`should_skip_for_payload`):
 * a session over its budget, never a trace, whose budget PostHog measures
 * without enforcing.
 */
export function shouldSkipForPayload(options: {
	target: "trace" | "session";
	payloadBytes: number;
	budgetBytes: number;
}): boolean {
	return options.payloadBytes > options.budgetBytes && options.target === "session";
}
