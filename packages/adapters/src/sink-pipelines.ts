/**
 * EventSink backed by a Cloudflare Pipelines stream.
 *
 * The stream is declared by `packages/schema`'s `EVENTS_SCHEMA`, and the sink
 * lands Parquet in R2 Data Catalog. Two platform limits shape this code:
 * **5 MB per ingest request** and a rate per stream (5 MB/s when this was
 * written; 1 GB/s since 2026-10-01). A busy batch from a chatty SDK can
 * exceed the first, so records are chunked before sending.
 *
 * A single event can exceed it too: a big `$ai_generation` prompt, or a person
 * with large properties, whose snapshot every event carries. No retry can send
 * that event, so it is not tried: it is named in `too_big`, and dropped, as
 * PostHog drops an event its Kafka broker refuses (`event_too_big`).
 *
 * ## Delivery is at-least-once, and that is not fixable here
 *
 * A batch that needs more than one chunk can fail after some chunks have
 * already landed. We then throw, the edge returns 503, and posthog-js retries
 * **the whole batch with the same event uuids** — so the events from the chunks
 * that succeeded are written twice. Pipelines offers no idempotency key and no
 * transaction spanning `send()` calls, so this cannot be closed at this layer.
 *
 * The alternatives are worse. Returning 200 on partial failure silently loses
 * the remainder. Deduplicating at ingest means per-event state, which takes the
 * Durable Object touch ratio from ~0.1 to ≥1.0 and erases the finding that
 * ingest is nearly free.
 *
 * So: **`event_id` is the deduplication key, and deduplication belongs to the
 * pre-aggregation pass in v1**, which has to read the data anyway. Any query
 * that counts raw events without accounting for it will over-count. The
 * duplicate window is narrow — it needs a multi-chunk batch *and* a mid-batch
 * failure — but it is real, and it is documented rather than hidden.
 */

import type { EmitReport, EventSink } from "@plovent/ingest";
import type { Event } from "@plovent/schema";

/**
 * Well under the documented 5 MB so a burst of unicode-heavy properties cannot
 * tip a chunk over. Rejected payloads cost a retry of the whole batch, so the
 * margin is cheaper than the failure.
 */
const MAX_CHUNK_BYTES = 4_000_000;

/** A guard against pathological batches, independent of byte size. */
const MAX_CHUNK_RECORDS = 5_000;

/**
 * The platform's limit on one ingest request, read as decimal megabytes: an
 * event bigger than this on its own can never be sent.
 */
const MAX_REQUEST_BYTES = 5_000_000;

/**
 * The wire shape Pipelines receives. Timestamps go as RFC 3339 rather than
 * epoch numbers: a `timestamp` column accepts both, but a number is
 * interpreted as seconds, milliseconds or microseconds depending on magnitude,
 * and that guess is not worth taking on a column the whole query layer sorts by.
 */
export interface EventRecord extends Record<string, unknown> {
	event_id: string;
	project_id: string;
	event: string;
	timestamp: string;
	ingested_at: string;
	distinct_id: string;
	person_id: string;
	session_id: string | null;
	window_id: string | null;
	properties: string;
	person_properties: string;
	person_created_at: string | null;
	person_mode: string;
	groups: string;
	elements_chain: string | null;
	lib: string | null;
	lib_version: string | null;
	url: string | null;
	host: string | null;
	pathname: string | null;
	referrer: string | null;
	country: string | null;
	region: string | null;
	city: string | null;
	browser: string | null;
	os: string | null;
	device_type: string | null;
	referring_domain: string | null;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
	decision_id: string | null;
	sample_interval: number | null;
}

export function toRecord(event: Event): EventRecord {
	return {
		...event,
		timestamp: new Date(event.timestamp).toISOString(),
		ingested_at: new Date(event.ingested_at).toISOString(),
		person_created_at:
			event.person_created_at === null ? null : new Date(event.person_created_at).toISOString(),
	};
}

export interface PipelinesSinkOptions {
	stream: { send(records: EventRecord[]): Promise<void> };
	/** Chunks are sent in order by default; the sink never reorders a batch. */
	maxChunkBytes?: number;
	/** The platform's limit on one request. For tests. */
	maxRequestBytes?: number;
}

/** A record, its size on the wire, and where its event stood in the batch. */
interface Sized {
	record: EventRecord;
	size: number;
	index: number;
}

export class PipelinesSink implements EventSink {
	private readonly stream: PipelinesSinkOptions["stream"];
	private readonly maxChunkBytes: number;
	private readonly maxRequestBytes: number;

	constructor(options: PipelinesSinkOptions) {
		this.stream = options.stream;
		this.maxChunkBytes = options.maxChunkBytes ?? MAX_CHUNK_BYTES;
		this.maxRequestBytes = options.maxRequestBytes ?? MAX_REQUEST_BYTES;
	}

	async emit(events: Event[]): Promise<EmitReport | undefined> {
		if (events.length === 0) return undefined;

		const tooBig = new Set<string>();
		const sendable: Sized[] = [];
		for (const [index, event] of events.entries()) {
			const record = toRecord(event);
			const size = estimateBytes(record);
			// `size` counts a separating comma; a request of one record adds brackets.
			if (size + 1 > this.maxRequestBytes) {
				tooBig.add(record.event_id);
				console.warn(
					`Dropped event ${record.event_id}: ${size} bytes on its own, over the ${this.maxRequestBytes}-byte limit of a Pipelines request`,
				);
				continue;
			}
			sendable.push({ record, size, index });
		}

		// Sequential, not parallel: a stream is rate-limited (5 MB/s when this was
		// written, 1 GB/s since 2026-10-01), and one chunk at a time holds one
		// chunk's bytes at a time. Throwing here surfaces as a 5xx and the SDK
		// retries the batch.
		let landed = 0;
		for (const chunk of chunkSized(sendable, this.maxChunkBytes)) {
			try {
				await this.stream.send(chunk.map((sized) => sized.record));
				landed += chunk.length;
			} catch (cause) {
				// Every event before this chunk's first either landed or was too big
				// to send. Say plainly how many landed: the retry will write them a
				// second time, and an operator seeing this in the logs should know
				// duplicates were created rather than having to infer it.
				const settled = chunk[0]?.index ?? events.length;
				throw new PartialEmitError(settled, landed, events.length, cause, tooBig);
			}
		}
		return tooBig.size > 0 ? { too_big: tooBig } : undefined;
	}
}

/**
 * Raised when some events reached the stream and the rest did not. The retry
 * that follows will duplicate the ones that landed; see the note at the top of
 * this file for why that is accepted rather than prevented.
 */
export class PartialEmitError extends Error {
	/** How many events, from the first, are settled: landed, or too big to send. */
	readonly delivered: number;
	readonly total: number;
	/** Events too big to ever send, as `EmitReport.too_big`. */
	readonly too_big: ReadonlySet<string>;

	constructor(
		delivered: number,
		landed: number,
		total: number,
		cause: unknown,
		tooBig: ReadonlySet<string> = new Set(),
	) {
		super(
			landed === 0
				? `Failed to emit ${total} events; none were delivered`
				: `Emitted ${landed} of ${total} events before failing; the retry will duplicate those ${landed}`,
			{ cause },
		);
		this.name = "PartialEmitError";
		this.delivered = delivered;
		this.total = total;
		this.too_big = tooBig;
	}
}

export function chunkRecords(records: EventRecord[], maxBytes: number): EventRecord[][] {
	const sized = records.map((record, index) => ({ record, size: estimateBytes(record), index }));
	return chunkSized(sized, maxBytes).map((chunk) => chunk.map((each) => each.record));
}

function chunkSized(records: Sized[], maxBytes: number): Sized[][] {
	const chunks: Sized[][] = [];
	let current: Sized[] = [];
	let currentBytes = 0;

	for (const record of records) {
		// A record over the chunk target, though within a request's limit, goes
		// alone rather than tipping a whole chunk over.
		if (record.size > maxBytes) {
			if (current.length > 0) {
				chunks.push(current);
				current = [];
				currentBytes = 0;
			}
			chunks.push([record]);
			continue;
		}

		if (currentBytes + record.size > maxBytes || current.length >= MAX_CHUNK_RECORDS) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push(record);
		currentBytes += record.size;
	}

	if (current.length > 0) chunks.push(current);
	return chunks;
}

const encoder = new TextEncoder();

/** Exact byte count, plus one for the separating comma in the array. */
function estimateBytes(record: EventRecord): number {
	return encoder.encode(JSON.stringify(record)).length + 1;
}

/** For tests and the benchmark harness, where nothing should leave the process. */
export class MemorySink implements EventSink {
	readonly events: Event[] = [];
	async emit(events: Event[]): Promise<undefined> {
		this.events.push(...events);
		return undefined;
	}
}
