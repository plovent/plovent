/**
 * The person layer: PostHog's person semantics, run across identity objects.
 *
 * Ported from PostHog's ingestion (MIT, (c) PostHog Inc.) at commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f, and tested against its own
 * scenarios in `posthog-person-state.test.ts`:
 *
 *   nodejs/src/ingestion/common/persons/person-merge-service.ts   when to merge
 *   nodejs/src/ingestion/common/persons/person-merge-postgres.ts  how
 *   nodejs/src/ingestion/common/steps/event-processing/process-personless-step.ts
 *                                                                 lookups
 *   nodejs/src/common/persons/repositories/postgres-person-repository.ts
 *                                  last_seen_at at creation; the tombstone
 *   personhog's FoldPersonDocumentResponse     last_seen_at across a merge
 *   nodejs/src/common/utils/db/utils.ts        the persons table's rows
 *
 * ## The merge table
 *
 * `$identify` (with `$anon_distinct_id`), `$create_alias` and
 * `$merge_dangerously` (with `alias`) ask to merge the *other* distinct id's
 * person into the event's own. What happens depends on who already has a
 * person:
 *
 *   neither        a person is born on the event's distinct id, identified,
 *                  with both ids
 *   only other's   the event's id is **attached to the other's person**, which
 *                  keeps its id — nothing is merged
 *   only event's   the other id is attached to the event's person
 *   same person    nothing
 *   both, apart    the other person is merged into the event's: the event's
 *                  person wins property conflicts, keeps the older created_at,
 *                  and takes every one of the other's distinct ids —
 *                  **unless the other person is already identified**, in which
 *                  case nothing is merged (`$merge_dangerously` merges anyway)
 *
 * The same id twice, or an illegal id (`null`, `undefined`, blank — see
 * `isDistinctIdIllegal`), is not merged at all. Otherwise, merged or not, the
 * event's person is marked identified.
 *
 * ## Across objects, without transactions
 *
 * PostHog runs each merge in one Postgres transaction. Here the persons involved
 * live in different cells, most often of different Durable Objects (do.ts),
 * so a merge is a short protocol instead:
 * each step is atomic in its object, the source object's `mergeAway` is the
 * commit point, and every other step is idempotent and can be re-run. When a
 * step finds the world changed under it — an id got a person meanwhile, a
 * person was merged elsewhere — the merge starts again from fresh lookups,
 * a bounded number of times; then it is dropped and the event's own person is
 * used, which is PostHog's answer to a merge that keeps losing a race.
 *
 * Two races remain once a merge has committed, and both are closed here. The
 * survivor can itself be merged away while ids are still moving to it, so the
 * merge checks the survivor afterwards and follows it, moving the ids again.
 * And an id can be attached to a person that is merged away before the event's
 * writes land, so it is moved on to wherever those writes did land.
 *
 * Overrides are not collected here. Each object writes one in the same write
 * as the mapping change it records, and delivers it itself (see do.ts).
 *
 * ## Touches
 *
 * An event from a person already in cache, whose property writes are not
 * worth a write and whose hour is not a new last-seen, touches no object.
 * Otherwise ordinary events touch one object, or two when their distinct id
 * belongs to a person born on another. A
 * merge touches both ids' objects, then the objects it writes: four for the
 * common first `$identify`; when two persons fuse, five — the last checking the
 * survivor is still live — plus one per further distinct id moved. A personless
 * event's lookup touches one object, then nothing for as long as the answer
 * stays cached, whether or not a person was found. A run of merges of new
 * ids into a person the event's id has touches each new id's object twice,
 * at once (`attachRun`), and the person's once for all of them.
 */

import {
	applyPersonSteps,
	isDistinctIdUnmergeable,
	type PersonOutcome,
	type PersonRef,
	type PersonResolver,
	personIdFor,
} from "@plovent/ingest";
import type { PersonStep, Properties } from "@plovent/schema";
import {
	type AbsorbResult,
	type ApplyResult,
	type AttachResult,
	type CreateResult,
	type EnsureResult,
	type LookupResult,
	type MergeAwayResult,
	type MoveResult,
	type PersonState,
	type ReadResult,
	SNAPSHOTS_MAX_CHARS,
	type Snapshots,
} from "./core.ts";
import { type Calls, CALLS_FLOOR, MERGE_CALLS } from "./subrequests.ts";

/** One identity object, however it is reached. */
export interface PersonObject {
	lookup(distinctId: string, allow?: number): Promise<LookupResult>;
	read(allow?: number): Promise<ReadResult>;
	ensure(
		projectId: string,
		distinctId: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact?: boolean,
		allow?: number,
	): Promise<EnsureResult>;
	apply(
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact?: boolean,
		allow?: number,
	): Promise<ApplyResult>;
	createForMerge(
		projectId: string,
		targetDistinctId: string,
		otherDistinctId: string,
		stepJson: string,
	): Promise<CreateResult>;
	attach(projectId: string, distinctId: string, personId: string): Promise<AttachResult>;
	mergeAway(targetPersonId: string, allowIdentified: boolean): Promise<MergeAwayResult>;
	absorb(sourceJson: string, stepJson: string): Promise<AbsorbResult>;
	move(distinctId: string, fromPersonId: string, toPersonId: string): Promise<MoveResult>;
}

/** The cell named by a person id, in its project's pools. */
export type PersonObjects = (projectId: string, personId: string) => PersonObject;

/**
 * A cached answer: the person, or the knowledge that there is none. `chars`
 * is its JSON's length where answering it read it into an object (the colo's
 * cache): none where the isolate held it already, which costs a call nothing.
 */
export interface CacheEntry {
	person: PersonRef | null;
	chars?: number;
}

/**
 * Where a distinct id's person was last seen — as stored, not as any one
 * event's snapshot. Stale entries are expected: a cached person that has since
 * merged is detected and followed.
 */
export interface PersonCache {
	get(projectId: string, distinctId: string): Promise<CacheEntry | null>;
	set(projectId: string, distinctId: string, person: PersonRef | null): void;
	delete(projectId: string, distinctId: string): void;
}

export interface PersonLayerOptions {
	objects: PersonObjects;
	cache?: PersonCache;
	/**
	 * The invocation's subrequests, where it counts them (an ingest queue's
	 * consumer): every object call is spent from it, and none is started with
	 * fewer than `keep` left. A distinct id's events are then answered `later`,
	 * nothing of a merge begun, and come again in an invocation with more.
	 */
	calls?: Calls;
}

/** PostHog retries a merge that keeps meeting a changed world, then drops it. */
const MAX_MERGE_ATTEMPTS = 3;

/** A merged person points at its survivor; chains are short, but bounded anyway. */
const MAX_HOPS = 8;

/**
 * The most merges one run attaches together (`attachRun`): its lookups and
 * attaches are a call each, so a run costs about twice this, well inside an
 * invocation's 10,000 subrequests, and its writes one call.
 */
export const ATTACH_RUN = 250;

/** A run's lookups or attaches in flight at once, as many as an erasure's wipes. */
export const ATTACH_CONCURRENCY = 32;

/** Each of `items` through `run`, at most `limit` at once; the first failure fails it. */
async function eachAtOnce<T>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await run(items[next++] as T);
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

interface MergeRequest {
	other: string;
	allowIdentified: boolean;
}

interface Applied {
	/** The person as stored after the writes. */
	person: PersonState;
	results: PersonRef[];
}

interface MergeOutcome {
	/** The person the event belongs to now. Null if the merge was dropped. */
	personId: string | null;
	/** Set when the merge already applied the event's writes. */
	applied: Applied | null;
	/** Ids to list on the survivor, alongside the event's writes. */
	addIds: string[];
	/** An id attached to a person, which has to follow that person if it merges. */
	attached: { distinct_id: string; person_id: string } | null;
	/** Distinct ids whose person changed, so their cache entries are stale. */
	moved: string[];
}

interface Found {
	person: PersonState;
	homeVersion: number;
	/** The person's properties' length, where they are past what was asked for and not here. */
	over?: number;
}

/**
 * What one call may hold of persons where its caller says (`allow`, as an
 * object counts it: `OverResult`), and what it holds so far. Each object is
 * asked with what is left and writes nothing past it; a merge, whose objects
 * are not asked so, stops before it starts where what it will answer is past
 * it. Never stopped between a merge's writes.
 */
interface Room {
	allow: number | undefined;
	held: number;
	/** Distinct ids whose person the call changed, so their cache entries are stale. */
	moved: Set<string>;
}

/**
 * A call stopped because it would hold more of persons than it may: `chars`,
 * what it would have. Or, `later`, because the invocation has too few
 * subrequests left to ask their objects (`PersonLayerOptions.calls`).
 */
class Over extends Error {
	readonly chars: number;
	readonly later: boolean;
	constructor(chars: number, later = false) {
		super(
			later
				? "too few subrequests left to ask a person"
				: "more of a person than the caller has room for",
		);
		this.chars = chars;
		this.later = later;
	}
}

const left = (room: Room): number | undefined =>
	room.allow === undefined ? undefined : Math.max(0, room.allow - room.held);

/** What an object's answer holds of its person: the person as stored, and each snapshot. */
const answered = (person: PersonState, snapshots: readonly string[]): number =>
	snapshots.reduce((chars, text) => chars + text.length, person.properties_json.length);

export class PersonLayer implements PersonResolver {
	touches = 0;

	private readonly objects: PersonObjects;
	private readonly cache: PersonCache | undefined;
	private readonly calls: Calls | undefined;

	constructor(options: PersonLayerOptions) {
		this.objects = options.objects;
		this.cache = options.cache;
		this.calls = options.calls;
	}

	/** Whether the invocation has `n` calls to ask with, past what it keeps: always, where it counts none. */
	private has(n: number): boolean {
		return !this.calls || this.calls.allowance.left - n >= this.calls.keep;
	}

	/** Stops the call (`Over`, `later`) where the invocation has not `n` calls to ask with. */
	private asks(n: number): void {
		if (!this.has(n)) throw new Over(0, true);
	}

	async process(
		projectId: string,
		distinctId: string,
		steps: PersonStep[],
		allow?: number,
	): Promise<PersonOutcome> {
		if (steps.length === 0) return { results: [], cached: false };
		const room: Room = { allow, held: 0, moved: new Set() };
		try {
			return { ...(await this.processIn(projectId, distinctId, steps, room)), bytes: room.held };
		} catch (error) {
			if (!(error instanceof Over)) throw error;
			// What the steps before it wrote stays written, and is applied again when
			// the events come again, as any retried message's are; what the caches
			// hold of whom they changed is forgotten.
			// The event's own id among them, where it was attached: no answer
			// replaces what is kept of it here, as one does where the call ends.
			if (this.cache) {
				for (const id of room.moved) this.cache.delete(projectId, id);
				if (room.held > 0) this.cache.delete(projectId, distinctId);
			}
			return error.later
				? { results: [], cached: false, later: true }
				: { results: [], cached: false, over: error.chars };
		}
	}

	private async processIn(
		projectId: string,
		distinctId: string,
		steps: PersonStep[],
		room: Room,
	): Promise<PersonOutcome> {
		const merges = steps.map((step) => mergeRequest(distinctId, step));
		const entry = this.cache ? await this.cache.get(projectId, distinctId) : null;
		const cached = entry?.person ?? null;

		// The hot path: a known person, and nothing in these events worth a
		// write. No object is touched. Changes that are not worth a write — a new
		// $current_url, say — still reach each event's snapshot. A cached person
		// whose last-seen is unknown sends any last-seen hour to the object, which
		// knows.
		if (cached && merges.every((merge) => merge === null)) {
			const applied = applyPersonSteps(
				steps.map((step) => step.ops),
				cached.properties,
				cached.last_seen_at ?? null,
			);
			// A write refused for size is the object's to refuse too, and to say.
			if (!applied.write && applied.refused === 0) {
				const shown = budgeted(applied.snapshots, cached.properties, applied.bytes);
				// The cached person where the cache read them for this, and each other snapshot.
				const others = new Set(shown).size - (shown.includes(cached.properties) ? 1 : 0);
				const chars = (entry?.chars ?? 0) + others * (applied.bytes ?? 0);
				if (room.allow !== undefined && chars > room.allow) throw new Over(chars);
				room.held = chars;
				const results = shown.map((properties) => ({ ...cached, properties }));
				return { results, cached: true };
			}
		}

		const results: PersonRef[] = [];
		const moved = room.moved;
		let personId = cached?.person_id ?? null;
		let latest: PersonState | null = null;
		let pending: PersonStep[] = [];

		const run = async (batch: PersonStep[], markIdentified: boolean, addIds: string[]) => {
			// A write is a call or two, its person's home and where they live.
			this.asks(2);
			const applied = await this.applySteps(
				projectId,
				distinctId,
				personId,
				batch,
				markIdentified,
				addIds,
				room,
			);
			personId = applied.person.person_id;
			latest = applied.person;
			results.push(...applied.results);
		};

		for (let index = 0; index < steps.length; index++) {
			const step = steps[index] as PersonStep;
			const merge = merges[index];
			if (!merge) {
				pending.push(step);
				continue;
			}
			if (pending.length > 0) await run(pending, false, []);
			pending = [];

			// A merge is never begun without the calls to finish it.
			this.asks(MERGE_CALLS);
			// A run of merges of ids with no person into the event's: attached at once.
			const attachedRun = await this.attachRun(projectId, distinctId, steps, merges, index, room);
			if (attachedRun) {
				for (const id of attachedRun.moved) moved.add(id);
				if (attachedRun.taken > 0 && attachedRun.applied) {
					personId = attachedRun.applied.person.person_id;
					latest = attachedRun.applied.person;
					results.push(...attachedRun.applied.results);
					index += attachedRun.taken - 1;
					continue;
				}
			}

			const outcome = await this.merge(projectId, distinctId, merge, step, room);
			for (const id of outcome.moved) moved.add(id);
			if (outcome.applied) {
				personId = outcome.applied.person.person_id;
				latest = outcome.applied.person;
				results.push(...outcome.applied.results);
				continue;
			}
			// Attached, refused or dropped: the event's own writes land on the
			// person it now belongs to, which is marked identified whatever the
			// merge's outcome. PostHog sets that flag before merging.
			personId = outcome.personId;
			try {
				await run([step], true, outcome.addIds);
			} catch (error) {
				if (error instanceof Over) await this.list(projectId, personId, outcome.addIds, room);
				throw error;
			}
			const attached = outcome.attached;
			if (attached && personId !== attached.person_id) {
				// The person it was attached to merged away before the writes landed.
				await this.repairHome(
					projectId,
					attached.distinct_id,
					attached.person_id,
					personId as string,
				);
				moved.add(attached.distinct_id);
			}
		}
		if (pending.length > 0) await run(pending, false, []);

		if (this.cache) {
			for (const id of moved) if (id !== distinctId) this.cache.delete(projectId, id);
			if (latest) this.cache.set(projectId, distinctId, stored(latest));
		}
		return { results, cached: false };
	}

	async lookup(projectId: string, distinctId: string, allow?: number): Promise<PersonRef | null> {
		const entry = this.cache ? await this.cache.get(projectId, distinctId) : null;
		if (entry)
			return entry.person && entry.chars ? { ...entry.person, bytes: entry.chars } : entry.person;
		// Too few calls left to ask: not known now, and no one's until it is asked again.
		if (!this.has(2)) return { person_id: "", properties: {}, created_at: 0, later: true };
		const found = await this.find(projectId, distinctId, allow);
		// More than the caller has room for: who they are, without their properties, and not cached so.
		if (found?.over !== undefined) return { ...stored(found.person), over: found.over };
		const person = found ? stored(found.person) : null;
		// Cached either way: an anonymous visitor's next batch in this colo costs
		// nothing.
		this.cache?.set(projectId, distinctId, person);
		return person && found ? { ...person, bytes: found.person.properties_json.length } : person;
	}

	/**
	 * Applies events' property writes to the distinct id's person, creating it
	 * on first sight. `hint` is where the person was last seen; it is followed
	 * if that person has merged since.
	 */
	private async applySteps(
		projectId: string,
		distinctId: string,
		hint: string | null,
		steps: PersonStep[],
		markIdentified: boolean,
		addIds: string[],
		room: Room,
	): Promise<Applied> {
		const stepsJson = JSON.stringify(steps);
		const addIdsJson = JSON.stringify(addIds);

		if (hint) {
			const applied = await this.applyAt(
				projectId,
				hint,
				stepsJson,
				markIdentified,
				addIdsJson,
				room,
			);
			if (applied) {
				// Followed through a merge: if the id's home still names the old
				// person, point it at the one the writes landed on.
				if (applied.person.person_id !== hint) {
					await this.repairHome(projectId, distinctId, hint, applied.person.person_id);
				}
				return applied;
			}
			// The hint named no person at all: a stale cache entry for an object
			// that was never a person. Resolve from scratch.
		}

		const homeId = await personIdFor(projectId, distinctId);
		const home = await this.object(projectId, homeId).ensure(
			projectId,
			distinctId,
			stepsJson,
			markIdentified,
			addIdsJson,
			true,
			left(room),
		);
		if (home.kind === "over") throw new Over(room.held + home.chars);
		if (home.kind === "person") {
			room.held += answered(home.person, home.snapshots_json);
			return { person: home.person, results: refs(home.person, home) };
		}

		const applied = await this.applyAt(
			projectId,
			home.person_id,
			stepsJson,
			markIdentified,
			addIdsJson,
			room,
		);
		if (!applied)
			throw new Error(
				`Distinct id ${distinctId} points at person ${home.person_id}, which does not exist`,
			);
		if (applied.person.person_id !== home.person_id) {
			// The home pointed at a person merged away since, and the move that
			// should have followed never landed. Repair it now.
			await this.repairHome(projectId, distinctId, home.person_id, applied.person.person_id);
		}
		return applied;
	}

	/** Applies at a person, following merges. Null if no person lives there. */
	private async applyAt(
		projectId: string,
		personId: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		room: Room,
	): Promise<Applied | null> {
		let target = personId;
		for (let hop = 0; hop < MAX_HOPS; hop++) {
			const result = await this.object(projectId, target).apply(
				stepsJson,
				markIdentified,
				addIdsJson,
				true,
				left(room),
			);
			if (result.kind === "over") throw new Over(room.held + result.chars);
			if (result.kind === "person") {
				room.held += answered(result.person, result.snapshots_json);
				return { person: result.person, results: refs(result.person, result) };
			}
			if (result.kind === "missing") return null;
			target = result.merged_into;
		}
		throw new Error(`Merge chain from person ${personId} is longer than ${MAX_HOPS}`);
	}

	/**
	 * The merges from `from` on, while each is the table's "only event's" row
	 * (its other id has no person, the event's id has one) or already one
	 * person, done together: each other id looked up and attached at once,
	 * `ATTACH_CONCURRENCY` at a time, and the events' writes applied in one
	 * call, in order, with the ids listed on the person. Each merge alone is
	 * a lookup of both ids, an attach and an apply, one after another: about
	 * a second each live, so 5,000 `$identify` of one id took over an hour.
	 *
	 * What it takes is what `merge` would have done, step by step: an
	 * "only event's" merge attaches and applies with the id added, and one
	 * person applies, both marking the person identified. It stops before
	 * the first merge that is anything else, which `merge` takes; so does an
	 * attach refused because the id got a person meanwhile. An id attached
	 * past that one is listed on the person now, and its step finds it one
	 * person later. Null where there is no run of two to take.
	 */
	private async attachRun(
		projectId: string,
		target: string,
		steps: readonly PersonStep[],
		merges: readonly (MergeRequest | null)[],
		from: number,
		room: Room,
	): Promise<{ taken: number; applied: Applied | null; moved: string[] } | null> {
		let end = from;
		while (end < steps.length && end - from < ATTACH_RUN && merges[end]) end++;
		if (end - from < 2) return null;

		// Who each id's person is, never what they hold: asked with room for none of it.
		const into = await this.find(projectId, target, 0);
		if (!into) return null;
		const personId = into.person.person_id;

		const others = [
			...new Set(merges.slice(from, end).map((merge) => (merge as MergeRequest).other)),
		];
		// A lookup and an attach each, and the write: without the calls for all of it, a merge at a time.
		if (!this.has(2 * others.length + MERGE_CALLS)) return null;
		const found = new Map<string, LookupResult>();
		await eachAtOnce(others, ATTACH_CONCURRENCY, async (other) => {
			const homeId = await personIdFor(projectId, other);
			found.set(other, await this.object(projectId, homeId).lookup(other, 0));
		});

		// The merges this can take: up to the first whose other id has another person.
		const fresh: string[] = [];
		const ones = new Set<string>();
		let taken = 0;
		for (let index = from; index < end; index++) {
			const other = (merges[index] as MergeRequest).other;
			const look = found.get(other);
			if (look?.kind === "none") {
				if (!ones.has(other)) fresh.push(other);
			} else if (
				!(look?.kind === "person" && look.person.person_id === personId) &&
				!(look?.kind === "elsewhere" && look.person_id === personId)
			)
				break;
			ones.add(other);
			taken++;
		}
		if (taken === 0) return null;

		const attached = new Set<string>();
		await eachAtOnce(fresh, ATTACH_CONCURRENCY, async (other) => {
			const homeId = await personIdFor(projectId, other);
			const result = await this.object(projectId, homeId).attach(projectId, other, personId);
			if (result.attached) attached.add(other);
		});
		// An id that got a person meanwhile: the merges from its own on are `merge`'s.
		for (let index = from; index < from + taken; index++) {
			const other = (merges[index] as MergeRequest).other;
			if (found.get(other)?.kind === "none" && !attached.has(other)) {
				taken = index - from;
				break;
			}
		}

		const listed = [...attached];
		if (taken === 0 && listed.length === 0) return null;
		// With them, the ids found this person's already, listed again, which adds
		// nothing where they are: attached by a call that failed before this
		// write, they come again here, and nothing else would list them (`merge`).
		const theirs = [...ones].filter(
			(other) => !attached.has(other) && found.get(other)?.kind !== "none",
		);
		let applied: Applied;
		try {
			applied = await this.applySteps(
				projectId,
				target,
				personId,
				steps.slice(from, from + taken),
				true,
				[...listed, ...theirs],
				room,
			);
		} catch (error) {
			if (error instanceof Over) await this.list(projectId, personId, listed, room);
			throw error;
		}
		// The person merged away before the writes landed: the ids follow it.
		if (applied.person.person_id !== personId) {
			for (const id of listed)
				await this.repairHome(projectId, id, personId, applied.person.person_id);
		}
		return { taken, applied, moved: listed };
	}

	/**
	 * Ids attached to a person, listed on them where the call stops for room
	 * (`Over`) before the write that would have listed them. An id's home is
	 * written when it is attached, and the events that come again find it one
	 * person and attach nothing, so nothing later would list it: and an
	 * erasure reaches a person's ids by their list. No step is applied, and
	 * the person, answered whole whatever the caller's room, is let go at once.
	 */
	private async list(
		projectId: string,
		personId: string | null,
		ids: readonly string[],
		room: Room,
	): Promise<void> {
		if (!personId || ids.length === 0) return;
		for (const id of ids) room.moved.add(id);
		const unheld: Room = { allow: undefined, held: 0, moved: room.moved };
		await this.applyAt(projectId, personId, "[]", false, JSON.stringify(ids), unheld);
	}

	/** PostHog's mergeSingle. See the table at the top of this file. */
	private async merge(
		projectId: string,
		target: string,
		request: MergeRequest,
		step: PersonStep,
		room: Room,
	): Promise<MergeOutcome> {
		const other = request.other;
		const targetHome = await personIdFor(projectId, target);
		const otherHome = await personIdFor(projectId, other);
		const stepJson = JSON.stringify(step);

		for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
			// Who they are and how much each holds, without it: a merge reads no properties here.
			const [source, into] = await Promise.all([
				this.find(projectId, other, 0),
				this.find(projectId, target, 0),
			]);

			if (!source && !into) {
				// The person the event makes, and its snapshot of them: no more than it
				// carries, twice. Past what the call may hold, no one is made.
				if (room.allow !== undefined && room.held + 2 * stepJson.length > room.allow)
					throw new Over(room.held + 2 * stepJson.length);
				const created = await this.object(projectId, targetHome).createForMerge(
					projectId,
					target,
					other,
					stepJson,
				);
				if (created.kind === "exists") continue;
				const personId = created.person.person_id;
				const attached = await this.object(projectId, otherHome).attach(projectId, other, personId);
				// The other id got a person of its own meanwhile; the next attempt
				// sees two persons and merges them.
				if (!attached.attached) continue;
				room.held += created.snapshot_json.length;
				return {
					personId,
					applied: {
						person: created.person,
						results: refs(created.person, { snapshots_json: [created.snapshot_json] }),
					},
					addIds: [],
					attached: null,
					moved: [other],
				};
			}

			if (source && !into) {
				const personId = source.person.person_id;
				const attached = await this.object(projectId, targetHome).attach(
					projectId,
					target,
					personId,
				);
				if (!attached.attached) continue;
				return {
					personId,
					applied: null,
					addIds: [target],
					attached: { distinct_id: target, person_id: personId },
					moved: [target],
				};
			}

			if (!source && into) {
				const personId = into.person.person_id;
				const attached = await this.object(projectId, otherHome).attach(projectId, other, personId);
				if (!attached.attached) continue;
				return {
					personId,
					applied: null,
					addIds: [other],
					attached: { distinct_id: other, person_id: personId },
					moved: [other],
				};
			}

			if (!source || !into) throw new Error("unreachable");
			const sourceId = source.person.person_id;
			const intoId = into.person.person_id;
			const unmerged: MergeOutcome = {
				personId: intoId,
				applied: null,
				addIds: [],
				attached: null,
				moved: [],
			};

			// Already one person. Nothing to record: the attach or merge that made
			// it so wrote its overrides, durably, in the same write. But both ids
			// are listed on the person again, which adds nothing where they are: an
			// id's home is written when it is attached and the person's list by the
			// call after, so one that failed between them comes again here, and
			// nothing else would list the id, which an erasure reaches by that list.
			if (sourceId === intoId) return { ...unmerged, addIds: [target, other] };

			// PostHog's rule against fusing two real users who shared a browser.
			if (source.person.is_identified && !request.allowIdentified) return unmerged;

			// What merging answers: the source whole, then the survivor holding both
			// and the event's snapshot of them. Past what the call may hold, it
			// stops before anything is merged.
			const both = held(source) + held(into) + stepJson.length;
			if (room.allow !== undefined && room.held + held(source) + 2 * both > room.allow)
				throw new Over(room.held + held(source) + 2 * both);

			const away = await this.object(projectId, sourceId).mergeAway(
				intoId,
				request.allowIdentified,
			);
			if (away.kind === "refused") return unmerged;
			if (away.kind !== "merged") continue;

			// Committed. From here every step only re-runs if it has to.
			let survivor = intoId;
			let absorbed: Applied | null = null;
			const sourceJson = JSON.stringify(away.source);
			for (let hop = 0; !absorbed; hop++) {
				if (hop >= MAX_HOPS)
					throw new Error(`Merge chain from person ${intoId} is longer than ${MAX_HOPS}`);
				const result = await this.object(projectId, survivor).absorb(sourceJson, stepJson);
				if (result.kind === "missing") throw new Error(`Merge target ${survivor} does not exist`);
				if (result.kind === "merged") survivor = result.merged_into;
				else {
					// Its snapshot alone: of the persons a call's merges answer, only the last is kept.
					room.held += result.snapshot_json.length;
					absorbed = {
						person: result.person,
						results: refs(result.person, { snapshots_json: [result.snapshot_json] }),
					};
				}
			}

			// Move the source's distinct ids. Its own id already moved to the
			// target in mergeAway's write; the rest move from the source.
			const ids = away.source.distinct_ids;
			const bornHere = away.moved_home?.distinct_id;
			for (const [at, id] of ids.entries()) {
				if (id === bornHere && survivor === intoId) continue;
				// The merge is committed, so its moves spend what the invocation keeps,
				// down to its floor. Past that the rest stay on the person merged away,
				// each moved when it is next looked up, and said here.
				if (this.calls && this.calls.allowance.left <= CALLS_FLOOR) {
					const left = ids.slice(at).filter((rest) => rest !== bornHere || survivor !== intoId);
					console.warn("person merge: homes left on the person merged away", {
						project: projectId,
						source: sourceId,
						survivor,
						left: left.length,
					});
					break;
				}
				await this.repairHome(projectId, id, id === bornHere ? intoId : sourceId, survivor);
			}

			// The survivor may itself have merged away while the ids were moving:
			// follow it until it is live, moving them again each time.
			for (let hop = 0; ; hop++) {
				if (hop >= MAX_HOPS)
					throw new Error(`Merge chain from person ${survivor} is longer than ${MAX_HOPS}`);
				const read = await this.object(projectId, survivor).read();
				if (read.kind === "person") break;
				if (read.kind === "missing") throw new Error(`Merge target ${survivor} does not exist`);
				for (const id of ids) await this.repairHome(projectId, id, survivor, read.merged_into);
				survivor = read.merged_into;
			}
			if (absorbed.person.person_id !== survivor) {
				absorbed = {
					...absorbed,
					results: absorbed.results.map((r) => ({ ...r, person_id: survivor })),
				};
			}

			return { personId: survivor, applied: absorbed, addIds: [], attached: null, moved: ids };
		}

		// Every attempt met a changed world. PostHog drops the merge with a
		// warning and carries on with the event's own person; so does this.
		return { personId: null, applied: null, addIds: [], attached: null, moved: [] };
	}

	/** The person a distinct id belongs to, following merges. Null if none. Reads only, unless repairing. */
	private async find(projectId: string, distinctId: string, allow?: number): Promise<Found | null> {
		const homeId = await personIdFor(projectId, distinctId);
		const home = await this.object(projectId, homeId).lookup(distinctId, allow);
		if (home.kind === "none") return null;
		if (home.kind === "person")
			return { person: home.person, homeVersion: home.home_version, ...overOf(home) };

		let personId = home.person_id;
		for (let hop = 0; hop < MAX_HOPS; hop++) {
			const read = await this.object(projectId, personId).read(allow);
			if (read.kind === "person") {
				if (personId === home.person_id)
					return { person: read.person, homeVersion: home.home_version, ...overOf(read) };
				// The home pointed at a person merged away since: repair it.
				const moved = await this.repairHome(projectId, distinctId, home.person_id, personId);
				return {
					person: read.person,
					homeVersion: moved.changed ? moved.version : home.home_version,
					...overOf(read),
				};
			}
			if (read.kind === "missing") {
				throw new Error(
					`Distinct id ${distinctId} points at person ${personId}, which does not exist`,
				);
			}
			personId = read.merged_into;
		}
		throw new Error(`Merge chain from person ${home.person_id} is longer than ${MAX_HOPS}`);
	}

	/**
	 * Points a distinct id's home at `to`, if it is still at `from`. The object
	 * records the override itself, in the same write.
	 */
	private async repairHome(
		projectId: string,
		distinctId: string,
		from: string,
		to: string,
	): Promise<MoveResult> {
		const homeId = await personIdFor(projectId, distinctId);
		return this.object(projectId, homeId).move(distinctId, from, to);
	}

	/** Every object call is a billed Durable Object request, so every one is counted. */
	private object(projectId: string, personId: string): PersonObject {
		this.touches++;
		this.calls?.allowance.spend(1);
		return this.objects(projectId, personId);
	}
}

const overOf = (read: { over?: number }): { over?: number } =>
	read.over === undefined ? {} : { over: read.over };

/** How much a found person holds, read whole or not. */
const held = (found: Found): number => found.over ?? found.person.properties_json.length;

/**
 * The merge an event asks for, or null — including when PostHog would refuse
 * it before looking at any person: the same id twice, or an id that must never
 * merge. Neither marks the person identified.
 */
function mergeRequest(distinctId: string, step: PersonStep): MergeRequest | null {
	if (!step.merge) return null;
	const other = step.merge.other_distinct_id;
	if (other === distinctId) return null;
	if (isDistinctIdUnmergeable(distinctId) || isDistinctIdUnmergeable(other)) return null;
	return { other, allowIdentified: step.merge.kind === "merge_dangerously" };
}

/**
 * The cache's snapshots held to what an object answers (`SNAPSHOTS_MAX_CHARS`):
 * the different ones up to that many bytes between them, each counted as the
 * person's `bytes`; an event past it stamped with the person as stored, as
 * an object stamps it. A page's URL changes what its person shows and is
 * never written, so the cache answers a flood of one visitor's page views a
 * snapshot each: of a person holding all they may, half a megabyte each.
 */
function budgeted(
	snapshots: Properties[],
	stored: Properties,
	bytes: number | undefined,
): Properties[] {
	if (bytes === undefined) return snapshots;
	const most = Math.floor(SNAPSHOTS_MAX_CHARS / Math.max(1, bytes));
	const shown = new Set<Properties>();
	return snapshots.map((snapshot) => {
		if (snapshot === stored || shown.has(snapshot)) return snapshot;
		if (shown.size >= most) return stored;
		shown.add(snapshot);
		return snapshot;
	});
}

/** A person as stored, for the cache. */
function stored(person: PersonState): PersonRef {
	return {
		person_id: person.person_id,
		properties: kept(person),
		created_at: person.created_at,
		last_seen_at: person.last_seen_at,
	};
}

/** A person's properties as stored, read once however many events and caches hold them. */
const read = new WeakMap<PersonState, Properties>();

function kept(person: PersonState): Properties {
	let properties = read.get(person);
	if (!properties) {
		properties = parse(person.properties_json);
		read.set(person, properties);
	}
	return properties;
}

/**
 * Each event's person as it is stamped, from what an object answered
 * (`Snapshots`): events it answered one snapshot for share its one object,
 * read once, never a copy each, and those stamped with the person as stored
 * share theirs. An answer from before `snapshot_of` holds one an event.
 */
function refs(person: PersonState, answered: Snapshots): PersonRef[] {
	const shown = answered.snapshots_json.map((json) => parse(json));
	const places = answered.snapshot_of ?? shown.map((_, place) => place);
	return places.map((place) => ({
		person_id: person.person_id,
		properties: place < 0 ? kept(person) : (shown[place] ?? {}),
		created_at: person.created_at,
	}));
}

function parse(json: string): Properties {
	try {
		const value: unknown = JSON.parse(json);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Properties)
			: {};
	} catch {
		return {};
	}
}
