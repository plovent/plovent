/**
 * What a lab run records, as `runs/<run>/summary.json` in the `LAB_RESULTS`
 * bucket and `research/lab-runs/<run>/summary.json` once downloaded: the
 * contract the comparison report reads. Change it only by adding fields;
 * `version` says which shape a file has.
 *
 * Counts are exact. Latencies are histograms (`histogram.ts`): log-scale
 * buckets, so a run's regions merge by adding counts, and a quantile is read
 * to within a bucket (about 10%).
 */

import type { LoadPlan } from "./plan.ts";

/** A latency histogram: `counts[i]` values fell in bucket `i` (`histogram.ts`'s bounds). */
export interface Histogram {
	/**
	 * Its bounds, so a reader rebuilds the same buckets (`uppersOf` in
	 * histogram.ts): `fine-ms`, 2% buckets from 10 ms to 3 s, since 10-29;
	 * `log1.1-ms`, 10% throughout, in the first runs.
	 */
	scheme: "fine-ms" | "log1.1-ms";
	counts: number[];
	/** How many values, their sum and extremes, in milliseconds. */
	n: number;
	sum: number;
	min: number | null;
	max: number | null;
}

/** Quantiles read off a histogram, in milliseconds, for a reader that wants no maths. */
export interface Quantiles {
	n: number;
	p50: number | null;
	p95: number | null;
	p99: number | null;
	max: number | null;
	mean: number | null;
}

/** What a request was sent for. */
export type SendKind =
	/** A batch's first send. */
	| "first"
	/** A page closing with its batch in flight: the batch again, with what was queued. */
	| "teardown"
	/** The SDK's own retry after a failure or a timeout. */
	| "retry"
	/** A batch sent again on purpose by the scenario: a saved queue after a restart. */
	| "resend"
	/** A stored batch sent again unchanged, this long after its first answer (`late-retry`). */
	| "resend-1m"
	| "resend-5m"
	| "resend-15m";

/** One arm in one scenario: what was sent, what came back, how long it took. */
export interface Cell {
	arm: string;
	scenario: string;
	/** Visitors (virtual clients) run. */
	visitors: number;
	/** Requests (or WebSocket messages) sent, by kind. */
	requests: Record<SendKind, number>;
	/** Events carried by those requests, by kind: a resent event counts again. */
	events: Record<SendKind, number>;
	/**
	 * Events made: each has its own uuid, so this is how many distinct uuids
	 * were sent. What the table should hold of the cell, once each.
	 */
	distinctEvents: number;
	/** Events made whose every send failed, so never taken by the target: not expected in the table. */
	abandonedEvents: number;
	/**
	 * Of `distinctEvents`, those ingest should store as rows: less each
	 * `$$heatmap` event, which is points for the heatmaps table, never a row
	 * (`rowsOf` in scenarios.ts). Cookieless events are counted in, as the
	 * default cookieless mode keeps them; a project with the mode off drops
	 * `cookielessEvents` of them besides. Absent in runs before 10-30.
	 */
	expectedEvents?: number;
	/** Of `distinctEvents`, those sent under cookieless mode (`$cookieless_mode`). */
	cookielessEvents?: number;
	/**
	 * Of `distinctEvents`, those of visits a load object's restart cut off
	 * (`Summary.workers[].restarts`): made, some sent, how many taken
	 * unknown. The table holds between `distinctEvents - abandonedEvents -
	 * orphanedEvents` and `distinctEvents - abandonedEvents` of the cell's.
	 */
	orphanedEvents?: number;
	/** Answers by status: `"200"`, `"503"`, `"timeout"`, `"network"`, `"ws:ok"`, `"ws:retry"`, `"ws:closed"`. */
	statuses: Record<string, number>;
	/** Client-side latency of each request, from when it went out to its answer, by kind. */
	latency: Record<SendKind, Histogram>;
	/**
	 * How long each send waited, once due, for a connection of the load
	 * object's own (`MAX_OPEN`, 6 an invocation): the generator's saturation,
	 * kept out of `latency`. Its p95 past `QUEUE_LIMIT_MS` fails the run.
	 */
	queue: Histogram;
	/** The target's own split (`Server-Timing`), where it answered with one: `dedupe`, `sink`, `ingest`, `handoff`. */
	server: Record<string, Histogram>;
	/** Errors by kind, with a sample message each. */
	errors: Record<string, { count: number; sample: string }>;
	/**
	 * Each visitor's last `lab_seq`, by `lab_visitor`: what an order check
	 * compares with the table. Absent where the cell has more visitors than
	 * `INLINE_MANIFEST` (records.ts); `manifestKey` is then the R2 prefix of
	 * the run's load object partials (`runs/<run>/partials/`), each `{ cells:
	 * Cell[] }`, whose cell of the same arm and scenario holds its visitors'.
	 */
	lastSeq?: Record<string, number>;
	manifestKey?: string;
}

/** One rate stage of a run. */
export interface Stage {
	name: string;
	/** Target events a second across every region. */
	eventsPerSecond: number;
	/** Share of each cell's events budget run in this stage. */
	share: number;
}

/** A send's wait for a connection past this, at p95, means the generator, not the target, set the latencies. */
export const QUEUE_LIMIT_MS = 50;

/** A load object starting again without its memory, and what it was doing just before. */
export interface Restart {
	/** When it started again, and when its last tick before ended (epoch ms). */
	at: number;
	lastTickAt: number | null;
	scenario: string;
	stage: number;
	/** Visits under way, and events in their plans, at its last tick. */
	heldVisits: number;
	heldEvents: number;
}

/** What a run was asked to do. */
export interface RunConfig {
	run: string;
	/** The target's public URL. */
	target: string;
	/** The project's public token (`phc_…`). */
	token: string;
	arms: string[];
	scenarios: string[];
	/** Events each arm sends in each scenario, before resends. */
	eventsPerCell: number;
	stages: Stage[];
	/** Durable Object location hints, and how many load objects in each. */
	regions: string[];
	workersPerRegion: number;
	/** Connections a load object holds at once: at most 6 (`MAX_OPEN`). */
	concurrency: number;
	/**
	 * How the load objects were counted from the rate, and when each stage
	 * runs (`plan.ts`); absent where `workersPerRegion` was given, when every
	 * object paces its own share from the start.
	 */
	plan?: LoadPlan;
	/** When the run's clock starts, epoch ms: each stage starts at it plus its `startOffsetMs`. Set when the run starts. */
	startAt?: number;
	/** A run repeats exactly from its seed. */
	seed: number;
}

/** A run's record. */
export interface Summary {
	version: 1;
	config: RunConfig;
	startedAt: string;
	finishedAt: string | null;
	/** Wall time each stage ran, and the events a second it reached. */
	stages: { name: string; startedAt: string | null; endedAt: string | null; eventsSent: number }[];
	cells: Cell[];
	/**
	 * The load generator's own health: its sends' wait for a connection
	 * across every cell. `saturated` where its p95 is past
	 * `QUEUE_LIMIT_MS`: the latencies are then partly the generator's, and
	 * the run should be read as failed.
	 */
	generator: {
		queueP95Ms: number | null;
		saturated: boolean;
		/**
		 * The time between a load object's ticks while running: from when one
		 * stopped making sends (to wait for what it had in flight, write and
		 * report) until the next began. Sends due then wait, so a long gap shows
		 * in `queue`. Absent in runs before 10-30.
		 */
		tickGapP95Ms?: number | null;
	};
	/** What a reader must know before trusting the numbers, loudest first. */
	warnings: string[];
	/** What each load object did, by name: for spotting a region that lagged or failed. */
	workers: Record<
		string,
		{
			region: string;
			requests: number;
			events: number;
			ticks: number;
			lostState: number;
			/** Each time it started again having lost its memory, with what it held at its last tick before. */
			restarts?: Restart[];
			/** The most visits, and events in their plans, it held at a tick: what its memory grew with. */
			heldVisitsMax?: number;
			heldEventsMax?: number;
			/** Its gaps between ticks while running (`generator.tickGapP95Ms`). */
			tickGaps?: Histogram;
		}
	>;
}

export const SEND_KINDS: readonly SendKind[] = [
	"first",
	"teardown",
	"retry",
	"resend",
	"resend-1m",
	"resend-5m",
	"resend-15m",
];
