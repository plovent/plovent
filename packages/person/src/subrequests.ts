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

	/** Counts `n` calls made whether or not they were left: none is left below zero. */
	spend(n: number): void {
		this.remaining = Math.max(0, this.remaining - n);
	}
}

/**
 * What an ingest queue's consumer keeps of its invocation's subrequests from
 * the persons, the deduplicator and the groups, which stop asking once this
 * few are left: what the events stored by then still need, the stream's
 * sends, the rollup's and heatmaps', their destinations' and evaluations'
 * queues, the realtime cohorts' counts, the batches spilled and those queued
 * again. Three thousand of the ten.
 */
export const CALLS_KEPT = 3_000;

/**
 * The calls one merge may make, kept before it starts so it is never cut
 * between its writes: three attempts of two lookups, the source merged away,
 * the survivor found through `MAX_HOPS` merges of its own, and its homes.
 */
export const MERGE_CALLS = 24;

/**
 * What a committed merge leaves of the invocation's subrequests at the
 * least: its source's ids are moved to the survivor with what the invocation
 * keeps, since a merge that answers as done has moved them, and only this
 * many are left alone, for the batch's own sends: the stream's, of what it
 * has yet to store, the rollup's and the rest, one a message and more. A
 * person merged away with thousands of ids is what reaches it. Past it the
 * rest stay on the person merged away, each moved when it is next looked
 * up, and the log says whose and how many.
 */
export const CALLS_FLOOR = 500;

/**
 * Cache API calls an invocation's persons may make, of `CACHE_CALLS`: the
 * rest are the definitions' and whatever else reads the colo's cache. Past
 * it a person is asked of their object, and kept in the isolate alone.
 */
export const PERSON_CACHE_CALLS = CACHE_CALLS - 100;

/** An invocation's calls as the person layer spends them: asked for only while more than `keep` are left. */
export interface Calls {
	allowance: Allowance;
	keep: number;
}
