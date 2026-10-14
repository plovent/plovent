/**
 * In-process simulation of the ingest path.
 *
 * This does not replace measuring against real Cloudflare — it cannot tell you
 * latency, and its cost figures are derived rather than billed. What it does is
 * answer the structural question cheaply and immediately: **for a given traffic
 * shape, what fraction of events need a Durable Object?**
 *
 * That ratio is the dominant unknown in the ingest economics, it is determined
 * by the pipeline's logic and the traffic shape rather than by anything
 * Cloudflare does, and it can therefore be established here before spending a
 * cent. The deployed harness then checks this simulation against reality.
 */

import { MemorySink, RecordingMeter, toRecord, toRollupRecord } from "@plovent/adapters";
import { type IngestDeps, ingest, type PersonRef } from "@plovent/ingest";
import {
	type CacheEntry,
	MemoryPersonObjects,
	type PersonCache,
	PersonLayer,
} from "@plovent/person/portable";
import type { PersonDistinctId, PersonOverride, PersonVersion } from "@plovent/schema";
import type { WirePayload } from "@plovent/wire-posthog";
import { DEFAULT_PROFILE, generateBatches, type TrafficProfile } from "./generate.ts";

/**
 * The real person layer, over in-memory objects instead of Durable Objects,
 * with a cache that never expires. Every object call is counted exactly as the
 * deployed resolver counts it. Because the cache here is perfect and global,
 * the measured touch ratio is a **lower bound** — the real resolver's 5-minute
 * TTL and per-colo cache will do worse.
 */
export class PerfectCache implements PersonCache {
	private readonly entries = new Map<string, CacheEntry>();
	async get(projectId: string, distinctId: string): Promise<CacheEntry | null> {
		return this.entries.get(`${projectId}:${distinctId}`) ?? null;
	}
	set(projectId: string, distinctId: string, person: PersonRef | null): void {
		this.entries.set(`${projectId}:${distinctId}`, { person });
	}
	delete(projectId: string, distinctId: string): void {
		this.entries.delete(`${projectId}:${distinctId}`);
	}
}

export interface SimulationResult {
	profile: TrafficProfile;
	events: number;
	requests: number;
	bytes_in: number;
	do_touches: number;
	cache_hits: number;
	rejected: number;
	distinct_persons: number;
	/** Distinct ids re-pointed at another person by an identify or merge. */
	overrides: number;
	/**
	 * Person versions written, each a `persons` row here. A PersonDO sends one
	 * per alarm, so a burst of writes to one person is one row and one alarm:
	 * this is an upper bound on both.
	 */
	person_writes: number;
	/** The headline: Durable Object touches per event. */
	touch_ratio: number;
	/** Uncompressed bytes handed to the sink, which is how Pipelines meters. */
	sink_bytes: number;
	/**
	 * The JSON records each stream is sent, in bytes: the events, and the rows
	 * ingest derives from them. What Pipelines meters, stream by stream.
	 * `distinct_ids` is each distinct id's home, sent as it is from the alarm
	 * that sends its person's version: one a write here, so, like
	 * `person_writes`, an upper bound.
	 */
	stream_bytes: {
		events: number;
		rollup: number;
		overrides: number;
		persons: number;
		distinct_ids: number;
	};
	wall_ms: number;
}

const encoder = new TextEncoder();

/** A record as a stream is sent it: its JSON, and the comma between records. */
function recordBytes(record: unknown): number {
	return encoder.encode(JSON.stringify(record)).length + 1;
}

/** Epoch milliseconds as the person records carry them (`toOverrideRecord`). */
function iso(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

export async function simulate(
	profile: TrafficProfile = DEFAULT_PROFILE,
): Promise<SimulationResult> {
	const overrides: PersonOverride[] = [];
	const persons: PersonVersion[] = [];
	const homes: PersonDistinctId[] = [];
	const objects = new MemoryPersonObjects({
		overrides: (delivered) => overrides.push(...delivered),
		persons: (delivered) => persons.push(...delivered),
		distinctIds: (delivered) => homes.push(...delivered),
	});
	const people = new PersonLayer({ objects: objects.get, cache: new PerfectCache() });
	const sink = new MemorySink();
	const meter = new RecordingMeter();
	const token = "phc_bench";
	let rollupBytes = 0;

	const deps: IngestDeps = {
		tenants: {
			byToken: async (t) =>
				t === token ? { project_id: "bench", enabled: true, quota: null } : null,
		},
		people,
		sink,
		rollup: {
			emit: async (rows) => {
				for (const row of rows) rollupBytes += recordBytes(toRollupRecord(row));
			},
		},
		meter,
		clock: { now: () => Date.now() },
		geo: { country: "GB", region: "England", city: "London" },
	};

	const started = performance.now();
	let requests = 0;
	let rejected = 0;
	let cacheHits = 0;

	for (const batch of generateBatches(profile)) {
		const body = JSON.stringify({ api_key: token, batch: batch.events });
		const payload: WirePayload = {
			token,
			events: batch.events,
			sent_at: new Date().toISOString(),
			bytes: body.length,
		};
		const result = await ingest(payload, deps);
		requests++;
		rejected += result.rejected;
		cacheHits += result.cache_hits;
	}

	const wall = performance.now() - started;
	const totals = meter.totals;
	const sinkBytes = sink.events.reduce((sum, e) => sum + JSON.stringify(e).length, 0);

	return {
		profile,
		events: totals.events,
		requests,
		bytes_in: totals.bytes_in,
		do_touches: totals.do_touches,
		cache_hits: cacheHits,
		rejected,
		distinct_persons: objects.livePersons(),
		overrides: overrides.length,
		person_writes: persons.length,
		touch_ratio: totals.events > 0 ? totals.do_touches / totals.events : 0,
		sink_bytes: sinkBytes,
		stream_bytes: {
			events: sink.events.reduce((sum, e) => sum + recordBytes(toRecord(e)), 0),
			rollup: rollupBytes,
			overrides: overrides.reduce(
				(sum, o) => sum + recordBytes({ ...o, created_at: iso(o.created_at) }),
				0,
			),
			persons: persons.reduce(
				(sum, p) =>
					sum +
					recordBytes({ ...p, created_at: iso(p.created_at), last_seen_at: iso(p.last_seen_at) }),
				0,
			),
			distinct_ids: homes.reduce((sum, home) => sum + recordBytes(home), 0),
		},
		wall_ms: wall,
	};
}
