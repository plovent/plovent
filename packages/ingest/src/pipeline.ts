/**
 * The ingest pipeline. Tenant-agnostic by construction: every side effect goes
 * through a port, so the same code runs single-tenant in a customer's account
 * and multi-tenant in ours.
 *
 * The person rules it applies are PostHog's (MIT, (c) PostHog Inc.), from
 * nodejs/src/ingestion/common/steps at commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: personless lookups and
 * force_upgrade from event-processing/process-personless-step.ts,
 * `person_created_at` from event-processing/create-event.ts, and the project
 * opt-out from event-preprocessing/apply-person-processing-restrictions.ts.
 */

import { withAiProcessed } from "@plovent/ai-costs";
import {
	type Event,
	groupKeyOf,
	type HeatmapRow,
	IDENTITY_EVENTS,
	ingestionWarning,
	IngestionWarningLimiter,
	isGroupSet,
	isUnlinked,
	NO_PERSON_ID,
	personKeyFor,
	type PersonStep,
	rollupAheadOf,
	type RollupRow,
	storedJson,
	utf8Bytes,
	withoutRouteLinksParam,
} from "@plovent/schema";
import {
	extractDistinctId,
	isAiEvent,
	isContradictoryPersonless,
	isCookieless,
	isFlagCalledPersonlessCandidate,
	isPersonless,
	normalize,
	personStep,
	type WireEvent,
	type WirePayload,
	withBrowserNamed,
	withNameAskable,
	withoutPersonProcessing,
	withoutPersonUpdates,
} from "@plovent/wire-posthog";
import {
	carriesHeatmapData,
	HEATMAP_ROWS_MAX_BYTES,
	type HeatmapWarning,
	heatmapRows,
	withoutHeatmapData,
} from "./heatmaps.ts";
import { personIdFor } from "./identity.ts";
import { PERSON_WAIT_MS, PersonGathering } from "./person-gathering.ts";
import { keepsEvent, sampleOf, UNSAMPLED_EVENTS } from "./sampling.ts";
import type {
	IngestDeps,
	HeldIssueEvents,
	IssueLifecycleEvent,
	PersonOutcome,
	PersonRef,
	PersonResolver,
	PersonWork,
	Tenant,
} from "./ports.ts";

/** PostHog's exception event, which error tracking processes. */
const EXCEPTION_EVENT = "$exception";

/**
 * The most of their persons one request's events are stamped with between
 * them: 8 MB of `person_properties`, in bytes as stored. Fifteen events of a
 * person holding all they may (`PERSON_PROPERTIES_MAX_BYTES`); every event of
 * a thousand, a request's most, of a person of 8 KB, and a visitor's are 1 to
 * 3. Past it an event is not stored by this request (`too_many`), and stored
 * when it comes again, in a request of its own budget: without it one request
 * of 35 KB, a thousand events of one such person, was 489 MB of rows.
 */
export const STAMPED_MAX_BYTES = 8_000_000;

/** posthog-js's heatmap points: PostHog's taxonomy's internal carrier, never an event. */
const HEATMAP_EVENT = "$$heatmap";

/** Warnings an isolate has produced, an hour a project and type: PostHog's limiter. */
const warned = new IngestionWarningLimiter();

/**
 * A personless event whose distinct id already had a person, created longer
 * ago than this, is a `force_upgrade`. The grace allows for ingestion lag: an
 * event sent before the person existed can arrive after. PostHog's minute.
 */
const FORCE_UPGRADE_GRACE_MS = 60_000;

export interface IngestResult {
	accepted: number;
	/** Events with no distinct_id: unattributable, so not stored. */
	rejected: number;
	/**
	 * Identity events that also asked for no person, which PostHog drops as a
	 * contradiction — in a project opted out of person processing, every one.
	 * Not stored; the client is not told, as PostHog does not.
	 */
	dropped: number;
	/**
	 * Durable Object touches for this batch. The ratio of this to `accepted` is
	 * the number the cost model was missing; `bench` reports it directly.
	 */
	do_touches: number;
	/** Visitors answered from cache, touching no Durable Object. */
	cache_hits: number;
	/** Events an earlier request already took (`Deduplicator`): not stored again. */
	duplicates: number;
	/**
	 * Visitors none of whose events write a person: they went without one, or,
	 * as AI events, only read it. Nothing is created or written for them; their
	 * person is looked up, from cache where possible, and
	 * otherwise their id is derived. Under posthog-js's default configuration
	 * this is every anonymous visitor.
	 */
	personless: number;
	over_limit: boolean;
	/**
	 * Events the sink did not take, which the client should send again. A sink
	 * failure is reported here rather than thrown, so that a protocol that
	 * answers per event can ask for exactly these back.
	 */
	unsent: number;
	/**
	 * Events too big for the sink to ever store, each on its own. Dropped, and
	 * never worth sending again.
	 */
	too_big: number;
	/**
	 * Events past what one request's may be stamped with (`STAMPED_MAX_BYTES`),
	 * or whose person the batch had no room to hold: not stored, and stored
	 * when sent again. `again` is those events, as they came.
	 */
	too_many: number;
	again: WireEvent[];
	/**
	 * Whether the request sent again as it came gets further than it did: the
	 * deduplicator answered, and each event stored is known to it by the id it
	 * came with, so every one is dropped then as a copy, and what a request's
	 * events may carry of their persons goes to those not stored now. Without
	 * it the same events are stamped, and stored, again, and the rest never.
	 */
	advances: boolean;
	/** The bytes of their persons the events sent to the sink carry between them. */
	stamped_bytes: number;
	/** What the heatmap points kept take as rows (`heatmapRowBytes`): none where none were sent on. */
	heatmap_bytes: number;
	/** Each event's fate, by its uuid: for protocols that answer per event. */
	outcomes: Map<string, EventOutcome>;
	/** Where the batch's time went, for a `Server-Timing` header (EdgeOptions.serverTiming). */
	timings?: IngestTimings;
}

/** Milliseconds spent: asking the deduplicator, sending to the sink, and in all. */
export interface IngestTimings {
	dedupe: number;
	sink: number;
	total: number;
}

/**
 * - `stored`: handed to the sink, which took it.
 * - `dropped`: refused for good — no distinct id, or an identity event that
 *   asked for no person.
 * - `unsent`: the sink did not take it; sending it again is safe.
 * - `too_big`: the sink can never store it; sending it again cannot help.
 * - `too_many`: past what one request's events carry of their persons;
 *   sent again, in a request with fewer of them, it is stored.
 * - `dropped_in_ingestion`: kept out of the table by a rule that runs after
 *   capture would have answered, so the client is told what PostHog's capture
 *   tells it — that the event was taken.
 */
export type EventOutcome =
	| "stored"
	| "dropped"
	| "unsent"
	| "too_big"
	| "too_many"
	| "dropped_in_ingestion";

export class IngestError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "IngestError";
		this.status = status;
	}
}

/**
 * A batch's `$exception` events processed by error tracking, each the
 * properties it made or none where it dropped it. Should it fail, the
 * exceptions are stored as sent, as before it existed: their issues are
 * lost, never the events. PostHog's pipeline also takes `$set` and
 * `$set_once` off them, which person processing never reads for an
 * exception. Each is a copy of what came, one sent without a uuid given
 * one: `replaced` is told of each, for what is kept by the event itself.
 */
async function withExceptionsProcessed(
	wires: readonly WireEvent[],
	deps: IngestDeps,
	tenant: Tenant,
	context: Parameters<typeof normalize>[1],
	outcomes: Map<string, EventOutcome>,
	lifecycle: Map<string, IssueLifecycleEvent[]>,
	replaced?: (from: WireEvent, to: WireEvent) => void,
): Promise<WireEvent[]> {
	const processor = deps.exceptions;
	const out = [...wires];
	if (!processor) return out;
	const places: number[] = [];
	const inputs = out.flatMap((wire, index) => {
		if (wire.event !== EXCEPTION_EVENT) return [];
		const uuid =
			typeof wire.uuid === "string" && wire.uuid !== "" ? wire.uuid : crypto.randomUUID();
		const named = { ...wire, uuid };
		out[index] = named;
		replaced?.(wire, named);
		places.push(index);
		const read = normalize(named, context, true);
		return [
			{
				uuid,
				timestamp: read.timestamp,
				properties: asRecord(named.properties),
				...(read.distinct_id ? { distinct_id: read.distinct_id } : {}),
			},
		];
	});
	let results: Awaited<ReturnType<typeof processor.process>>;
	try {
		results = await processor.process(tenant.project_id, inputs);
	} catch (error) {
		console.error("exceptions stored unprocessed", error);
		return out;
	}
	const dropped = new Set<number>();
	for (const [k, index] of places.entries()) {
		const result = results[k];
		const wire = out[index] as WireEvent;
		if (!result) continue;
		if (result.kind === "dropped") {
			dropped.add(index);
			outcomes.set(wire.uuid as string, "dropped_in_ingestion");
			continue;
		}
		if (result.lifecycle && result.lifecycle.length > 0) {
			lifecycle.set(wire.uuid as string, [...result.lifecycle]);
		}
		const { $set: _set, $set_once: _setOnce, ...properties } = result.properties;
		const made = { ...wire, properties };
		out[index] = made;
		replaced?.(wire, made);
	}
	return out.filter((_, index) => !dropped.has(index));
}

/**
 * What each exception's link set off, told to the project's internal
 * destinations once the sink has answered for the exception (the urgent
 * errors path's step 4): sent where it was stored, so no alert names an
 * event the table never holds; held for the retry where the sink did not
 * take it, or where it was handed back to come again (`too_many`), since
 * the retry's link is one made before and sets nothing off again; let go
 * where it never can be stored. One whose outcome nothing says is sent, as
 * before.
 */
function dispatchLifecycle(
	deps: IngestDeps,
	projectId: string,
	lifecycle: ReadonlyMap<string, IssueLifecycleEvent[]>,
	outcomes: ReadonlyMap<string, EventOutcome>,
): void {
	const dispatcher = deps.issueEvents;
	if (!dispatcher || lifecycle.size === 0) return;
	const send: IssueLifecycleEvent[] = [];
	const held: HeldIssueEvents[] = [];
	const gone: IssueLifecycleEvent[] = [];
	for (const [exception, events] of lifecycle) {
		const outcome = outcomes.get(exception);
		if (outcome === "unsent" || outcome === "too_many") held.push({ exception, events });
		else if (outcome === undefined || outcome === "stored") send.push(...events);
		else gone.push(...events);
	}
	if (send.length > 0) dispatcher.dispatch(projectId, send);
	if (held.length > 0) dispatcher.hold(projectId, held);
	if (gone.length > 0) dispatcher.letGo(projectId, gone);
}

/**
 * Takes `n` of the invocation's subrequests where it has them to spare, more
 * than it keeps (`IngestDeps.calls`): always, where it counts none.
 */
function takes(calls: IngestDeps["calls"], n: number): boolean {
	if (!calls) return true;
	return calls.allowance.left - n >= calls.keep && calls.allowance.take(n);
}

/** The project token a payload is sent under: its envelope's, else its first event's. */
export function payloadToken(payload: Pick<WirePayload, "token" | "events">): string | null {
	return payload.token ?? firstEventToken(payload.events);
}

export async function ingest(payload: WirePayload, deps: IngestDeps): Promise<IngestResult> {
	const started = performance.now();
	const token = payloadToken(payload);
	if (!token) throw new IngestError("No project token in request", 401);

	const tenant = await deps.tenants.byToken(token);
	if (!tenant) throw new IngestError("Unknown project token", 401);
	if (!tenant.enabled) throw new IngestError("Project disabled", 403);

	// Over quota is not an error: the SDK is told, and stops sending. Returning
	// 4xx here would make posthog-js drop the events on the floor instead.
	const overLimit = tenant.quota?.over_limit ?? false;
	if (overLimit) {
		return {
			accepted: 0,
			rejected: 0,
			dropped: 0,
			do_touches: 0,
			cache_hits: 0,
			duplicates: 0,
			personless: 0,
			over_limit: true,
			unsent: 0,
			too_big: 0,
			too_many: 0,
			again: [],
			advances: false,
			stamped_bytes: 0,
			heatmap_bytes: 0,
			outcomes: new Map(),
		};
	}

	const now = deps.clock.now();
	const geo = deps.geo ?? { country: null, region: null, city: null };
	const context = {
		project_id: tenant.project_id,
		sent_at: payload.sent_at,
		now,
		geo,
		generateId: () => crypto.randomUUID(),
	};

	// A project that opted out of person processing gets every event as if it
	// had asked for no person, before anything else looks at it — PostHog
	// applies the same rewrite in preprocessing.
	const optedOut = tenant.person_processing_opt_out === true;
	// An event's name without a NUL, here and nowhere after: every event stored
	// comes through this, whatever sent it, and nothing before this keeps a
	// name. Then the browser, system and device Plovent's browser client leaves
	// to the deployment, named from its user agent and hints before anything
	// reads the event: cookieless mode removes the user agent once it has
	// hashed it.
	// The conversions endpoint's marks are its own (`serverConversions`): any other caller's
	// events, a page's capture among them, are stripped of them before anything reads them.
	// So are a link click's (`serverLinks`, API.md §5.71): only the redirect's events keep them.
	// A router's routes carried in the site's own links (`plv_rt`, API.md §5.62) are the page
	// address's alone: left out of every address an event keeps.
	// A visitor's answer about advertising, where an event says it, is kept on their person
	// (`withAdAnswer`); a server's conversion speaks for itself alone, and changes no person.
	const named = payload.events.map((wire) =>
		withBrowserNamed(
			withNameAskable(
				withoutRouteLinks(
					((own) => (deps.serverLinks ? own : withoutLinkMarks(own)))(
						deps.serverConversions ? wire : withAdAnswer(withoutConversionMarks(wire)),
					),
				),
			),
		),
	);
	const given = optedOut ? named.map(withoutPersonProcessing) : named;
	const stepOptions = { lastSeen: tenant.person_last_seen_at_enabled === true };

	// A request ingested by itself holds its persons within the room a queue
	// consumer's batch does (`PersonGathering`): a batch of one, its persons
	// written one after another as ever.
	const people = deps.people.processAll
		? deps.people
		: new PersonGathering(deps.people, 1, PERSON_WAIT_MS, 1).of(0);
	const touchesBefore = people.touches;
	const out: Event[] = [];
	// Events not stored for now (`too_many`), as they are to be sent again.
	const again: WireEvent[] = [];
	const outcomes = new Map<string, EventOutcome>();
	const refuse = (wire: WireEvent) => {
		if (typeof wire.uuid === "string" && wire.uuid !== "") outcomes.set(wire.uuid, "dropped");
	};

	// PostHog's cookieless mode (API.md §5.46), before anything reads a distinct
	// id: an event sent cookieless under its daily hash, without what it was
	// hashed from. A batch without one costs a look at each event, nothing more.
	const cookieless = await withCookieless(given, deps, tenant, payload.sent_at, now);
	for (const wire of cookieless.dropped) {
		if (typeof wire.uuid === "string" && wire.uuid !== "") {
			outcomes.set(wire.uuid, "dropped_in_ingestion");
		}
	}
	for (const wire of cookieless.unsent) {
		if (typeof wire.uuid === "string" && wire.uuid !== "") outcomes.set(wire.uuid, "unsent");
	}

	// A person erased while the batch waited in the ingest queue (`ErasedIds`):
	// their events from before it are dropped, as the erasure would have
	// taken them had they landed, and stored now they would be a new person.
	const erased = await withoutErased(cookieless.kept, deps, tenant, now);
	for (const wire of erased.dropped) {
		if (typeof wire.uuid === "string" && wire.uuid !== "") {
			outcomes.set(wire.uuid, "dropped_in_ingestion");
		}
	}
	// Past its budget (API.md §3.10), one visitor in `tenant.sample` kept
	// whole, by their distinct id: the rest dropped before anything is made of
	// them, as the client is told they were taken; an exception never sampled
	// (`sampling.ts`). Capture has already left most of them out, by the same
	// rule: what reaches here is a batch queued before the rate rose, and a
	// cookieless visitor, known by their daily hash only now.
	const sample = sampleOf(tenant.sample);
	const admitted: WireEvent[] = [];
	let sampledOut = 0;
	for (const wire of erased.kept) {
		if (keepsEvent(tenant.project_id, wire, sample)) {
			admitted.push(wire);
			continue;
		}
		sampledOut++;
		if (typeof wire.uuid === "string" && wire.uuid !== "") {
			outcomes.set(wire.uuid, "dropped_in_ingestion");
		}
	}

	// An event an earlier request already took is the same event sent again
	// (`Deduplicator`): dropped before anything is made of it, and the client
	// told it was taken, as it was. After cookieless mode, whose daily hash is
	// the distinct id the deduplicator keys a visitor by.
	// Its calls taken before any is made, where the invocation counts its
	// subrequests: without them nothing of the request is stored, and it comes
	// again whole, rather than be stored unclaimed and stored again.
	const claims = deps.calls && deps.dedupe?.cost ? deps.dedupe.cost(tenant, admitted) : 0;
	if (claims > 0 && !takes(deps.calls, claims)) {
		for (const wire of payload.events) {
			if (typeof wire.uuid === "string" && wire.uuid !== "") outcomes.set(wire.uuid, "too_many");
		}
		return {
			accepted: 0,
			rejected: 0,
			dropped: 0,
			do_touches: people.touches - touchesBefore,
			cache_hits: 0,
			duplicates: 0,
			personless: 0,
			over_limit: false,
			unsent: 0,
			too_big: 0,
			too_many: payload.events.length,
			again: [...payload.events],
			advances: false,
			stamped_bytes: 0,
			heatmap_bytes: 0,
			outcomes,
		};
	}
	const claiming = performance.now();
	const claim = await claimOf(admitted, deps, tenant);
	const dedupeMs = performance.now() - claiming;
	const fresh: WireEvent[] = [];
	// Held: another request is still storing it, so it goes unsent, to be asked about again.
	let held = 0;
	for (const [index, wire] of admitted.entries()) {
		const uuid = typeof wire.uuid === "string" && wire.uuid !== "" ? wire.uuid : null;
		if (claim.held.has(index)) {
			held++;
			if (uuid) outcomes.set(uuid, "unsent");
		} else if (!claim.copies.has(index)) fresh.push(wire);
		else if (uuid) outcomes.set(uuid, "dropped_in_ingestion");
	}

	// Heatmaps (`heatmaps.ts`): a `$$heatmap` is points, never an event, and
	// any other event is stored without the points it carries, as PostHog's
	// capture splits them off. The points, and page views' scroll depths, are
	// kept where the project has heatmaps on and the deployment their table:
	// a `$$heatmap`'s as it is read, an event's once the event is stored
	// (`carried`), so one handed back to come again has its points sent, and
	// counted, the once it is stored.
	const keepsHeatmaps = tenant.heatmaps_opt_in === true && deps.heatmaps !== undefined;
	const points: HeatmapRow[] = [];
	// What the `$$heatmap`s' rows take; and with the events', what the request's
	// are held to between them (`HEATMAP_ROWS_MAX_BYTES`).
	let ownBytes = 0;
	let pointsBytes = 0;
	// Each other event's rows, and the points taken off it, to hand back with:
	// by the event itself as it goes on, which error tracking alone replaces
	// (`rekeyed`), since two may come under one uuid and one under none.
	const carried = new Map<WireEvent, { rows: HeatmapRow[]; bytes: number }>();
	const taken = new Map<WireEvent, unknown>();
	const rekeyed = (from: WireEvent, to: WireEvent): void => {
		const rows = carried.get(from);
		if (rows) {
			carried.delete(from);
			carried.set(to, rows);
		}
		if (taken.has(from)) {
			taken.set(to, taken.get(from));
			taken.delete(from);
		}
	};
	// Its events whose points were cut, for that or for `HEATMAP_POINTS_MAX`.
	const cut: HeatmapWarning[] = [];
	const wireEvents: WireEvent[] = [];
	for (const wire of fresh) {
		const properties = asRecord(wire.properties);
		const isPoints = wire.event === HEATMAP_EVENT;
		const stripped = isPoints ? wire : withoutHeatmapData(wire);
		let kept = false;
		if (keepsHeatmaps && (isPoints || carriesHeatmapData(properties))) {
			const read = normalize(wire, context, true);
			const extracted = heatmapRows(
				{
					project_id: tenant.project_id,
					distinct_id: read.distinct_id,
					timestamp: read.timestamp,
					event_id: read.event_id,
					properties,
				},
				HEATMAP_ROWS_MAX_BYTES - pointsBytes,
			);
			if ("rows" in extracted) {
				pointsBytes += extracted.bytes;
				// Each point stands for as many as its event does: its visitor's, kept one in `sample`.
				if (sample > 1 && !(typeof wire.event === "string" && UNSAMPLED_EVENTS.has(wire.event))) {
					for (const row of extracted.rows) row.sample_interval = sample;
				}
				if (isPoints) {
					ownBytes += extracted.bytes;
					// One at a time: spread, an event's points are as many arguments to one
					// call, and past some 120,000 of them the call throws.
					for (const row of extracted.rows) points.push(row);
				} else if (extracted.rows.length > 0) {
					carried.set(stripped, { rows: extracted.rows, bytes: extracted.bytes });
				}
				for (const warning of extracted.warnings) {
					if (warning.type === "rejecting_heatmap_data_over_limit") cut.push(warning);
					else console.warn("heatmap data left out", warning);
				}
				kept = true;
			}
		}
		if (!isPoints) {
			wireEvents.push(stripped);
			if (stripped !== wire) taken.set(stripped, properties.$heatmap_data);
		} else if (!kept) refuse(wire);
		else if (typeof wire.uuid === "string" && wire.uuid !== "") outcomes.set(wire.uuid, "stored");
	}
	// Points left out past what an event or the request may carry (API.md
	// §5.17): said once an hour a project from each isolate, as PostHog's
	// limiter says a warning that keeps happening, in the log and where the
	// deployment keeps ingestion warnings (§4.7). The first event's, and how
	// many of the request's were cut.
	const first = cut[0];
	if (first && warned.admit(`${tenant.project_id}\u0000${first.type}`, Date.now())) {
		const fields = { ...first.details, events: cut.length };
		console.warn("heatmap data left out", { type: first.type, details: fields });
		deps.warn?.(tenant.project_id, [
			ingestionWarning(
				"rejecting_heatmap_data_over_limit",
				fields,
				"ingest",
				"heatmaps",
				Date.now(),
			),
		]);
	}
	let rejected = 0;
	let dropped = cookieless.dropped.length + erased.dropped.length + sampledOut;
	let cacheHits = 0;
	let personless = 0;

	// Error tracking: each `$exception` as PostHog's cymbal leaves it, its issue
	// found or made, before anything reads it. One a suppression rule or a
	// suppressed issue drops is not stored, as PostHog stores and bills none.
	const lifecycle = new Map<string, IssueLifecycleEvent[]>();
	if (deps.exceptions && wireEvents.some((wire) => wire.event === EXCEPTION_EVENT)) {
		const before = wireEvents.length;
		const processed = await withExceptionsProcessed(
			wireEvents,
			deps,
			tenant,
			context,
			outcomes,
			lifecycle,
			rekeyed,
		);
		wireEvents.splice(0, wireEvents.length, ...processed);
		dropped += before - wireEvents.length;
	}

	// Every person this batch only needs to *read*, fetched at once.
	//
	// Measured on a real deployment: a Durable Object round trip costs ~235 ms
	// from the Worker, of which the object's own work is 15–90 ms — the rest is
	// the hop. Resolved one visitor at a time, a batch of 100 new visitors took
	// 24 seconds and 500 took 124, because the round trips were serialized by
	// nothing but the shape of the loop. `bench` could not see this: its
	// objects are in memory and answer instantly, so it measured how *many*
	// objects a batch touches and never how long it waits for them.
	//
	// A read has no ordering to preserve — different distinct ids are different
	// objects, and separate HTTP requests already resolve them concurrently, so
	// this introduces no contention that production did not already have.
	// Writes are left strictly one at a time below.
	const prepared = [...groupByDistinctId(wireEvents)].map(([distinctId, wires]) =>
		prepareGroup(distinctId, wires, payload, tenant, deps.serverConversions === true),
	);
	const reads = prepared.filter((group) => group.needsLookup);
	const prefetched = new Map<string, PersonRef | null>();
	if (reads.length > 0) {
		const before = people.touches;
		await inFlight(reads, lookupConcurrency(deps), async (group) => {
			prefetched.set(group.distinctId, await people.lookup(tenant.project_id, group.distinctId));
		});
		// A lookup that touched no object was answered from cache: but for one not
		// asked at all, the invocation out of calls (`later`). Concurrency costs
		// the per-visitor attribution, not the count.
		let unasked = 0;
		for (const person of prefetched.values()) if (person?.later) unasked++;
		cacheHits += reads.length - unasked - (people.touches - before);
	}

	// Each visitor's events made ready, and the person steps they write, before
	// any person is written: nothing here asks anything.
	const planned: PlannedGroup[] = [];
	for (const group of prepared) {
		const { distinctId, wires, kept, withoutPerson, readsOnly, forced, candidates } = group;
		if (distinctId === "") {
			// No distinct_id at all: unattributable, and keeping it would corrupt
			// every person-level query downstream.
			rejected += wires.length;
			for (const wire of wires) refuse(wire);
			continue;
		}
		for (const wire of wires) if (!kept.includes(wire)) refuse(wire);
		dropped += wires.length - kept.length;
		if (kept.length === 0) continue;

		// The read this group needed, already done — concurrently, with every
		// other group's, above. `undefined` means it needed none.
		const known: PersonRef | null | undefined = forced
			? null
			: group.needsLookup
				? (prefetched.get(distinctId) ?? null)
				: undefined;
		// A $feature_flag_called whose distinct id has no person yet goes without
		// one. The lookup that decides it is the prefetched one.
		if (candidates.length > 0 && !known) {
			for (const index of candidates) withoutPerson[index] = true;
		}

		// A costed AI event is priced before it is normalized, so the cost lands
		// in the stored properties: without it an LLM dashboard can count calls
		// and tokens but not spend. Costed is an exact list, not every `$ai_*`
		// name, as PostHog keeps it (`COSTED_AI_EVENT_TYPES`). Every AI event's
		// trace ids are made text first, and a generation's tools called are
		// written after its costs, as PostHog's `processAiEvent` orders them.
		// `withAiProcessed` copies rather than mutates, so replaying the same
		// wire event twice gives the same row.
		const events = kept.map((wire, index) =>
			normalize(
				withAiProcessed(readsOnly[index] ? withoutPersonUpdates(wire) : wire),
				context,
				withoutPerson[index],
			),
		);
		const personful = kept.flatMap((_, index) =>
			withoutPerson[index] || readsOnly[index] ? [] : [index],
		);
		const steps = personful.map((index) =>
			personStep(kept[index] as WireEvent, events[index] as Event, stepOptions),
		);
		planned.push({ group, known, events, personful, steps });
	}

	// Each visitor's person written, their events' steps in order: the person
	// layer's semantics depend on the order, and one batch from one visitor
	// costs at most one resolution unless it merges. One visitor after another,
	// unless the resolver takes them all at once (`processAll`), as a queue
	// consumer's does to write a visitor once for all of its batch's messages.
	const writing = planned.filter((one) => one.steps.length > 0);
	const written = await processAllOf(
		people,
		tenant.project_id,
		writing.map((one) => ({ distinctId: one.group.distinctId, steps: one.steps })),
	);
	const personOutcomes = new Map(
		writing.map((one, index) => [one, written[index] as PersonOutcome]),
	);

	// A person's properties as stamped, one text for each snapshot however many
	// events carry it: most of a visitor's events share one, the person layer
	// answers those one object (`applyPersonSteps`), and a text an event of a
	// person holding all they may is half a megabyte an event held at once.
	const stamps = new Map<PersonRef["properties"], { text: string; bytes: number }>();
	// And held to `STAMPED_MAX_BYTES` between the request's events, each event's
	// counted, shared or not, as each row carries its own: null for the event
	// that would pass it, which is not stored now (`too_many`).
	let stamped = 0;
	const tooMany = new Set<Event>();
	const stampedOn = new Map<Event, number>();
	const stampFor = (event: Event, properties: PersonRef["properties"]): string | null => {
		let stamp = stamps.get(properties);
		if (stamp === undefined) {
			const text = storedJson(properties);
			stamp = { text, bytes: utf8Bytes(text) };
			stamps.set(properties, stamp);
		}
		// The first is always taken, whatever it holds: a request stores something each time it comes.
		if (stamped > 0 && stamped + stamp.bytes > STAMPED_MAX_BYTES) return null;
		stamped += stamp.bytes;
		stampedOn.set(event, stamp.bytes);
		return stamp.text;
	};

	// An event to send again goes as ingest left it, with the heat points taken
	// off it, which are kept only once it is stored: and one sent cookieless
	// as it came, since what it is hashed from was stripped of it here, and it
	// is hashed again.
	const asSent = (wire: WireEvent): WireEvent => {
		const came =
			typeof wire.uuid === "string"
				? payload.events.find((event) => event.uuid === wire.uuid)
				: undefined;
		if (came && isCookieless(came)) return came;
		return taken.has(wire)
			? {
					...wire,
					properties: { ...asRecord(wire.properties), $heatmap_data: taken.get(wire) },
				}
			: wire;
	};
	// Each event sent to the sink, and what it was read from: for its heat points.
	const readFrom = new Map<Event, WireEvent>();

	for (const one of planned) {
		const { group, known, events, personful } = one;
		const { distinctId, kept, withoutPerson, readsOnly } = group;
		let person: PersonRef | null;

		if (personful.length === 0) {
			// No event writes a person: each goes without one, which is what
			// posthog-js sends for any anonymous visitor by default, or only reads
			// it, as an AI event does. Nothing is created or written.
			// PostHog still asks whether the distinct id already has a person, and
			// so does this — from cache, mostly, which remembers a "no" as well as
			// a "yes". Without one, the id is the one this distinct id *would* get
			// a person under, which is what any later person will have.
			if (known === undefined) {
				const before = people.touches;
				person = await people.lookup(tenant.project_id, distinctId);
				// A lookup that touched nothing was answered from cache, where it was answered.
				if (people.touches === before && !person?.later) cacheHits++;
			} else {
				person = known;
			}
			// Not looked up, the invocation out of calls to ask with: whose they
			// are is not known, so none of them is stored now, nor their visitor
			// counted as going without a person.
			if (person?.later) {
				for (const event of events) tooMany.add(event);
				person = null;
			} else {
				personless++;
			}
		} else {
			const outcome = personOutcomes.get(one) as PersonOutcome;
			if (outcome.cached) cacheHits++;
			// More of the visitor's person than the batch had room for
			// (`PersonGathering`), or no calls left to ask them: none of their
			// events is stored now, in their order.
			const over = outcome.over !== undefined || outcome.later === true;
			if (over) for (const event of events) tooMany.add(event);
			for (const [k, index] of (over ? [] : personful).entries()) {
				const event = events[index] as Event;
				const result = outcome.results[k];
				if (!result) throw new Error("Person layer returned fewer results than events");
				event.person_id = result.person_id;
				event.person_created_at = result.created_at;
				const stamp = stampFor(event, result.properties);
				if (stamp === null) tooMany.add(event);
				else event.person_properties = stamp;
			}
			person = outcome.results[outcome.results.length - 1] ?? null;
		}

		// A personless event beside personful ones, or on its own, takes the
		// visitor's person if there is one — and no snapshot. Without one, it
		// takes the id the visitor would get, and no creation time; an event
		// kept on its own, no one's (`NO_PERSON_ID`), so it is no visitor.
		const derived = person
			? null
			: isUnlinked(distinctId)
				? NO_PERSON_ID
				: await personIdFor(tenant.project_id, distinctId);
		for (const [index, event] of events.entries()) {
			if (readsOnly[index]) {
				// PostHog's createEvent for a person it only read: the person and a
				// snapshot of it when there is one, the id it would get when not, and
				// never an upgrade.
				event.person_id = person?.person_id ?? (derived as string);
				event.person_created_at = person?.created_at ?? null;
				// One looked up without their properties, the batch having no room for them, is not stamped now.
				const stamp =
					person?.over !== undefined ? null : person ? stampFor(event, person.properties) : "{}";
				if (stamp === null) tooMany.add(event);
				else event.person_properties = stamp;
				continue;
			}
			if (!withoutPerson[index]) continue;
			event.person_id = person?.person_id ?? (derived as string);
			event.person_created_at = person?.created_at ?? null;
			// An opted-out project never upgrades: its events are personless
			// because the project said so, not because the SDK had not caught up.
			// Nor does an AI event: PostHog's AI lane only reads the person, and
			// nothing there marks one for upgrade.
			if (
				person &&
				!optedOut &&
				!isAiEvent(kept[index] as WireEvent) &&
				event.timestamp > person.created_at + FORCE_UPGRADE_GRACE_MS
			) {
				event.person_mode = "force_upgrade";
			}
		}
		for (const [index, event] of events.entries()) {
			// Past what the request's events may carry of their persons: not stored
			// now, nor its group written, and handed back to be sent again.
			if (tooMany.has(event)) {
				outcomes.set(event.event_id, "too_many");
				again.push(asSent(kept[index] as WireEvent));
				continue;
			}
			// `$groupidentify` writes a group, not a person: PostHog's
			// processGroupsStep, which runs after the person is written, drops an
			// event whose `$group_set` is not a plain object — an array or a string
			// would reach its Postgres as invalid JSON — and writes no group for a
			// personless one.
			if ((kept[index] as WireEvent).event === IDENTITY_EVENTS.groupIdentify) {
				const properties = asRecord((kept[index] as WireEvent).properties);
				if (!isGroupSet(properties.$group_set)) {
					outcomes.set(event.event_id, "dropped_in_ingestion");
					dropped++;
					continue;
				}
				const groupType = typeof properties.$group_type === "string" ? properties.$group_type : "";
				const groupKey = groupKeyOf(properties.$group_key);
				if (deps.groups && !withoutPerson[index] && groupType !== "" && groupKey !== "") {
					// A call to the group's object, taken first where the invocation counts
					// its subrequests: without one the event comes again, its group unwritten.
					if (!takes(deps.calls, 1)) {
						outcomes.set(event.event_id, "too_many");
						again.push(asSent(kept[index] as WireEvent));
						continue;
					}
					await deps.groups.identify(
						tenant.project_id,
						groupType,
						groupKey,
						asRecord(properties.$group_set),
						event.timestamp,
					);
				}
			}
			out.push(event);
			readFrom.set(event, kept[index] as WireEvent);
		}
	}

	// `person_key` is a pure function of `person_id`, and `person_id` is settled
	// by three different branches above. Deriving it once here, rather than
	// beside each of them, is what stops the two drifting apart — an event whose
	// key disagreed with its id would be counted as a different person by every
	// pre-aggregated query while looking correct in the raw table.
	for (const event of out) event.person_key = personKeyFor(event.person_id);
	// Each kept event stands for as many as were kept for it.
	if (sample > 1) {
		for (const event of out) {
			if (!UNSAMPLED_EVENTS.has(event.event)) event.sample_interval = sample;
		}
	}

	const doTouches = people.touches - touchesBefore;

	const sending = performance.now();
	const { delivered, tooBig } = out.length > 0 ? await emit(deps.sink, out) : NOTHING_SENT;
	const sinkMs = performance.now() - sending;
	const counts = { stored: 0, unsent: 0, too_big: 0 };
	const stored: Event[] = [];
	for (const [index, event] of out.entries()) {
		const outcome = tooBig.has(event.event_id)
			? "too_big"
			: index < delivered
				? "stored"
				: "unsent";
		outcomes.set(event.event_id, outcome);
		counts[outcome]++;
		if (outcome === "stored") stored.push(event);
	}

	// An issue made, reopened or spiking: told to the project's internal
	// destinations off the response path, as cymbal sends them on, once the
	// sink has answered for the exceptions that set them off.
	dispatchLifecycle(deps, tenant.project_id, lifecycle, outcomes);

	// The deduplicator told which of its events the sink did not take, so a
	// send of them again is stored; an event without an id of its own, every
	// one where any went unsent.
	const released = new Set<number>();
	for (const [index, wire] of admitted.entries()) {
		if (claim.copies.has(index) || claim.held.has(index)) continue;
		const outcome =
			typeof wire.uuid === "string" && wire.uuid !== "" ? outcomes.get(wire.uuid) : undefined;
		// One not stored for now (`too_many`) comes again too, and must be taken then.
		const comes = outcome === "unsent" || outcome === "too_many";
		if (comes || (outcome === undefined && counts.unsent + again.length > 0)) released.add(index);
	}
	const settling = claim.settle(released);
	if (deps.waitUntil) deps.waitUntil(settling);
	else await settling;

	// Whether the same request again gets further (`IngestResult.advances`):
	// what was stored stays claimed only under an id the event came with.
	const came = new Set(admitted.map((wire) => wire.uuid));
	const advances = claim.holds && stored.every((event) => came.has(event.event_id));

	// Where the deduplicator answered, what was stored goes on now, though some
	// of the batch went unsent: the client sends that part again, and the
	// deduplicator drops what of it was taken. Without it, the batch must
	// settle whole first, as below, or its stored part goes on twice.
	const settled = counts.unsent === 0 || claim.holds;

	// The aggregate goes **off** the response path, and is built from what was
	// **stored** — after the send, not beside it.
	//
	// Beside it looked free and was not: measured on a real deployment, a
	// second Pipelines send costs 0.4 s on a batch producing one rollup row and
	// over a second on one producing five hundred, even issued concurrently.
	// Two sends from one Worker contend.
	//
	// And beside it counted the wrong events. Built from the whole batch, the
	// rollup counted an event too big to store, which the events table never
	// holds, and an event the sink did not take — which the SDK then sends
	// again, so the rollup counted it twice and the events table once. Built
	// from the stored events, the two tables hold the same events, including
	// the same duplicates when a retried batch lands twice.
	//
	// A rollup row is **derived**: if it never lands, reconciliation finds the
	// hour short and dashboards read raw events for it — slower, correct. An
	// event is not derived, so its send stays awaited and its failure is still
	// reported to the client.
	const rows = deps.rollup && stored.length > 0 ? rollupRows(stored, now) : [];
	if (rows.length > 0 && deps.rollup) {
		const sending = deps.rollup.emit(rows).catch((error: unknown) => {
			console.error("rollup rows not delivered", error);
		});
		// Without a `waitUntil` — in Node, and in the tests — it is awaited, so
		// nothing silently escapes the end of the function.
		if (deps.waitUntil) deps.waitUntil(sending);
		else await sending;
	}

	// Heatmap points, off the response path, as the rollup's are: once the
	// batch is settled, so a batch the client sends again sends them once.
	// The `$$heatmap`s', and those of the events that were stored: one not
	// stored now, unsent or handed back, comes again with its points, and they
	// are sent then. What they take as rows is counted as stored events' is,
	// below.
	let heatmapBytes = 0;
	if (settled && deps.heatmaps) {
		heatmapBytes = ownBytes;
		for (const event of stored) {
			const from = readFrom.get(event);
			const own = from ? carried.get(from) : undefined;
			if (!own) continue;
			heatmapBytes += own.bytes;
			for (const row of own.rows) points.push(row);
		}
	}
	if (points.length > 0 && settled && deps.heatmaps) {
		const sending = deps.heatmaps.emit(points).catch((error: unknown) => {
			console.error("heatmap rows not delivered", error);
		});
		if (deps.waitUntil) deps.waitUntil(sending);
		else await sending;
	}

	// What was stored is what questions count, so it is what realtime cohorts count:
	// an event the sink did not take comes back, and is counted then.
	if (deps.tallies && stored.length > 0) deps.tallies.count(tenant.project_id, stored);

	// What was stored is what destinations are sent, once the whole batch is
	// settled, as heatmap points are: a batch the client sends again, because
	// the sink did not take some of it, is sent once, when it all lands.
	if (deps.destinations && stored.length > 0 && settled) {
		deps.destinations.dispatch(tenant.project_id, stored);
	}

	// And counted for the project's live alerts, once the batch is settled for the same
	// reason: what they count is what was stored (API.md §5.29).
	if (deps.live && stored.length > 0 && settled) deps.live.dispatch(tenant.project_id, stored);

	// And sampled for the project's AI evaluations, as PostHog's scheduler samples
	// generations, once the batch is settled for the same reason (API.md §5.43).
	if (deps.evaluations && stored.length > 0 && settled) {
		deps.evaluations.dispatch(tenant.project_id, stored);
	}

	// And the emails stored events set, for conversions' email match (API.md §5.61): what was
	// stored, once settled, so an event sent again is told once, as destinations are.
	if (deps.matches && stored.length > 0 && settled) deps.matches.see(tenant.project_id, stored);

	// Each group type an event names gets its index on first sight, as
	// PostHog's `addGroupProperties` gives one, so group flags can name it.
	if (deps.groupTypes) {
		const named = groupTypesNamed(wireEvents);
		if (named.length > 0) deps.groupTypes.see(tenant.project_id, named);
	}

	// The stored rows as the stream took them: each event's properties and its
	// person's, and the heatmap points' rows kept with them.
	let rowBytes = heatmapBytes;
	for (const event of stored) {
		rowBytes += utf8Bytes(event.properties) + (stampedOn.get(event) ?? 0);
	}
	deps.meter.record(tenant.project_id, {
		events: counts.stored,
		bytes_in: payload.bytes,
		do_touches: doTouches,
		...(rowBytes > 0 ? { row_bytes: rowBytes } : {}),
		...(sampledOut > 0 ? { sampled_out: sampledOut } : {}),
	});

	return {
		accepted: counts.stored,
		rejected,
		dropped,
		do_touches: doTouches,
		cache_hits: cacheHits,
		duplicates: claim.copies.size,
		personless,
		over_limit: false,
		unsent: counts.unsent + held + cookieless.unsent.length,
		too_big: counts.too_big,
		too_many: again.length,
		again,
		advances,
		stamped_bytes: stamped,
		heatmap_bytes: heatmapBytes,
		outcomes,
		timings: { dedupe: dedupeMs, sink: sinkMs, total: performance.now() - started },
	};
}

/** What the deduplicator said, or, without one or where it failed, that every event is new. */
interface Claimed {
	copies: ReadonlySet<number>;
	held: ReadonlySet<number>;
	settle(released: ReadonlySet<number>): Promise<void>;
	/** Whether it answered, so a send of the batch again is dropped where it was taken. */
	holds: boolean;
}

const NOTHING_CLAIMED: Claimed = {
	copies: new Set(),
	held: new Set(),
	settle: async () => {},
	holds: false,
};

/**
 * The batch without the events of people erased after it was captured
 * (`ErasedIds`): each naming an erased id — its distinct id, the anonymous
 * id it identifies, or the id it aliases — at or before the erasure. Without
 * the deployment's list, all of it; where the list can't be read, it throws.
 */
async function withoutErased(
	wires: readonly WireEvent[],
	deps: IngestDeps,
	tenant: Tenant,
	now: number,
): Promise<{ kept: readonly WireEvent[]; dropped: WireEvent[] }> {
	if (!deps.erased || wires.length === 0) return { kept: wires, dropped: [] };
	const named = wires.map(idsNamedBy);
	const erased = await deps.erased.erasedAt(tenant, [...new Set(named.flat())]);
	if (erased.size === 0) return { kept: wires, dropped: [] };
	const kept: WireEvent[] = [];
	const dropped: WireEvent[] = [];
	for (const [index, wire] of wires.entries()) {
		const gone = (named[index] ?? []).some((id) => (erased.get(id) ?? -Infinity) >= now);
		(gone ? dropped : kept).push(wire);
	}
	return { kept, dropped };
}

/** The distinct ids an event names: its own, the anonymous one it identifies, the one it aliases. */
function idsNamedBy(wire: WireEvent): string[] {
	const properties = asRecord(wire.properties);
	return [extractDistinctId(wire), properties.$anon_distinct_id, properties.alias].filter(
		(id): id is string => typeof id === "string" && id !== "",
	);
}

async function claimOf(
	wires: readonly WireEvent[],
	deps: IngestDeps,
	tenant: Tenant,
): Promise<Claimed> {
	if (!deps.dedupe || wires.length === 0) return NOTHING_CLAIMED;
	try {
		const claim = await deps.dedupe.claim(tenant, wires);
		return {
			copies: claim.copies,
			held: claim.held ?? new Set(),
			settle: (released) => claim.settle(released),
			holds: true,
		};
	} catch (error) {
		console.error("deduplicator failed: every event taken as new", error);
		return NOTHING_CLAIMED;
	}
}

/**
 * The batch as cookieless mode leaves it (`CookielessProcessor`): what
 * goes on, in order; what it dropped; and what the client must send again.
 * Without the deployment's processor an event sent cookieless is dropped,
 * as PostHog drops it with cookieless off everywhere: stored, it would make
 * every cookieless visitor one, the sentinel.
 */
async function withCookieless(
	wires: readonly WireEvent[],
	deps: IngestDeps,
	tenant: Tenant,
	sentAt: string | number | null,
	now: number,
): Promise<{ kept: readonly WireEvent[]; dropped: WireEvent[]; unsent: WireEvent[] }> {
	if (!wires.some(isCookieless)) return { kept: wires, dropped: [], unsent: [] };
	if (!deps.cookieless) {
		return {
			kept: wires.filter((wire) => !isCookieless(wire)),
			dropped: wires.filter(isCookieless),
			unsent: [],
		};
	}
	const outcomes = await deps.cookieless.process(tenant, wires, sentAt, now);
	if (outcomes.length !== wires.length) {
		throw new Error("Cookieless processing answered for a different number of events");
	}
	const kept: WireEvent[] = [];
	const dropped: WireEvent[] = [];
	const unsent: WireEvent[] = [];
	for (const [index, outcome] of outcomes.entries()) {
		const wire = wires[index] as WireEvent;
		if (outcome.kind === "kept") kept.push(outcome.event);
		else if (outcome.kind === "dropped") dropped.push(wire);
		else unsent.push(wire);
	}
	return { kept, dropped, unsent };
}

/** The group types a batch names: its events' `$groups`, and each `$groupidentify`'s type. */
export function groupTypesNamed(events: readonly WireEvent[]): string[] {
	const names = new Set<string>();
	for (const wire of events) {
		const properties = asRecord(wire.properties);
		const groups = properties.$groups;
		if (groups !== null && typeof groups === "object" && !Array.isArray(groups)) {
			for (const name of Object.keys(groups)) names.add(name);
		}
		if (
			wire.event === IDENTITY_EVENTS.groupIdentify &&
			typeof properties.$group_type === "string"
		) {
			names.add(properties.$group_type);
		}
	}
	return [...names];
}

/**
 * One request's events, grouped the way `person_event_daily` holds them.
 *
 * The same grouping the scheduled job asks R2 SQL for, done here because the
 * Worker is already holding the batch — and because R2 SQL cannot do it above
 * a certain density (see `ROLLUP_SCHEMA`). Partial by nature: this is the
 * aggregate of one request, and readers sum across however many rows a key
 * ends up with.
 *
 * Every event contributes, personless ones included: they all carry a
 * `person_key`, derived where there is no person, which is the key a person
 * born on that distinct id would have.
 */
export function rollupRows(events: Event[], slice: number): RollupRow[] {
	const rows = new Map<string, RollupRow>();
	for (const event of events) {
		const day = Math.floor(event.timestamp / DAY_MS) * DAY_MS;
		// Dated past the hour it arrived in: a row of its own (`ROLLUP_SCHEMA`).
		const ahead = rollupAheadOf(event.timestamp, slice) ?? "";
		const key = `${event.project_id}\u0000${day}\u0000${event.person_key}\u0000${event.event}\u0000${ahead}`;
		const existing = rows.get(key);
		// Each event counted as many as it stands for, its visitor sampled (`sample_interval`).
		const weight = event.sample_interval ?? 1;
		if (existing) {
			existing.events += weight;
			if (weight < (existing.sample_interval ?? 1)) existing.sample_interval = weight;
			if (event.timestamp < existing.first_ts) existing.first_ts = event.timestamp;
			if (event.timestamp > existing.last_ts) existing.last_ts = event.timestamp;
			continue;
		}
		rows.set(key, {
			project_id: event.project_id,
			day,
			person_key: event.person_key,
			event: event.event,
			events: weight,
			first_ts: event.timestamp,
			last_ts: event.timestamp,
			slice,
			sample_interval: event.sample_interval,
		});
	}
	return [...rows.values()];
}

const DAY_MS = 86_400_000;

/** An error's name and message, and its cause's, on one line: a log that shows only the stack shows neither. */
function describeError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const own = `${error.name}: ${error.message}`;
	return error.cause === undefined ? own : `${own}; cause: ${describeError(error.cause)}`;
}
const NOTHING_SENT = { delivered: 0, tooBig: new Set<string>() } as const;

/**
 * How many of `events`, from the first, the sink settled, and which it can
 * never store. A sink that fails part way says how far it got with a numeric
 * `delivered` on its error; one that says nothing is taken to have landed none.
 */
async function emit(
	sink: IngestDeps["sink"],
	events: Event[],
): Promise<{ delivered: number; tooBig: ReadonlySet<string> }> {
	try {
		const report = await sink.emit(events);
		return { delivered: events.length, tooBig: report?.too_big ?? NOTHING_SENT.tooBig };
	} catch (error) {
		const { delivered, too_big } = (error ?? {}) as { delivered?: unknown; too_big?: unknown };
		console.error(`sink refused events: ${describeError(error)}`);
		return {
			delivered:
				typeof delivered === "number" && delivered >= 0 && delivered <= events.length
					? delivered
					: 0,
			tooBig: too_big instanceof Set ? too_big : NOTHING_SENT.tooBig,
		};
	}
}

/**
 * Grouped by the same sanitized distinct_id that `normalize` stores and that
 * identity operations are keyed by. Extracting it any other way lets a padded
 * or numeric id land its identity operations on one Durable Object and its
 * person lookup on another — and a derived person id that no longer matches the
 * distinct_id on the stored row.
 */
function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * How many person reads a single batch may have in flight.
 *
 * A Worker may make ~1,000 subrequests, and a Durable Object call is one, so
 * an uncapped `Promise.all` over a large batch is a way to hit that limit
 * rather than a way to be fast. At ~235 ms a round trip, 32 at a time turns
 * 500 new visitors from about two minutes into about four seconds, which is
 * the shape of the win; going wider buys little and risks the ceiling.
 */
const LOOKUP_CONCURRENCY = 32;

/** What a deployment may raise it to, if it has measured that raising it helps. */
function lookupConcurrency(deps: IngestDeps): number {
	const configured = deps.lookup_concurrency;
	return Number.isFinite(configured) && (configured as number) > 0
		? Math.min(Math.trunc(configured as number), 256)
		: LOOKUP_CONCURRENCY;
}

/** `Promise.all` with a ceiling on how many run at once. Order is irrelevant here. */
async function inFlight<T>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (;;) {
			const index = next++;
			const item = items[index];
			if (item === undefined) return;
			await run(item);
		}
	});
	await Promise.all(workers);
}

/** One visitor's events, and everything about them that needs no I/O to decide. */
interface PreparedGroup {
	distinctId: string;
	wires: WireEvent[];
	/** What survives the contradiction filter. */
	kept: WireEvent[];
	withoutPerson: boolean[];
	readsOnly: boolean[];
	forced: boolean;
	/** `$feature_flag_called` events whose personhood depends on the lookup. */
	candidates: number[];
	/** Whether this group needs its person read before it can be processed. */
	needsLookup: boolean;
}

/** A group made ready: its events normalized, and the person steps the personful ones write. */
interface PlannedGroup {
	group: PreparedGroup;
	/** Its person as read before, null for none; `undefined` where it needed no read. */
	known: PersonRef | null | undefined;
	events: Event[];
	/** The indexes of the events that write a person, each with its step in `steps`. */
	personful: number[];
	steps: PersonStep[];
}

/**
 * Each group's steps written: all at once where the resolver takes them so
 * (`processAll`), else one group after another, in the batch's order.
 */
async function processAllOf(
	people: PersonResolver,
	projectId: string,
	work: PersonWork[],
): Promise<PersonOutcome[]> {
	if (work.length === 0) return [];
	if (people.processAll) {
		const outcomes = await people.processAll(projectId, work);
		if (outcomes.length !== work.length) {
			throw new Error("Person layer returned fewer outcomes than distinct ids");
		}
		return outcomes;
	}
	const outcomes: PersonOutcome[] = [];
	for (const one of work) outcomes.push(await people.process(projectId, one.distinctId, one.steps));
	return outcomes;
}

/**
 * Everything about a group that can be decided without asking anything.
 *
 * Split out so the prefetch pass and the loop agree by construction: which
 * groups need a read is exactly what decides which reads are issued, and
 * computing it twice is how the two would drift.
 */
function prepareGroup(
	distinctId: string,
	wires: WireEvent[],
	payload: WirePayload,
	tenant: Tenant,
	serverConversions = false,
): PreparedGroup {
	// A distinct id the protocol turned person processing off for — v1's
	// known-bad ids such as "null" — goes without a person and without a
	// lookup, identity events included: PostHog's force_disable_person_processing,
	// which unlike an event's own request drops nothing. So does an event kept
	// on its own (`isUnlinked`), whose id no person can have.
	const forced = payload.force_personless?.has(distinctId) === true || isUnlinked(distinctId);
	const kept = forced ? wires : wires.filter((wire) => !isContradictoryPersonless(wire));

	// Which events go without a person: those that asked, and — for a project
	// that opted into PostHog's default — a $feature_flag_called whose distinct
	// id has no person yet.
	// A server's conversion reads its person and nothing more, whatever it says of person
	// processing (it says none, for any caller that does not read it so): `serverConversions`.
	const withoutPerson = forced
		? kept.map(() => true)
		: serverConversions
			? kept.map(() => false)
			: kept.map(isPersonless);
	// An AI event only reads its person, as PostHog's AI lane does: it never
	// creates or updates one, and the `$set` it carries is dropped. Any `$ai_*`
	// name is one, a custom event sent with `capture()` included, as under
	// PostHog's prefix rule (wire-posthog's ai.ts).
	const readsOnly = kept.map(
		(wire, index) => !withoutPerson[index] && (serverConversions || isAiEvent(wire)),
	);

	let candidates: number[] = [];
	if (tenant.flag_called_personless && !forced) {
		// A personful event earlier in the batch creates the person before the
		// flag call is reached, so only candidates ahead of every one count.
		const firstPersonful = kept.findIndex(
			(wire, index) =>
				!withoutPerson[index] && !readsOnly[index] && !isFlagCalledPersonlessCandidate(wire),
		);
		candidates = kept.flatMap((wire, index) =>
			!withoutPerson[index] &&
			isFlagCalledPersonlessCandidate(wire) &&
			(firstPersonful === -1 || index < firstPersonful)
				? [index]
				: [],
		);
	}

	// A group that writes a person resolves through `process`, which is a write
	// and stays sequential. A group that only reads — every event personless or
	// AI — needs exactly one lookup, and so does one whose flag calls depend on
	// whether a person exists.
	const personful = kept.some((_, index) => !withoutPerson[index] && !readsOnly[index]);
	const needsLookup =
		distinctId !== "" && kept.length > 0 && !forced && (!personful || candidates.length > 0);

	return { distinctId, wires, kept, withoutPerson, readsOnly, forced, candidates, needsLookup };
}

/** The `$lib` the conversions endpoint stores its events with (`@plovent/api`'s `CONVERSIONS_LIB`). */
export const CONVERSIONS_LIB = "plovent-conversions";

/**
 * An event without the conversions endpoint's marks (API.md §5.61, §5.63):
 * its `$conversion_*` properties, and a `$lib` of `plovent-conversions`. A
 * page's capture is sent with the project's public token, so what it says of
 * itself would otherwise pass for a server's conversion: an ad platform told
 * of its revenue, and a real order's dedupe key taken first.
 */
export function withoutConversionMarks(wire: WireEvent): WireEvent {
	const properties = wire.properties;
	if (properties === null || typeof properties !== "object") return wire;
	const marked = Object.keys(properties).filter(
		(key) =>
			key.startsWith("$conversion_") || (key === "$lib" && properties.$lib === CONVERSIONS_LIB),
	);
	if (marked.length === 0) return wire;
	const kept = { ...properties };
	for (const key of marked) delete kept[key];
	return { ...wire, properties: kept };
}

/** The `$lib` the link redirect stores its clicks with (API.md §5.71). */
export const LINKS_LIB = "plovent-links";

/** The event a followed link is counted as (API.md §5.71). */
export const LINK_CLICK_EVENT = "$link_click";

/**
 * An event without a link click's marks (API.md §5.71): its `$link_*`
 * properties, and a `$lib` of `plovent-links`. A page's capture is sent
 * with the project's public token, so what it says of itself would
 * otherwise pass for a click the deployment redirected, and a link's count
 * could be made up by anyone.
 */
export function withoutLinkMarks(wire: WireEvent): WireEvent {
	const properties = wire.properties;
	if (properties === null || typeof properties !== "object") return wire;
	const marked = Object.keys(properties).filter(
		(key) => key.startsWith("$link_") || (key === "$lib" && properties.$lib === LINKS_LIB),
	);
	if (marked.length === 0) return wire;
	const kept = { ...properties };
	for (const key of marked) delete kept[key];
	return { ...wire, properties: kept };
}

/** The person property a visitor's last answer about advertising is kept in (API.md §5.63). */
export const AD_ANSWER_PROPERTY = "$ad_consent";

/**
 * An event that says the visitor's answer about advertising (`ad_consent`,
 * which the browser library writes on every event once it is given, API.md
 * §5.46) keeps it on their person too, as `$ad_consent`, true or false:
 * their last answer, which an event that says none, a server's conversion
 * for them among them, is then held to (`consentOf` in
 * `@plovent/destinations`). Where the event sets `$ad_consent` itself, that
 * stands; an `ad_consent` that is no answer keeps nothing. A person's
 * property like any other: read with them, and erased with them.
 */
export function withAdAnswer(wire: WireEvent): WireEvent {
	const properties = wire.properties;
	if (properties === null || typeof properties !== "object" || Array.isArray(properties))
		return wire;
	const said = (properties as Record<string, unknown>).ad_consent;
	const answer =
		said === true || said === "granted" || said === "true"
			? true
			: said === false || said === "denied" || said === "false"
				? false
				: undefined;
	if (answer === undefined) return wire;
	const set = (properties as Record<string, unknown>).$set;
	const kept =
		set !== null && typeof set === "object" && !Array.isArray(set)
			? (set as Record<string, unknown>)
			: {};
	if (Object.hasOwn(kept, AD_ANSWER_PROPERTY)) return wire;
	return {
		...wire,
		properties: { ...properties, $set: { ...kept, [AD_ANSWER_PROPERTY]: answer } },
	};
}

/** The page addresses an event names, as itself and as a person's `$set`/`$set_once` keep them. */
const ADDRESSES = [
	"$current_url",
	"$session_entry_url",
	"$referrer",
	"$session_entry_referrer",
	"$initial_current_url",
	"$initial_referrer",
	"$initial_session_entry_url",
	"$initial_session_entry_referrer",
	"$prev_pageview_url",
] as const;

/** A record's values without `plv_rt`, those of `keys` or all of them; the same object where none carries it. */
function routeless(
	properties: Record<string, unknown>,
	keys: readonly string[] = Object.keys(properties),
): Record<string, unknown> {
	let out = properties;
	for (const key of keys) {
		const value = properties[key];
		const cut = withoutRouteLinksParam(value);
		if (cut === value) continue;
		if (out === properties) out = { ...properties };
		out[key] = cut;
	}
	return out;
}

/** A `$heatmap_data` whose pages carry no `plv_rt`: one page's points together, however it was spelled. */
function heatmapWithoutRoute(data: unknown): unknown {
	if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
	const pages = Object.entries(data as Record<string, unknown>);
	if (!pages.some(([page]) => page.includes("plv_rt="))) return data;
	const out: Record<string, unknown> = {};
	for (const [page, points] of pages) {
		const cut = withoutRouteLinksParam(page);
		const had = out[cut];
		out[cut] = Array.isArray(had) && Array.isArray(points) ? [...had, ...points] : (had ?? points);
	}
	return out;
}

/**
 * An event without a router's routes carried in the site's own links
 * (`plv_rt`, API.md §5.62) in what it keeps of an address: the addresses it
 * names, its `$set` and `$set_once` included; the links autocapture read
 * (`$elements_chain`, and each of `$elements`), which the browser has just
 * written the routes into as one is followed; and the pages its heatmap
 * points are of (`$heatmap_data`'s keys). The parameter lives in the page
 * address alone, and the privacy notice says no analytics keeps it.
 */
export function withoutRouteLinks(wire: WireEvent): WireEvent {
	const properties = wire.properties;
	if (properties === null || typeof properties !== "object" || Array.isArray(properties))
		return wire;
	const given = properties as Record<string, unknown>;
	const top = routeless(given, [...ADDRESSES, "$elements_chain"]);
	const more: Record<string, unknown> = {};
	for (const key of ["$set", "$set_once"] as const) {
		const set = top[key];
		if (set === null || typeof set !== "object" || Array.isArray(set)) continue;
		const cut = routeless(set as Record<string, unknown>, ADDRESSES);
		if (cut !== set) more[key] = cut;
	}
	const elements = top.$elements;
	if (Array.isArray(elements)) {
		const cut = elements.map((element: unknown) =>
			element !== null && typeof element === "object" && !Array.isArray(element)
				? routeless(element as Record<string, unknown>)
				: element,
		);
		if (cut.some((element, at) => element !== elements[at])) more.$elements = cut;
	}
	const heatmap = heatmapWithoutRoute(top.$heatmap_data);
	if (heatmap !== top.$heatmap_data) more.$heatmap_data = heatmap;
	if (top === given && Object.keys(more).length === 0) return wire;
	return { ...wire, properties: { ...top, ...more } };
}

function groupByDistinctId(events: WireEvent[]): Map<string, WireEvent[]> {
	const groups = new Map<string, WireEvent[]>();
	for (const event of events) {
		const distinctId = extractDistinctId(event);
		const existing = groups.get(distinctId);
		if (existing) existing.push(event);
		else groups.set(distinctId, [event]);
	}
	return groups;
}

function firstEventToken(events: WireEvent[]): string | null {
	for (const event of events) {
		if (typeof event.api_key === "string" && event.api_key) return event.api_key;
	}
	return null;
}
