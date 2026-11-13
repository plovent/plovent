/**
 * PersonDO — a pool of identity cells, on Durable Object SQLite.
 *
 * A cell is what an object of its own once was: named by a person id, the
 * home of the distinct id that names it, the person born there, and their
 * outbox (`core.ts`). Each project's cells are spread over `POOL_SLOTS`
 * objects by the person id's leading bits, so a person costs about its rows
 * rather than a SQLite database of its own: ~1 KB where an object of its own
 * kept ~40.5 KB (`cell.ts`). How cells work together to merge persons is in
 * `layer.ts`, which reaches a cell through `personCell`. This file binds the
 * two to SQLite and to RPC, and delivers the pool's outbox: overrides to the
 * `person_overrides` stream, persons' latest versions to `persons`, and
 * homes' to `person_distinct_ids`.
 *
 * ## A fixed number of pools
 *
 * Objects cost nothing to exist, so there are always 1,024 a project, never
 * resharded: a project with few persons has small pools, and one with a
 * hundred million has pools of ~100 MB, a hundredth of an object's 10 GB.
 * Changing the number would move every cell, so it never changes.
 *
 * ## Every call is one cell's
 *
 * Each method takes the cell it is for and runs `PersonRecord` over it, with
 * no await before its SQL, so it is atomic as an object's call was. Cells
 * sharing a pool queue behind each other for the milliseconds a call takes;
 * none holds anything between calls, so none waits on another. A cell that
 * is not this pool's is refused: written here, it would never be found.
 *
 * ## Delivery
 *
 * A call that leaves something undelivered sets an alarm a minute out, unless
 * one is already set, and the alarm sends whatever any cell has pending then,
 * many cells to a send. So a burst of writes — an identify, its merge, the
 * properties that follow, other persons' — costs one alarm, and sends each
 * person once, as it ended up. Each alarm is a billed request, which is what
 * the minute is for; downstream it barely shows, because a sink only rolls a
 * file every five minutes.
 *
 * ## What it drops, it says
 *
 * A write or a count dropped for size (`core.ts`'s `Dropped`) is sent as
 * PostHog's ingestion warning to wherever a deployment keeps them
 * (`warnings`), once an hour a project and type from this isolate, and
 * never in the way of the call (API.md §4.7).
 *
 * ## A lookup leaves no trace
 *
 * PostHog looks up the person behind every personless event, so a pool is
 * asked about every anonymous visitor. Tables are therefore created on the
 * first write, not in the constructor: a pool only ever read keeps no
 * storage at all.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import {
	type IngestionWarning,
	IngestionWarningLimiter,
	ingestionWarning,
	objectSql,
	type PersonDistinctId,
	type PersonOverride,
	type PersonVersion,
} from "@plovent/schema";
import { CellStorage, PoolOutbox, PoolTables } from "./cell.ts";
import {
	type AbsorbResult,
	type ApplyResult,
	type AttachResult,
	type CohortResult,
	type CreateResult,
	type Description,
	type Dropped,
	type EnsureResult,
	type LookupResult,
	type MergeAwayResult,
	type MoveResult,
	PersonRecord,
	type ReadResult,
	type TallyResult,
} from "./core.ts";
import { type Pool, poolOf, slotOf } from "./pool.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What the `person_overrides` stream receives. Timestamps as RFC 3339. */
export interface OverrideRecord extends Record<string, unknown> {
	project_id: string;
	distinct_id: string;
	from_person_id: string;
	person_id: string;
	version: number;
	created_at: string;
}

export interface OverrideStream {
	send(records: OverrideRecord[]): Promise<void>;
}

/** What the `persons` stream receives. Timestamps as RFC 3339. */
export interface PersonVersionRecord extends Record<string, unknown> {
	project_id: string;
	id: string;
	created_at: string;
	properties: string;
	is_identified: boolean;
	is_deleted: boolean;
	version: number;
	last_seen_at: string | null;
}

export interface PersonStream {
	send(records: PersonVersionRecord[]): Promise<void>;
}

/** What the `person_distinct_ids` stream receives. */
export interface DistinctIdRecord extends PersonDistinctId, Record<string, unknown> {}

export interface DistinctIdStream {
	send(records: DistinctIdRecord[]): Promise<void>;
}

export interface PersonEnv {
	/**
	 * The `person_overrides` Pipelines stream. Without it, overrides wait in
	 * the outbox, where `describe()` shows them — which is how tests read them.
	 */
	OVERRIDES?: OverrideStream;
	/** The `persons` Pipelines stream. Without it, the latest version waits. */
	PERSONS?: PersonStream;
	/** The `person_distinct_ids` Pipelines stream. Without it, the home's latest version waits. */
	PERSON_DISTINCT_IDS?: DistinctIdStream;
}

/** Where `deliver` sends. Any may be absent, and then what it takes waits. */
export interface DeliveryStreams {
	overrides?: OverrideStream;
	persons?: PersonStream;
	distinctIds?: DistinctIdStream;
}

/** Rows per send to a stream, of overrides, persons or homes. */
const DELIVERY_BATCH = 500;

/**
 * Bytes per send, under Pipelines' 5 MB a request: a person's properties can
 * be most of a megabyte, so a full batch of large ones goes in several.
 */
const DELIVERY_BYTES = 4_000_000;

/** Sends per stream one alarm makes; past them, the next alarm goes on at once. */
const DELIVERY_SENDS = 20;

/** How long writes gather before they are delivered, together. */
const DELIVERY_DELAY_MS = 60_000;

/** How long to wait before trying a stream again after it refused. */
const RETRY_AFTER_MS = 60_000;

/**
 * Where a project's ingestion warnings are kept (API.md §4.7): a deployment's
 * own, given by overriding `PersonDO.warnings`.
 */
export interface IngestionWarningSink {
	record(project: string, warnings: IngestionWarning[]): Promise<void>;
}

/**
 * One for the isolate, as PostHog's limiter is one for the process: a
 * warning that keeps happening goes to its project once an hour from here.
 */
const LIMITER = new IngestionWarningLimiter();

export class PersonDO<Env extends PersonEnv = PersonEnv> extends DurableObject<Env> {
	private readonly pool: Pool | null;
	private readonly sql: SqlStorage;
	private readonly tables: PoolTables;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The name says whose pool this is and which: a pool reached any other
		// way would keep cells nothing else can find.
		this.pool = poolOf(ctx.id.name);
		this.sql = objectSql(ctx.storage.sql, env);
		this.tables = new PoolTables(this.sql);
	}

	/**
	 * Where this pool's ingestion warnings go: nowhere unless a deployment
	 * says. `apps/edge-self` sends them to the project's flags object.
	 */
	protected warnings(): IngestionWarningSink | null {
		return null;
	}

	/**
	 * A write or count dropped for size, sent as PostHog's ingestion warning,
	 * once an hour a project and type from this isolate, and never in the way
	 * of the call that dropped it.
	 */
	private warn(dropped: Dropped): void {
		const sink = this.warnings();
		const now = Date.now();
		if (!sink || !LIMITER.admit(`${dropped.project}:${dropped.type}`, now)) return;
		const warning = ingestionWarning(dropped.type, dropped.fields, "person", "person-store", now);
		this.ctx.waitUntil(
			sink.record(dropped.project, [warning]).catch((error: unknown) => {
				console.error(
					"ingestion warning not recorded",
					error instanceof Error ? error.name : error,
				);
			}),
		);
	}

	lookup(cell: string, distinctId: string, allow?: number): LookupResult {
		return this.cell(cell).lookup(distinctId, allow);
	}

	read(cell: string, allow?: number): ReadResult {
		return this.cell(cell).read(allow);
	}

	// Each writing method runs its core call first, with no await before it, so
	// the call is atomic; only then does it wait on scheduling the delivery.

	async ensure(
		cell: string,
		projectId: string,
		distinctId: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact?: boolean,
		allow?: number,
	): Promise<EnsureResult> {
		return this.deliverLater(
			this.cell(cell, projectId).ensure(
				projectId,
				distinctId,
				stepsJson,
				markIdentified,
				addIdsJson,
				compact,
				allow,
			),
		);
	}

	async apply(
		cell: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
		compact?: boolean,
		allow?: number,
	): Promise<ApplyResult> {
		return this.deliverLater(
			this.cell(cell).apply(stepsJson, markIdentified, addIdsJson, compact, allow),
		);
	}

	async createForMerge(
		cell: string,
		projectId: string,
		targetDistinctId: string,
		otherDistinctId: string,
		stepJson: string,
	): Promise<CreateResult> {
		return this.deliverLater(
			this.cell(cell, projectId).createForMerge(
				projectId,
				targetDistinctId,
				otherDistinctId,
				stepJson,
			),
		);
	}

	async attach(
		cell: string,
		projectId: string,
		distinctId: string,
		personId: string,
	): Promise<AttachResult> {
		return this.deliverLater(this.cell(cell, projectId).attach(projectId, distinctId, personId));
	}

	async mergeAway(
		cell: string,
		targetPersonId: string,
		allowIdentified: boolean,
	): Promise<MergeAwayResult> {
		return this.deliverLater(this.cell(cell).mergeAway(targetPersonId, allowIdentified));
	}

	async absorb(cell: string, sourceJson: string, stepJson: string): Promise<AbsorbResult> {
		return this.deliverLater(this.cell(cell).absorb(sourceJson, stepJson));
	}

	async move(
		cell: string,
		distinctId: string,
		fromPersonId: string,
		toPersonId: string,
	): Promise<MoveResult> {
		return this.deliverLater(this.cell(cell).move(distinctId, fromPersonId, toPersonId));
	}

	/** A pool is one project's, so another project's person is never found here (API.md §3.2). */
	cohortMembership(cell: string, cohortId: number, member: boolean): CohortResult {
		return this.cell(cell).cohortMembership(cohortId, member);
	}

	/** Live counts of the person's events, for their realtime cohorts. */
	observeTallies(cell: string, deltasJson: string): TallyResult {
		return this.cell(cell).observeTallies(deltasJson);
	}

	/** A tally's seed from the events table, for the events it put on `person`. */
	seedTally(
		cell: string,
		key: string,
		since: number,
		countsJson: string,
		person: string,
	): TallyResult {
		return this.cell(cell).seedTally(key, since, countsJson, person);
	}

	describe(cell: string): Description {
		return this.cell(cell).describe();
	}

	/**
	 * Forgets everything a cell holds, for erasure: its home, the person born
	 * there with every distinct id they had, and its outbox. Its neighbours,
	 * and the alarm that delivers theirs, are left as they were. Returns what
	 * it held, so the caller can find the other cells that point here —
	 * `erase.ts` walks them.
	 *
	 * The cell works as new afterwards. An event for one of the ids later is
	 * a new person, which is what PostHog does with a deleted person's ids too.
	 */
	erase(cell: string): Description {
		const held = this.cell(cell).describe();
		this.outbox().erase(cell);
		return held;
	}

	/**
	 * Delivers the pool's outbox, every cell's. Runs from `alarm()`; public so
	 * tests can hand it streams. What a stream refuses stays, and is tried
	 * again later — never given up on, as the alarm's own retries would after
	 * six. Whatever calls wrote while this was sending goes out on the next
	 * alarm.
	 */
	async deliver(streams: DeliveryStreams): Promise<void> {
		const outbox = this.outbox();
		let refused = false;
		let more = false;

		if (streams.overrides) {
			for (let send = 0; ; send++) {
				const pending = outbox.overrides(DELIVERY_BATCH);
				if (pending.length === 0) break;
				if (send === DELIVERY_SENDS) {
					more = true;
					break;
				}
				try {
					await streams.overrides.send(pending.map(({ override }) => toOverrideRecord(override)));
				} catch (error) {
					console.error("person overrides not delivered, retrying later", error);
					refused = true;
					break;
				}
				outbox.overridesDelivered((pending.at(-1) as { seq: number }).seq);
			}
		}

		if (streams.persons) {
			const sent = await this.sendEach(
				outbox.persons.bind(outbox),
				(record) => record.pendingPerson(),
				(rows) => (streams.persons as PersonStream).send(rows.map(toPersonVersionRecord)),
				(record, row) => record.personDelivered(row.version),
				"person versions",
			);
			refused ||= sent.refused;
			more ||= sent.more;
		}

		if (streams.distinctIds) {
			const sent = await this.sendEach(
				outbox.homes.bind(outbox),
				(record) => record.pendingHome(),
				(rows) => (streams.distinctIds as DistinctIdStream).send(rows.map((home) => ({ ...home }))),
				(record, row) => record.homeDelivered(row.version),
				"distinct ids",
			);
			refused ||= sent.refused;
			more ||= sent.more;
		}

		if (refused) await this.ctx.storage.setAlarm(Date.now() + RETRY_AFTER_MS);
		else if (more) await this.ctx.storage.setAlarm(Date.now());
		else if (this.pending(streams)) await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
	}

	override async alarm(): Promise<void> {
		await this.deliver(this.streams());
	}

	/**
	 * Sends the latest version of each pending cell's row, many cells to a
	 * send, bounded in rows and bytes, then marks each sent version
	 * delivered: a cell written while the send was out has a newer one, which
	 * stays pending.
	 */
	private async sendEach<Row extends { version: number }>(
		cells: (limit: number) => string[],
		pendingOf: (record: PersonRecord) => Row | null,
		send: (rows: Row[]) => Promise<void>,
		delivered: (record: PersonRecord, row: Row) => void,
		what: string,
	): Promise<{ refused: boolean; more: boolean }> {
		for (let sends = 0; ; sends++) {
			const batch: Array<{ cell: string; row: Row }> = [];
			let bytes = 0;
			for (const cell of cells(DELIVERY_BATCH)) {
				const row = pendingOf(this.cell(cell));
				if (!row) continue;
				const size = JSON.stringify(row).length;
				if (batch.length > 0 && bytes + size > DELIVERY_BYTES) break;
				batch.push({ cell, row });
				bytes += size;
			}
			if (batch.length === 0) return { refused: false, more: false };
			if (sends === DELIVERY_SENDS) return { refused: false, more: true };
			try {
				await send(batch.map(({ row }) => row));
			} catch (error) {
				console.error(`${what} not delivered, retrying later`, error);
				return { refused: true, more: false };
			}
			for (const { cell, row } of batch) delivered(this.cell(cell), row);
		}
	}

	private streams(): DeliveryStreams {
		return {
			overrides: this.env.OVERRIDES,
			persons: this.env.PERSONS,
			distinctIds: this.env.PERSON_DISTINCT_IDS,
		};
	}

	/**
	 * The call has committed what it changed to the outbox in the same write;
	 * have it delivered, together with anything else written before the alarm
	 * fires. Only where there is a stream to deliver to, so a pool with none
	 * never holds an alarm.
	 */
	private async deliverLater<T>(result: T): Promise<T> {
		const streams = this.streams();
		if (this.pending(streams) && (await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
		}
		return result;
	}

	/** Whether anything waits that one of these streams would take. */
	private pending(streams: DeliveryStreams): boolean {
		const outbox = this.outbox();
		return (
			(streams.overrides !== undefined && outbox.overrides(1).length > 0) ||
			(streams.persons !== undefined && outbox.persons(1).length > 0) ||
			(streams.distinctIds !== undefined && outbox.homes(1).length > 0)
		);
	}

	private outbox(): PoolOutbox {
		return new PoolOutbox(this.sql, this.home().project, this.tables);
	}

	/**
	 * A cell of this pool, checked to be one: a person id, in this pool's
	 * slot, and, where the call names a project, of this pool's project.
	 */
	private cell(cell: string, projectId?: string): PersonRecord {
		const pool = this.home();
		if (!UUID.test(cell) || slotOf(cell, pool.slots) !== pool.slot)
			throw new Error(`PersonDO ${pool.slot} of ${pool.slots} holds no cell ${cell}`);
		if (projectId !== undefined && projectId !== pool.project)
			throw new Error(`PersonDO is project ${pool.project}'s, not ${projectId}'s`);
		return new PersonRecord(
			cell,
			new CellStorage(this.sql, cell, pool.project, this.tables),
			undefined,
			(dropped) => this.warn(dropped),
		);
	}

	private home(): Pool {
		// Thrown per call rather than from the constructor, so that it reaches the
		// caller as an ordinary failed call instead of an uncaught exception.
		if (!this.pool) {
			throw new Error("PersonDO must be addressed as a pool (personCell(namespace, project, id))");
		}
		return this.pool;
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, a static cohort joined or left, a tally's seed (folded once a
	// person). Not the rest: run again, each answers otherwise (a create or attach finds its
	// own write, `mergeAway` says `already` so the merge never absorbs), re-applies steps,
	// counts twice, or sends.
	static {
		retryable(
			this.prototype.lookup,
			this.prototype.read,
			this.prototype.describe,
			this.prototype.cohortMembership,
			this.prototype.seedTally,
		);
	}
}

export function toOverrideRecord(override: PersonOverride): OverrideRecord {
	return { ...override, created_at: new Date(override.created_at).toISOString() };
}

export function toPersonVersionRecord(person: PersonVersion): PersonVersionRecord {
	return {
		...person,
		created_at: new Date(person.created_at).toISOString(),
		last_seen_at: person.last_seen_at === null ? null : new Date(person.last_seen_at).toISOString(),
	};
}
