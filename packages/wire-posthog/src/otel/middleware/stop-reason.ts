/**
 * pydantic-ai and newer OpenLLMetry report the finish reason inside each output
 * message rather than as its own span attribute. The generic mapping (or
 * traceloop's reassembly) lands those messages in `$ai_output_choices`, so the
 * reason has to be lifted out to survive as a property.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/middleware/stop-reason.ts.
 */

// Real finish reasons are short enum-like strings. The cap keeps a malformed or
// hostile attribute from landing a blob in $ai_stop_reason.
const MAX_STOP_REASON_LENGTH = 128;

export function usableStopReason(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" && value.length <= MAX_STOP_REASON_LENGTH
		? value
		: undefined;
}

function finishReasonOf(message: unknown): string | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	return usableStopReason((message as { finish_reason?: unknown }).finish_reason);
}

export function liftStopReasonFromOutputChoices(props: Record<string, unknown>): void {
	const choices = props.$ai_output_choices;
	if (props.$ai_stop_reason !== undefined || !Array.isArray(choices)) return;
	// One entry per choice: take the first named reason, the choice the trace view
	// renders first.
	const reason = choices.map(finishReasonOf).find((r) => r !== undefined);
	if (reason !== undefined) props.$ai_stop_reason = reason;
}
