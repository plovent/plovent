/**
 * How a run fails when it neither answers nor can be tried again: PostHog's
 * `ApplicationError(..., non_retryable=True)` — an evaluation whose type or
 * output the runner does not take, a judge without a prompt, a generation
 * that cannot be read. The consumer drops such a run, logged, with no
 * event, as PostHog's workflow fails; anything else a runner throws is
 * tried again (`consumer.ts`), as PostHog's retry policy tries it.
 */
export class NonRetryableRunError extends Error {
	override name = "NonRetryableRunError";
	/** PostHog's `error_type` detail, where it names one. */
	readonly errorType: string | null;
	constructor(message: string, errorType: string | null = null) {
		super(message);
		this.errorType = errorType;
	}
}
