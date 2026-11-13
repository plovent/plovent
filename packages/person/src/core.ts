/**
 * One identity cell's state and the operations on it, with no storage or
 * runtime attached. `PersonDO` runs it over a pool's Durable Object SQLite,
 * many cells to a pool (`cell.ts`); `MemoryPersonObjects` runs it over maps,
 * for Node. A cell was once an object of its own, which much here still
 * calls it.
 *
 * ## One cell per person id
 *
 * Every cell is named by a person id: UUIDv5 of `<project>:<distinct_id>`.
 * Cell `X` is where three things live, any of which may be absent:
 *
 *   - **home**: which person the distinct id whose derived id is `X` belongs
 *     to. `version` 0 when that person was born on it, higher once the id was
 *     attached to someone else or moved by a merge — exactly the mappings that
 *     need a `PersonOverride`.
 *   - **person**: the person born on that distinct id, if one was: its
 *     properties, `is_identified`, `created_at`, `last_seen_at`, and every
 *     distinct id that belongs to it. Once merged into another person it stays
 *     as a tombstone pointing at the survivor.
 *   - **outbox**: what the tables have not had yet. Overrides: every write
 *     that changes a home adds its override in the same write, so an override
 *     can be late but never lost. And the person's latest version, for the
 *     `persons` table: not a copy per write but the version last delivered,
 *     so whatever the person is now is pending until it is sent — a person
 *     written ten times before delivery sends one row. The home's latest
 *     version goes the same way, to the `person_distinct_ids` table. The
 *     Durable Object delivers them from an alarm.
 *
 * So a visitor seen only under one id costs one cell, and resolving them is
 * one touch. A person with several ids keeps its state in one place — the
 * cell of the id it was born on — and every id's home points there.
 *
 * ## Every method is synchronous
 *
 * On a Durable Object, a method with no `await` runs start to finish with no
 * other call interleaved, its pool's other cells' included. Each read-then-write below is therefore atomic,
 * which is what the merge protocol in `layer.ts` relies on. Arguments and
 * results that carry properties do so as JSON strings, because Workers RPC
 * cannot type `Record<string, unknown>`.
 *
 * The semantics are PostHog's (MIT, (c) PostHog Inc.); `layer.ts` says where
 * each comes from.
 */

import {
	applyPersonSteps,
	initialProperties,
	latest,
	mergeProperties,
	PERSON_PROPERTIES_MAX_BYTES,
	propertiesBytes,
	snapshot,
} from "@plovent/ingest";
import {
	foldLive,
	foldSeed,
	type IngestionWarningType,
	joinTallies,
	PERSON_PROPERTIES_TOO_LARGE,
	PERSON_TALLY_TOO_LARGE,
	type PersonDistinctId,
	type PersonOverride,
	type PersonStep,
	type PersonVersion,
	type Properties,
	personKeyFor,
	rowBytes,
	SQL_LIMITS,
	startOfHour,
	storedJson,
	type TallyCounts,
	type TallyState,
	utf8Bytes,
	tidyTallies,
} from "@plovent/schema";

export interface HomeRow {
	project_id: string;
	distinct_id: string;
	person_id: string;
	version: number;
}

export interface PersonRow {
	project_id: string;
	properties_json: string;
	is_identified: boolean;
	created_at: number;
	/** The hour of the latest event that moved it, epoch ms. */
	last_seen_at: number | null;
	version: number;
	/** Set once this person has been merged into another. */
	merged_into: string | null;
}

/**
 * Where an object keeps its state. Implementations must be synchronous, and
 * must not create anything on a read: looking up a visitor who has no person
 * should leave no trace.
 */
export interface PersonStorage {
	readHome(): HomeRow | null;
	writeHome(row: HomeRow): void;
	readPerson(): PersonRow | null;
	writePerson(row: PersonRow): void;
	distinctIds(): string[];
	addDistinctIds(ids: string[]): void;
	hasAbsorbed(sourcePersonId: string): boolean;
	markAbsorbed(sourcePersonId: string): void;
	addOverride(override: PersonOverride): void;
	/** Oldest first. */
	pendingOverrides(limit: number): PersonOverride[];
	removeOverrides(overrides: PersonOverride[]): void;
	/** The static cohorts the person born here was added to, by id. */
	staticCohorts(): number[];
	joinCohorts(ids: number[]): void;
	leaveCohort(id: number): void;
	/**
	 * The tallies of the person's events, by key, each its incarnations
	 * newest first (`@plovent/flags`' `behaviour.ts`).
	 */
	tallies(): Record<string, TallyState[]>;
	writeTally(key: string, states: TallyState[]): void;
	/** The highest person version the `persons` table has had, or null. */
	personDelivered(): number | null;
	/** Never lowers it: a slow delivery must not undo a later one. */
	markPersonDelivered(version: number): void;
	/** The highest home version the `person_distinct_ids` table has had, or null. */
	homeDelivered(): number | null;
	/** Never lowers it, as with the person's. */
	markHomeDelivered(version: number): void;
}

export interface PersonState {
	person_id: string;
	/** As stored. An event's snapshot can differ; see `snapshots_json`. */
	properties_json: string;
	is_identified: boolean;
	created_at: number;
	last_seen_at: number | null;
	version: number;
}

/** A person being merged away, as its survivor needs it. */
export interface SourcePerson extends PersonState {
	distinct_ids: string[];
	/** Absent from a merge begun before static cohorts were kept here. */
	static_cohorts?: number[];
	/** Absent from a merge begun before tallies were kept here. */
	tallies?: Record<string, TallyState[]>;
}

/** Live counts for one of the person's tallies, from a batch of their events. */
export interface TallyDeltaInput {
	key: string;
	since: number;
	counts: TallyCounts;
}

/**
 * A caller with room for only so much of a person says how much (`allow`, the
 * length of their JSON: the person as stored, and each different snapshot a
 * call answers). A read of a person past it answers them without their
 * properties (`{}`), and how long those are (`over`). A write that would
 * answer more writes nothing and answers `OverResult`: what it would have
 * answered, for the caller to ask again with room for it, or leave it for
 * later. So what an isolate holds of persons is what it asked for, where a
 * hundred calls at once each answered half a megabyte or more.
 */
export interface OverResult {
	kind: "over";
	chars: number;
}

export type LookupResult =
	| { kind: "none" }
	| { kind: "person"; person: PersonState; home_version: number; over?: number }
	| { kind: "elsewhere"; person_id: string; home_version: number };

export type ReadResult =
	| { kind: "person"; person: PersonState; over?: number }
	| { kind: "merged"; merged_into: string }
	| { kind: "missing" };

/**
 * What each of a call's events is stamped with. Asked whole, one JSON an
 * event (`snapshots_json`), as a caller from before `snapshot_of` reads them.
 * Asked `compact`, each different one once, and which is each event's
 * (`snapshot_of`, by its place in `snapshots_json`; under 0, the person as
 * the call left them, `person.properties_json`, which is sent anyway): so a
 * hundred events of a person none of them changed answer their properties
 * once, where they answered them a hundred times, past what one answer may
 * hold (Workers RPC's 32 MiB) long before a person held all they may.
 */
export interface Snapshots {
	snapshots_json: string[];
	snapshot_of?: number[];
}

export type ApplyResult =
	| ({ kind: "person"; person: PersonState } & Snapshots)
	| { kind: "merged"; merged_into: string }
	| { kind: "missing" }
	| OverResult;

export type EnsureResult =
	| ({ kind: "person"; person: PersonState; created: boolean } & Snapshots)
	| { kind: "elsewhere"; person_id: string }
	| OverResult;

export type AbsorbResult =
	| { kind: "person"; person: PersonState; snapshot_json: string }
	| { kind: "merged"; merged_into: string }
	| { kind: "missing" };

export type CreateResult =
	| { kind: "created"; person: PersonState; snapshot_json: string }
	| { kind: "exists" };

export type AttachResult = { attached: true; version: number } | { attached: false };

export type MergeAwayResult =
	| {
			kind: "merged";
			source: SourcePerson;
			/** This object's own distinct id, moved in the same write. */
			moved_home: { distinct_id: string; version: number } | null;
	  }
	| { kind: "refused" }
	| { kind: "already"; merged_into: string }
	| { kind: "missing" };

export interface MoveResult {
	changed: boolean;
	version: number;
}

export type CohortResult =
	| { kind: "person"; static_cohorts: number[] }
	| { kind: "merged"; merged_into: string }
	| { kind: "missing" };

/** A tally folded in, or where the person went, or that there is nobody. */
export type TallyResult =
	| { kind: "person" }
	| { kind: "merged"; merged_into: string }
	| { kind: "missing" };

export interface Description {
	home: HomeRow | null;
	person:
		| (PersonRow & {
				distinct_ids: string[];
				static_cohorts: number[];
				tallies: Record<string, TallyState[]>;
		  })
		| null;
	pending_overrides: PersonOverride[];
	pending_person: PersonVersion | null;
	pending_home: PersonDistinctId | null;
}

/**
 * A write dropped for size, as an object says it: the ingestion warning's
 * type, the person's project, and PostHog's fields for it — `personId`,
 * `distinctId` where the call names one, `teamId` and `message` — or, for a
 * tally, its `key` in place of the distinct id.
 */
export interface Dropped {
	type: IngestionWarningType;
	project: string;
	fields: Record<string, unknown>;
}

export class PersonRecord {
	/** This object's name: the id of the person born here, if any is. */
	private readonly id: string;
	private readonly store: PersonStorage;
	private readonly now: () => number;
	private readonly dropped: ((dropped: Dropped) => void) | undefined;

	// Plain fields, not parameter properties: Node's type stripping, which runs
	// this file for the benchmark and the trace, cannot handle those.
	/** `dropped` hears of each write or count dropped for size, as it is dropped. */
	constructor(
		id: string,
		store: PersonStorage,
		now: () => number = () => Date.now(),
		dropped?: (dropped: Dropped) => void,
	) {
		this.id = id;
		this.store = store;
		this.now = now;
		this.dropped = dropped;
	}

	/** Which person a distinct id belongs to, if any. Called on its home object. Reads only. */
	lookup(distinctId: string, allow?: number): LookupResult {
		const home = this.home(distinctId);
		if (!home) return { kind: "none" };
		if (home.person_id !== this.id) {
			return { kind: "elsewhere", person_id: home.person_id, home_version: home.version };
		}
		const person = this.store.readPerson();
		if (!person)
			throw new Error(`PersonDO ${this.id}: home points at a person that was never created`);
		// A merge moves the home in the same write that tombstones the person, so
		// this cannot be seen; point at the survivor rather than trust that.
		if (person.merged_into) {
			return { kind: "elsewhere", person_id: person.merged_into, home_version: home.version };
		}
		return { kind: "person", ...within(this.state(person), allow), home_version: home.version };
	}

	/** The person born here. Reads only. */
	read(allow?: number): ReadResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		if (person.merged_into) return { kind: "merged", merged_into: person.merged_into };
		return { kind: "person", ...within(this.state(person), allow) };
	}

	/**
	 * A distinct id's events, on its home object: creates the person on first
	 * sight, applies the events' property writes if the person lives here, and
	 * otherwise says where it lives.
	 */
	ensure(
		projectId: string,
		distinctId: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact = false,
		allow?: number,
	): EnsureResult {
		const steps = JSON.parse(stepsJson) as PersonStep[];
		const home = this.home(distinctId);

		if (!home) {
			const [first, ...rest] = steps;
			if (!first) throw new Error("ensure needs at least one step");
			// PostHog's createPerson: properties from the creating event, created at
			// that event's time, and last seen in that hour whether or not the
			// project records last-seen after that. A new person is always written.
			// One whose first event's properties are past what a person holds is
			// made without them: the event's own write refused, as any is.
			const initial = born(initialProperties(first.ops));
			const applied = applyPersonSteps(
				rest.map((step) => step.ops),
				initial.properties,
				startOfHour(first.timestamp),
				initial.bytes,
			);
			const made: PersonRow = {
				project_id: projectId,
				properties_json: storedJson(applied.properties),
				is_identified: markIdentified,
				created_at: first.timestamp,
				last_seen_at: applied.last_seen_at,
				version: 0,
				merged_into: null,
			};
			const snapshots = [firstSnapshot(initial.properties, first.ops), ...applied.snapshots];
			const answered = snapshotsOf(snapshots, applied.properties, made.properties_json, compact);
			// More than the caller has room for: no one is made.
			const over = overOf(made.properties_json, answered, allow);
			if (over) return over;
			if (initial.refused || applied.refused > 0) this.droppedProperties(projectId, distinctId);
			this.store.writePerson(made);
			this.store.writeHome({
				project_id: projectId,
				distinct_id: distinctId,
				person_id: this.id,
				version: 0,
			});
			this.store.addDistinctIds([distinctId, ...(JSON.parse(addIdsJson) as string[])]);
			return { kind: "person", person: this.state(made), ...answered, created: true };
		}

		if (home.person_id !== this.id) return { kind: "elsewhere", person_id: home.person_id };
		const person = this.store.readPerson();
		if (!person)
			throw new Error(`PersonDO ${this.id}: home points at a person that was never created`);
		if (person.merged_into) return { kind: "elsewhere", person_id: person.merged_into };
		const applied = this.applyHere(
			person,
			steps,
			markIdentified,
			addIdsJson,
			distinctId,
			compact,
			allow,
		);
		return applied.kind === "over" ? applied : { ...applied, created: false };
	}

	/** Events' property writes, on the person born here. */
	apply(
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact = false,
		allow?: number,
	): ApplyResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		if (person.merged_into) return { kind: "merged", merged_into: person.merged_into };
		return this.applyHere(
			person,
			JSON.parse(stepsJson) as PersonStep[],
			markIdentified,
			addIdsJson,
			undefined,
			compact,
			allow,
		);
	}

	/**
	 * The merge when neither distinct id has a person yet: PostHog creates one,
	 * born on the target so its id needs no override, already identified, and
	 * with both ids. The other id's home is attached separately.
	 */
	createForMerge(
		projectId: string,
		targetDistinctId: string,
		otherDistinctId: string,
		stepJson: string,
	): CreateResult {
		if (this.home(targetDistinctId)) return { kind: "exists" };
		const step = JSON.parse(stepJson) as PersonStep;
		const { properties, refused } = born(initialProperties(step.ops));
		const made: PersonRow = {
			project_id: projectId,
			properties_json: storedJson(properties),
			is_identified: true,
			created_at: step.timestamp,
			last_seen_at: startOfHour(step.timestamp),
			version: 0,
			merged_into: null,
		};
		if (refused) this.droppedProperties(projectId, targetDistinctId);
		this.store.writePerson(made);
		this.store.writeHome({
			project_id: projectId,
			distinct_id: targetDistinctId,
			person_id: this.id,
			version: 0,
		});
		this.store.addDistinctIds([targetDistinctId, otherDistinctId]);
		return {
			kind: "created",
			person: this.state(made),
			snapshot_json: JSON.stringify(firstSnapshot(properties, step.ops)),
		};
	}

	/**
	 * Give a distinct id with no person to an existing one. Refuses if the id
	 * got a person in the meantime; the caller then merges instead.
	 */
	attach(projectId: string, distinctId: string, personId: string): AttachResult {
		if (this.home(distinctId)) return { attached: false };
		const home: HomeRow = {
			project_id: projectId,
			distinct_id: distinctId,
			person_id: personId,
			version: 1,
		};
		this.store.writeHome(home);
		this.recordOverride(home);
		return { attached: true, version: 1 };
	}

	/**
	 * The source side of a merge, and its commit point: once this has run, the
	 * person born here belongs to the target, and nothing can merge it anywhere
	 * else. Refused if it is identified, unless the event was
	 * `$merge_dangerously` — PostHog's one rule that keeps two real users who
	 * shared a browser from being fused.
	 */
	mergeAway(targetPersonId: string, allowIdentified: boolean): MergeAwayResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		if (person.merged_into) return { kind: "already", merged_into: person.merged_into };
		if (person.is_identified && !allowIdentified) return { kind: "refused" };

		this.store.writePerson({ ...person, merged_into: targetPersonId });
		let movedHome: { distinct_id: string; version: number } | null = null;
		const home = this.store.readHome();
		if (home && home.person_id === this.id) {
			const moved: HomeRow = { ...home, person_id: targetPersonId, version: home.version + 1 };
			this.store.writeHome(moved);
			this.recordOverride(moved);
			movedHome = { distinct_id: home.distinct_id, version: moved.version };
		}
		return {
			kind: "merged",
			source: {
				...this.state(person),
				distinct_ids: this.store.distinctIds(),
				static_cohorts: this.store.staticCohorts(),
				tallies: this.store.tallies(),
			},
			moved_home: movedHome,
		};
	}

	/**
	 * The target side of a merge, with the merging event's own writes. PostHog's
	 * mergePeople: the target's properties win conflicts, then the event's
	 * `$set` and friends apply, the older `created_at` is kept, the version
	 * passes both, and the result is identified — one write. `last_seen_at` is
	 * the later of the two, then the event's, as PostHog's merge fold documents
	 * it (`FoldPersonDocumentResponse`). Idempotent per source, so a retried
	 * merge cannot apply the source twice.
	 */
	absorb(sourceJson: string, stepJson: string): AbsorbResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		if (person.merged_into) return { kind: "merged", merged_into: person.merged_into };
		const source = JSON.parse(sourceJson) as SourcePerson;
		const step = JSON.parse(stepJson) as PersonStep;
		if (this.store.hasAbsorbed(source.person_id)) {
			const applied = this.applyHere(person, [step], true, "[]");
			if (applied.kind === "over") throw new Error("unreachable: asked with room for any");
			return {
				kind: "person",
				person: applied.person,
				snapshot_json: applied.snapshots_json[0] ?? "{}",
			};
		}

		// The two as one where that is no more than a person holds, or than this
		// one held: else the survivor's properties stay as they were, as PostHog's
		// person store leaves a write that fails its size check
		// (`PersonPropertiesSizeViolationError`, never retried). The event's own
		// write is then judged as any is, and the rest of the merge goes on.
		const kept = parse(person.properties_json);
		const keptBytes = utf8Bytes(person.properties_json);
		const merged = mergeProperties(parse(source.properties_json), kept);
		const mergedBytes = propertiesBytes(merged);
		const joined = mergedBytes <= Math.max(PERSON_PROPERTIES_MAX_BYTES, keptBytes);
		const applied = applyPersonSteps(
			[step.ops],
			joined ? merged : kept,
			null,
			joined ? mergedBytes : keptBytes,
		);
		const merging: PersonRow = {
			...person,
			properties_json: storedJson(applied.properties),
			is_identified: true,
			created_at: Math.min(person.created_at, source.created_at),
			last_seen_at: latest(latest(person.last_seen_at, source.last_seen_at), step.ops.last_seen_at),
			// Past both, so a later split can re-create either person at a version
			// that wins over anything already written for it.
			version: Math.max(person.version, source.version) + 1,
			merged_into: null,
		};
		if (!joined || applied.refused > 0) this.droppedProperties(person.project_id);
		this.store.writePerson(merging);
		const row = merging;
		this.store.addDistinctIds(source.distinct_ids);
		// PostHog moves the source's `cohortpeople` rows to the target on merge.
		this.store.joinCohorts(source.static_cohorts ?? []);
		// And its realtime cohorts' state: the same user's events, counted once each.
		const tallies = this.store.tallies();
		for (const [key, states] of Object.entries(source.tallies ?? {})) {
			const joined = joinTallies(tallies[key] ?? [], states);
			if (tallyFits(key, joined)) this.store.writeTally(key, joined);
			else this.droppedTally(person.project_id, key);
		}
		this.store.markAbsorbed(source.person_id);
		return {
			kind: "person",
			person: this.state(row),
			snapshot_json: JSON.stringify(applied.snapshots[0] ?? applied.properties),
		};
	}

	/**
	 * Move a distinct id to the survivor of a merge — but only if it still
	 * belongs to the person that was merged away. A person's list of ids can
	 * name one that has since moved on, and this is what keeps that harmless.
	 */
	move(distinctId: string, fromPersonId: string, toPersonId: string): MoveResult {
		const home = this.home(distinctId);
		if (!home) return { changed: false, version: 0 };
		if (home.person_id !== fromPersonId || fromPersonId === toPersonId) {
			return { changed: false, version: home.version };
		}
		const moved: HomeRow = { ...home, person_id: toPersonId, version: home.version + 1 };
		this.store.writeHome(moved);
		this.recordOverride(moved);
		return { changed: true, version: moved.version };
	}

	/** Overrides waiting to be delivered, oldest first. */
	pendingOverrides(limit: number): PersonOverride[] {
		return this.store.pendingOverrides(limit);
	}

	/** Called once overrides are durably delivered. */
	delivered(overrides: PersonOverride[]): void {
		this.store.removeOverrides(overrides);
	}

	/**
	 * The version of the person born here that the `persons` table has not had
	 * yet, if any: the person as it is now, or — once merged away — the version
	 * that retires its id.
	 */
	pendingPerson(): PersonVersion | null {
		const person = this.store.readPerson();
		if (!person) return null;
		const version = this.version(person);
		const delivered = this.store.personDelivered();
		return delivered !== null && delivered >= version.version ? null : version;
	}

	/** Called once a person version is durably delivered. */
	personDelivered(version: number): void {
		this.store.markPersonDelivered(version);
	}

	/**
	 * The version of this object's home the `person_distinct_ids` table has
	 * not had yet, if any: whose the distinct id is now. Only the latest is
	 * sent, as with the person.
	 */
	pendingHome(): PersonDistinctId | null {
		const home = this.store.readHome();
		if (!home) return null;
		const delivered = this.store.homeDelivered();
		if (delivered !== null && delivered >= home.version) return null;
		return {
			project_id: home.project_id,
			distinct_id: home.distinct_id,
			person_id: home.person_id,
			// Derived, as the override's keys are.
			person_key: personKeyFor(home.person_id),
			version: home.version,
		};
	}

	/** Called once a home version is durably delivered. */
	homeDelivered(version: number): void {
		this.store.markHomeDelivered(version);
	}

	/** Everything this object holds, for tests and for looking at by hand. */
	/**
	 * Adds the person born here to a static cohort, or takes them out
	 * (FLAGS.md §5). A merged-away person says where they went, so the caller
	 * changes the survivor; the person's version does not move, since the
	 * `persons` table does not hold cohorts.
	 */
	cohortMembership(cohortId: number, member: boolean, projectId?: string): CohortResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		// Another project's person is no person of the asking project's (API.md §3.2).
		if (projectId !== undefined && person.project_id !== projectId) return { kind: "missing" };
		if (person.merged_into) return { kind: "merged", merged_into: person.merged_into };
		if (member) this.store.joinCohorts([cohortId]);
		else this.store.leaveCohort(cohortId);
		return { kind: "person", static_cohorts: this.store.staticCohorts() };
	}

	/**
	 * Live counts of the person's events, folded into their tallies. A
	 * merged-away person says where they went, so the caller folds them into
	 * the survivor; nobody is created for them.
	 */
	observeTallies(deltasJson: string): TallyResult {
		const person = this.store.readPerson();
		if (!person) return { kind: "missing" };
		if (person.merged_into) return { kind: "merged", merged_into: person.merged_into };
		const tallies = this.store.tallies();
		// A tally being made again has two incarnations counting at once, each its own delta.
		for (const delta of JSON.parse(deltasJson) as TallyDeltaInput[]) {
			const folded = foldLive(tallies[delta.key], delta.since, delta.counts);
			if (!folded) continue;
			const pruned = tidyTallies(folded, this.now());
			if (!tallyFits(delta.key, pruned)) {
				this.droppedTally(person.project_id, delta.key);
				continue;
			}
			tallies[delta.key] = pruned;
			this.store.writeTally(delta.key, pruned);
		}
		return { kind: "person" };
	}

	/**
	 * A tally's seed for the events the events table put on `person`, folded
	 * in once: `person` is this person, or one since merged into them.
	 */
	seedTally(key: string, since: number, countsJson: string, person: string): TallyResult {
		const row = this.store.readPerson();
		if (!row) return { kind: "missing" };
		if (row.merged_into) return { kind: "merged", merged_into: row.merged_into };
		const counts = JSON.parse(countsJson) as TallyCounts;
		const folded = foldSeed(this.store.tallies()[key], since, counts, person);
		const tidied = folded && tidyTallies(folded, this.now());
		if (tidied && tallyFits(key, tidied)) this.store.writeTally(key, tidied);
		else if (tidied) this.droppedTally(row.project_id, key);
		return { kind: "person" };
	}

	describe(): Description {
		const person = this.store.readPerson();
		return {
			home: this.store.readHome(),
			person: person
				? {
						...person,
						distinct_ids: this.store.distinctIds(),
						static_cohorts: this.store.staticCohorts(),
						tallies: this.store.tallies(),
					}
				: null,
			pending_overrides: this.store.pendingOverrides(1_000),
			pending_person: this.pendingPerson(),
			pending_home: this.pendingHome(),
		};
	}

	/**
	 * A person as the `persons` table holds it. A merged-away person's last
	 * version is PostHog's tombstone (`tombstonePersons` in
	 * postgres-person-repository.ts): one version on, deleted, properties
	 * emptied — the survivor holds them. Its properties stay here, though:
	 * they are what a merge that stopped short would need to finish.
	 */
	private version(row: PersonRow): PersonVersion {
		const deleted = row.merged_into !== null;
		return {
			project_id: row.project_id,
			id: this.id,
			// Derived, as the override's keys are: one function, one answer.
			key: personKeyFor(this.id),
			created_at: row.created_at,
			properties: deleted ? "{}" : row.properties_json,
			is_identified: row.is_identified,
			is_deleted: deleted,
			version: deleted ? row.version + 1 : row.version,
			last_seen_at: row.last_seen_at,
		};
	}

	private recordOverride(home: HomeRow): void {
		this.store.addOverride({
			project_id: home.project_id,
			distinct_id: home.distinct_id,
			// This object's name is the id derived from the home's distinct id.
			from_person_id: this.id,
			person_id: home.person_id,
			// Derived, never stored: a key that disagreed with its id would make
			// every pre-aggregated query resolve the override to the wrong person.
			from_person_key: personKeyFor(this.id),
			person_key: personKeyFor(home.person_id),
			version: home.version,
			created_at: this.now(),
		});
	}

	/** A person's write dropped for size, as PostHog's warning names it: the person, and who sent it. */
	private droppedProperties(project: string, distinctId?: string): void {
		this.dropped?.({
			type: "person_properties_size_violation",
			project,
			fields: {
				personId: this.id,
				...(distinctId === undefined ? {} : { distinctId }),
				teamId: project,
				message: PERSON_PROPERTIES_TOO_LARGE,
			},
		});
	}

	/** A count, seed or merge of one of the person's tallies, dropped for size. */
	private droppedTally(project: string, key: string): void {
		this.dropped?.({
			type: "person_tally_size_violation",
			project,
			fields: { personId: this.id, key, teamId: project, message: PERSON_TALLY_TOO_LARGE },
		});
	}

	private applyHere(
		person: PersonRow,
		steps: PersonStep[],
		markIdentified: boolean,
		addIdsJson: string,
		distinctId?: string,
		compact = false,
		allow?: number,
	): ({ kind: "person"; person: PersonState } & Snapshots) | OverResult {
		const stored = parse(person.properties_json);
		// Each event's write past what the person may hold is refused there, whole, and said
		// once: the person as the event before left them, and the event stamped with them so.
		const applied = applyPersonSteps(
			steps.map((step) => step.ops),
			stored,
			person.last_seen_at,
			utf8Bytes(person.properties_json),
		);
		// Identification only ever turns on, and a change of it is always written.
		const identified = person.is_identified || markIdentified;
		const changed = applied.write || identified !== person.is_identified;
		const row: PersonRow = changed
			? {
					...person,
					properties_json: storedJson(applied.properties),
					is_identified: identified,
					last_seen_at: applied.last_seen_at,
					version: person.version + 1,
				}
			: person;
		const kept = changed ? applied.properties : stored;
		const answered = snapshotsOf(applied.snapshots, kept, row.properties_json, compact);
		// More than the caller has room for: nothing is written, nor said dropped.
		const over = overOf(row.properties_json, answered, allow);
		if (over) return over;
		if (applied.refused > 0) this.droppedProperties(person.project_id, distinctId);
		if (changed) this.store.writePerson(row);
		const addIds = JSON.parse(addIdsJson) as string[];
		if (addIds.length > 0) this.store.addDistinctIds(addIds);
		return { kind: "person", person: this.state(row), ...answered };
	}

	/** The home row, checked to be the one for this distinct id. */
	private home(distinctId: string): HomeRow | null {
		const home = this.store.readHome();
		if (home && home.distinct_id !== distinctId) {
			// Two distinct ids hashing to one person id: a SHA-1 collision, or a
			// caller addressing the wrong object. Either way, writing would corrupt
			// someone else's identity.
			throw new Error(`PersonDO ${this.id} belongs to another distinct id`);
		}
		return home;
	}

	private state(row: PersonRow): PersonState {
		return {
			person_id: this.id,
			properties_json: row.properties_json,
			is_identified: row.is_identified,
			created_at: row.created_at,
			last_seen_at: row.last_seen_at,
			version: row.version,
		};
	}
}

/**
 * The most of a call's snapshots answered whole, as text, between those that
 * differ: 4 MB, eight of a person holding all they may, some 1,400 of one
 * holding 3 KB. An event past it is stamped with the person as the call left
 * them, which costs nothing more to answer. Each event of a page view changes
 * what its person shows (its URL, which is stamped and never written), so one
 * distinct id's flood, gathered into one call, would answer its person once
 * an event: more than the object, the answer or the Worker reading it holds.
 */
export const SNAPSHOTS_MAX_CHARS = 4_000_000;

/**
 * A call's snapshots as it answers them (`Snapshots`): each different one
 * as JSON once, up to `SNAPSHOTS_MAX_CHARS` between them; an event stamped
 * with the person as kept, `kept`, or past that budget, answered as
 * `keptJson`, the person's own, which the call answers anyway. Whole, an
 * entry an event, where the caller did not ask them `compact`.
 */
function snapshotsOf(
	snapshots: readonly Properties[],
	kept: Properties,
	keptJson: string,
	compact: boolean,
): Snapshots {
	const texts: string[] = [];
	const places = new Map<Properties, number>([[kept, -1]]);
	let held = 0;
	const of = snapshots.map((shown) => {
		let place = places.get(shown);
		if (place === undefined) {
			const text = JSON.stringify(shown);
			held += text.length;
			place = held > SNAPSHOTS_MAX_CHARS ? -1 : texts.push(text) - 1;
			places.set(shown, place);
		}
		return place;
	});
	return compact
		? { snapshots_json: texts, snapshot_of: of }
		: { snapshots_json: of.map((place) => (place < 0 ? keptJson : (texts[place] as string))) };
}

/** A person as a read answers them to a caller with room for `allow`: without their properties past it. */
function within(person: PersonState, allow?: number): { person: PersonState; over?: number } {
	const chars = person.properties_json.length;
	return allow === undefined || chars <= allow
		? { person }
		: { person: { ...person, properties_json: "{}" }, over: chars };
}

/** `OverResult` where a write's answer, the person as kept and its snapshots, is past `allow`. */
function overOf(keptJson: string, answered: Snapshots, allow?: number): OverResult | null {
	if (allow === undefined) return null;
	let chars = keptJson.length;
	for (const text of answered.snapshots_json) chars += text.length;
	return chars > allow ? { kind: "over", chars } : null;
}

/**
 * A new person's first properties as they can be kept: none of them, and
 * the write said refused, where they are past what a person holds
 * (`PERSON_PROPERTIES_MAX_BYTES`). Departure: PostHog's `PersonCreateService`
 * refuses to make that person at all.
 */
function born(properties: Properties): { properties: Properties; bytes: number; refused: boolean } {
	const bytes = propertiesBytes(properties);
	return bytes <= PERSON_PROPERTIES_MAX_BYTES
		? { properties, bytes, refused: false }
		: { properties: {}, bytes: 2, refused: true };
}

/**
 * What a new person's first event is stamped with: what it set laid over
 * them, as any event's is (`snapshot`), unless that is past what a person
 * holds, a write refused or denied: then the person as made.
 */
function firstSnapshot(properties: Properties, ops: PersonStep["ops"]): Properties {
	const shown = snapshot(properties, ops);
	return propertiesBytes(shown) <= PERSON_PROPERTIES_MAX_BYTES ? shown : properties;
}

/**
 * Whether a tally's row fits a Durable Object's 2 MB. Its states grow as
 * they are written: an event dated ahead waits in `ahead` until its time
 * comes, up to 23 hours, and each person a seed or a merge folds in is kept
 * in `seeded`. A count, seed or merge that would pass it is dropped, the
 * tally kept as it was, as a person's write past their row is.
 */
export function tallyFits(key: string, states: readonly TallyState[]): boolean {
	return rowBytes(key, JSON.stringify(states)) <= SQL_LIMITS.rowBytes;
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
