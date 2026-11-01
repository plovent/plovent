/**
 * A batch's sends to the sink gathered into one, as PostHog's capture
 * produces a Kafka batch rather than a request a message. A queue consumer
 * ingests up to 100 messages at once, each a request of a few events: sent
 * one by one, they came to 1,000–2,700 sends a minute to one Pipelines
 * stream in an error storm, and the binding refused about a tenth with a
 * bare `10037`, some of which had landed, so their retries were stored
 * twice (lab runs of 2026-10-30, research/ingest-lab.md). Gathered, the
 * stream takes one send a batch.
 *
 * Gathered only within one invocation, as `LinkGathering` in
 * @plovent/error-tracking is: one consumer batch's ingests, never across
 * requests, whose promises one may not settle for another in Workers.
 */

import type { Event } from "@plovent/schema";
import type { EmitReport, EventSink } from "./ports.ts";

/** How long a send waits for others before they go together. */
export const SINK_WINDOW_MS = 25;

/** The most events one send carries: more go at once, in a send of their own. */
export const SINK_MAX_EVENTS = 2_000;

interface Waiter {
	from: number;
	to: number;
	ids: ReadonlySet<string>;
	done: (report: EmitReport | undefined) => void;
	failed: (error: unknown) => void;
}

interface Pending {
	events: Event[];
	waiters: Waiter[];
	timer: ReturnType<typeof setTimeout>;
}

/** Of the sink's `too_big`, the ones `ids` holds. */
function tooBigOf(tooBig: unknown, ids: ReadonlySet<string>): ReadonlySet<string> {
	if (!(tooBig instanceof Set)) return new Set();
	return new Set([...(tooBig as Set<string>)].filter((id) => ids.has(id)));
}

/**
 * `sink`, its sends within `SINK_WINDOW_MS` of each other sent as one. Each
 * caller is answered for its own events: a send that failed part way tells
 * each how many of its own landed (`delivered`), as `EventSink` asks.
 */
export class SinkGathering implements EventSink {
	private pending: Pending | null = null;
	private readonly sink: EventSink;
	private readonly windowMs: number;
	private readonly maxEvents: number;

	constructor(sink: EventSink, windowMs = SINK_WINDOW_MS, maxEvents = SINK_MAX_EVENTS) {
		this.sink = sink;
		this.windowMs = windowMs;
		this.maxEvents = maxEvents;
	}

	emit(events: Event[]): Promise<EmitReport | undefined> {
		if (events.length === 0) return Promise.resolve(undefined);
		return new Promise((done, failed) => {
			if (!this.pending) {
				this.pending = {
					events: [],
					waiters: [],
					timer: setTimeout(() => this.send(), this.windowMs),
				};
			}
			const send = this.pending;
			const from = send.events.length;
			send.events.push(...events);
			const ids = new Set(events.map((event) => event.event_id));
			send.waiters.push({ from, to: send.events.length, ids, done, failed });
			if (send.events.length >= this.maxEvents) this.send();
		});
	}

	private send(): void {
		const send = this.pending;
		if (!send) return;
		this.pending = null;
		clearTimeout(send.timer);
		this.sink.emit(send.events).then(
			(report) => {
				for (const waiter of send.waiters) {
					const tooBig = tooBigOf(report?.too_big, waiter.ids);
					waiter.done(tooBig.size > 0 ? { too_big: tooBig } : undefined);
				}
			},
			(error: unknown) => {
				const { delivered, too_big } = (error ?? {}) as { delivered?: unknown; too_big?: unknown };
				const settled = typeof delivered === "number" ? delivered : 0;
				for (const waiter of send.waiters) {
					const tooBig = tooBigOf(too_big, waiter.ids);
					const own = Math.min(waiter.to - waiter.from, Math.max(0, settled - waiter.from));
					if (own === waiter.to - waiter.from) {
						waiter.done(tooBig.size > 0 ? { too_big: tooBig } : undefined);
						continue;
					}
					waiter.failed(
						Object.assign(new Error("sink send failed", { cause: error }), {
							delivered: own,
							too_big: tooBig,
						}),
					);
				}
			},
		);
	}
}
