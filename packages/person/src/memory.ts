/**
 * The identity objects in memory, for Node: tests, the benchmark, the trace.
 *
 * The same `PersonRecord` a PersonDO runs, over maps instead of SQLite, so the
 * person layer behaves identically without a Workers runtime. Calls are made
 * asynchronous at the boundary, as RPC would make them, and each object's
 * outbox is delivered as soon as the call that filled it returns — what the
 * Durable Object's alarm does seconds later. So where a PersonDO sends a
 * person once for a burst of writes, this sends it after each.
 */

import type { PersonDistinctId, PersonOverride, PersonVersion, TallyState } from "@plovent/schema";
import {
	type Description,
	type Dropped,
	type HomeRow,
	PersonRecord,
	type PersonRow,
	type PersonStorage,
} from "./core.ts";
import type { PersonObject, PersonObjects } from "./layer.ts";

class MemoryPersonStorage implements PersonStorage {
	private home: HomeRow | null = null;
	private person: PersonRow | null = null;
	private readonly ids = new Set<string>();
	private readonly absorbed = new Set<string>();
	private readonly cohorts = new Set<number>();
	private readonly tallyStates = new Map<string, TallyState[]>();
	private outbox: PersonOverride[] = [];
	private delivered: number | null = null;
	private homeDeliveredVersion: number | null = null;

	readHome(): HomeRow | null {
		return this.home ? { ...this.home } : null;
	}
	writeHome(row: HomeRow): void {
		this.home = { ...row };
	}
	readPerson(): PersonRow | null {
		return this.person ? { ...this.person } : null;
	}
	writePerson(row: PersonRow): void {
		this.person = { ...row };
	}
	distinctIds(): string[] {
		return [...this.ids].sort();
	}
	addDistinctIds(ids: string[]): void {
		for (const id of ids) this.ids.add(id);
	}
	hasAbsorbed(sourcePersonId: string): boolean {
		return this.absorbed.has(sourcePersonId);
	}
	markAbsorbed(sourcePersonId: string): void {
		this.absorbed.add(sourcePersonId);
	}
	staticCohorts(): number[] {
		return [...this.cohorts].sort((a, b) => a - b);
	}
	joinCohorts(ids: number[]): void {
		for (const id of ids) this.cohorts.add(id);
	}
	leaveCohort(id: number): void {
		this.cohorts.delete(id);
	}
	tallies(): Record<string, TallyState[]> {
		return Object.fromEntries(
			[...this.tallyStates]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([k, v]) => [k, structuredClone(v)]),
		);
	}
	writeTally(key: string, states: TallyState[]): void {
		this.tallyStates.set(key, structuredClone(states));
	}
	addOverride(override: PersonOverride): void {
		this.outbox.push({ ...override });
	}
	pendingOverrides(limit: number): PersonOverride[] {
		return this.outbox.slice(0, limit).map((o) => ({ ...o }));
	}
	removeOverrides(overrides: PersonOverride[]): void {
		const key = (o: PersonOverride) => `${o.distinct_id}\u0000${o.version}\u0000${o.person_id}`;
		const gone = new Set(overrides.map(key));
		this.outbox = this.outbox.filter((o) => !gone.has(key(o)));
	}
	personDelivered(): number | null {
		return this.delivered;
	}
	markPersonDelivered(version: number): void {
		this.delivered = Math.max(this.delivered ?? -1, version);
	}
	homeDelivered(): number | null {
		return this.homeDeliveredVersion;
	}
	markHomeDelivered(version: number): void {
		this.homeDeliveredVersion = Math.max(this.homeDeliveredVersion ?? -1, version);
	}
}

export interface MemoryPersonObjectsOptions {
	/** Where delivered overrides go. Without it they stay in each object's outbox. */
	overrides?: (overrides: PersonOverride[]) => void;
	/** Where delivered person versions go. Without it each stays pending. */
	persons?: (persons: PersonVersion[]) => void;
	/** Where delivered homes go, for the `person_distinct_ids` table. Without it each stays pending. */
	distinctIds?: (rows: PersonDistinctId[]) => void;
	now?: () => number;
	/** Hears of each write or count dropped for size, as a PersonDO's ingestion warnings do. */
	dropped?: (dropped: Dropped) => void;
}

export class MemoryPersonObjects {
	private readonly records = new Map<string, PersonRecord>();
	private readonly overrides: ((overrides: PersonOverride[]) => void) | undefined;
	private readonly persons: ((persons: PersonVersion[]) => void) | undefined;
	private readonly distinctIds: ((rows: PersonDistinctId[]) => void) | undefined;
	private readonly now: (() => number) | undefined;
	private readonly dropped: ((dropped: Dropped) => void) | undefined;

	constructor(options: MemoryPersonObjectsOptions = {}) {
		this.overrides = options.overrides;
		this.persons = options.persons;
		this.distinctIds = options.distinctIds;
		this.now = options.now;
		this.dropped = options.dropped;
	}

	readonly get: PersonObjects = (_projectId, personId) => {
		const record = this.record(personId);
		const call =
			<A extends unknown[], R>(fn: (...args: A) => R) =>
			(...args: A): Promise<R> => {
				try {
					const result = fn.apply(record, args);
					this.flush(record);
					return Promise.resolve(result);
				} catch (error) {
					return Promise.reject(error);
				}
			};
		const object: PersonObject = {
			lookup: call(record.lookup),
			read: call(record.read),
			ensure: call(record.ensure),
			apply: call(record.apply),
			createForMerge: call(record.createForMerge),
			attach: call(record.attach),
			mergeAway: call(record.mergeAway),
			absorb: call(record.absorb),
			move: call(record.move),
		};
		return object;
	};

	/** Persons that exist and have not been merged away. */
	livePersons(): number {
		let count = 0;
		for (const record of this.records.values()) {
			const { person } = record.describe();
			if (person && !person.merged_into) count++;
		}
		return count;
	}

	describe(personId: string): Description {
		return this.record(personId).describe();
	}

	/** Forgets everything one object holds, as `PersonDO.erase` does: what it held. */
	erase(personId: string): Description {
		const held = this.record(personId).describe();
		this.records.delete(personId);
		return held;
	}

	/** A static cohort's membership, as `PersonDO.cohortMembership` changes it. */
	cohortMembership(personId: string, cohortId: number, member: boolean) {
		return this.record(personId).cohortMembership(cohortId, member);
	}

	/** Live tally counts, as `PersonDO.observeTallies` folds them. */
	observeTallies(personId: string, deltasJson: string) {
		return this.record(personId).observeTallies(deltasJson);
	}

	/** A tally's seed, as `PersonDO.seedTally` folds it. */
	seedTally(personId: string, key: string, since: number, countsJson: string, person: string) {
		return this.record(personId).seedTally(key, since, countsJson, person);
	}

	private flush(record: PersonRecord): void {
		const overrides = this.overrides ? record.pendingOverrides(Number.MAX_SAFE_INTEGER) : [];
		if (this.overrides && overrides.length > 0) {
			this.overrides(overrides);
			record.delivered(overrides);
		}
		const person = this.persons ? record.pendingPerson() : null;
		if (this.persons && person) {
			this.persons([person]);
			record.personDelivered(person.version);
		}
		const home = this.distinctIds ? record.pendingHome() : null;
		if (this.distinctIds && home) {
			this.distinctIds([home]);
			record.homeDelivered(home.version);
		}
	}

	private record(personId: string): PersonRecord {
		let record = this.records.get(personId);
		if (!record) {
			record = new PersonRecord(personId, new MemoryPersonStorage(), this.now, this.dropped);
			this.records.set(personId, record);
		}
		return record;
	}
}
