/**
 * A batch's links gathered into one call to its project's issue store, as
 * PostHog's cymbal resolves each fingerprint once a Kafka batch of up to
 * 1,000 events (`stages/linking`). The issue store's shards each take one
 * call at a time, and one issue is one shard's, so a call a batch, not a
 * call a request, is what an error storm of one exception comes to.
 *
 * Gathered only within one invocation: a queue consumer's batch, named by
 * the object ingest is given for it (`ExceptionContext.batch`). Never across
 * requests, whose promises one may not settle for another in Workers (the
 * sign-in stalls of 88faa15).
 */

import type { LinkItem, LinkOutcome } from "./process.ts";
import type { IssueStore } from "./store.ts";

/** How long a batch's links wait for others before their call goes. */
export const LINK_WINDOW_MS = 25;

/** The most items one call carries: more go at once, in a call of their own. */
export const LINK_MAX_ITEMS = 500;

interface Waiter {
	from: number;
	to: number;
	done: (outcomes: LinkOutcome[]) => void;
	failed: (error: unknown) => void;
}

interface Pending {
	store: IssueStore;
	items: LinkItem[];
	waiters: Waiter[];
	at: number;
	timer: ReturnType<typeof setTimeout>;
}

/** One batch's links, a project's gathered for `LINK_WINDOW_MS` into one call. */
export class LinkGathering {
	private readonly pending = new Map<string, Pending>();
	private readonly windowMs: number;
	private readonly maxItems: number;

	constructor(windowMs = LINK_WINDOW_MS, maxItems = LINK_MAX_ITEMS) {
		this.windowMs = windowMs;
		this.maxItems = maxItems;
	}

	/** `items` linked in the project's next call, each outcome in its place. */
	link(
		project: string,
		store: IssueStore,
		items: readonly LinkItem[],
		at: number,
	): Promise<LinkOutcome[]> {
		if (items.length === 0) return Promise.resolve([]);
		return new Promise((done, failed) => {
			let call = this.pending.get(project);
			if (!call) {
				call = {
					store,
					items: [],
					waiters: [],
					at,
					timer: setTimeout(() => this.send(project), this.windowMs),
				};
				this.pending.set(project, call);
			}
			const from = call.items.length;
			call.items.push(...items);
			call.at = Math.max(call.at, at);
			call.waiters.push({ from, to: call.items.length, done, failed });
			if (call.items.length >= this.maxItems) this.send(project);
		});
	}

	private send(project: string): void {
		const call = this.pending.get(project);
		if (!call) return;
		this.pending.delete(project);
		clearTimeout(call.timer);
		call.store.link(call.items, call.at).then(
			(outcomes) => {
				for (const waiter of call.waiters) waiter.done(outcomes.slice(waiter.from, waiter.to));
			},
			(error: unknown) => {
				for (const waiter of call.waiters) waiter.failed(error);
			},
		);
	}
}
