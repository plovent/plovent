/**
 * What one invocation may spend on subrequests, and the share of it each
 * step of an erasure takes.
 *
 * Cloudflare's limits (developers.cloudflare.com/workers/platform/limits/,
 * read 2026-10-07): 10,000 subrequests an invocation on the paid plan, and
 * of them 1,000 Cache API calls a request. A Durable Object is a Worker
 * there: each request to one, and each of its alarms, is an invocation with
 * its own 10,000. A call to a Durable Object, R2, Basin SQL or the catalog
 * is a subrequest each.
 */

export const SUBREQUESTS = 10_000;

/** Cache API calls a request may make, within its subrequests. */
export const CACHE_CALLS = 1_000;

/**
 * A share of an invocation's subrequests: a step takes what its calls may
 * cost before it makes them, and what does not fit is left for later — to
 * the batch, the next look, or the queue's next alarm.
 */
export class Allowance {
	private remaining: number;

	constructor(subrequests: number) {
		this.remaining = subrequests;
	}

	/** What is left of it. */
	get left(): number {
		return this.remaining;
	}

	/** Takes `n` where they are left, and says so; takes nothing where not. */
	take(n: number): boolean {
		if (n > this.remaining) return false;
		this.remaining -= n;
		return true;
	}
}
