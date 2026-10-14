/**
 * PersonDO — one identity object, on Durable Object SQLite.
 *
 * Named by a person id, never created with `newUniqueId()`. What it holds and
 * why is in `core.ts`; how objects work together to merge persons is in
 * `layer.ts`. This file binds the two to SQLite and to RPC, and delivers the
 * outbox: overrides to the `person_overrides` stream, the person's latest
 * version to the `persons` stream, and the home's to `person_distinct_ids`.
 *
 * ## Delivery
 *
 * A call that leaves something undelivered sets an alarm a minute out, unless
 * one is already set, and the alarm sends whatever is pending then. So a burst
 * of writes — an identify, its merge, the properties that follow — costs one
 * alarm and sends the person once, as it ended up. Each alarm is a billed
 * request, which is what the minute is for; downstream it barely shows,
 * because a sink only rolls a file every five minutes.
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
 * PostHog looks up the person behind every personless event, so an object is
 * asked about every anonymous visitor. Tables are therefore created on the
 * first write, not in the constructor: an object only ever read keeps no
 * storage at all.
 */

import { DurableObject } from "cloudflare:workers";
import {
	type IngestionWarning,
	IngestionWarningLimiter,
	ingestionWarning,
	objectSql,
	type PersonDistinctId,
	type PersonOverride,
	type PersonVersion,
	personKeyFor,
	type TallyState,
} from "@plovent/schema";
import {
	type AbsorbResult,
	type ApplyResult,
	type AttachResult,
	type CohortResult,
	type CreateResult,
	type Description,
	type Dropped,
	type EnsureResult,
	type HomeRow,
	type LookupResult,
	type MergeAwayResult,
	type MoveResult,
	PersonRecord,
	type PersonRow,
	type PersonStorage,
	type ReadResult,
	type TallyResult,
} from "./core.ts";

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

/** Overrides per delivery. A merge writes a handful; this is only a bound. */
const DELIVERY_BATCH = 500;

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
	private readonly record: PersonRecord | null;
	private readonly storage: SqlPersonStorage;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The name *is* the person id this object creates. An object reached any
		// other way would create persons under an id nothing else can derive,
		// splitting a visitor from their personless events.
		const name = ctx.id.name;
		this.storage = new SqlPersonStorage(objectSql(ctx.storage.sql, env));
		this.record =
			name && UUID.test(name)
				? new PersonRecord(name, this.storage, undefined, (dropped) => this.warn(dropped))
				: null;
	}

	/**
	 * Where this object's ingestion warnings go: nowhere unless a deployment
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

	lookup(distinctId: string): LookupResult {
		return this.core().lookup(distinctId);
	}

	read(): ReadResult {
		return this.core().read();
	}

	// Each writing method runs its core call first, with no await before it, so
	// the call is atomic; only then does it wait on scheduling the delivery.

	async ensure(
		projectId: string,
		distinctId: string,
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
	): Promise<EnsureResult> {
		return this.deliverLater(
			this.core().ensure(projectId, distinctId, stepsJson, markIdentified, addIdsJson),
		);
	}

	async apply(
		stepsJson: string,
		markIdentified: boolean,
		addIdsJson: string,
	): Promise<ApplyResult> {
		return this.deliverLater(this.core().apply(stepsJson, markIdentified, addIdsJson));
	}

	async createForMerge(
		projectId: string,
		targetDistinctId: string,
		otherDistinctId: string,
		stepJson: string,
	): Promise<CreateResult> {
		return this.deliverLater(
			this.core().createForMerge(projectId, targetDistinctId, otherDistinctId, stepJson),
		);
	}

	async attach(projectId: string, distinctId: string, personId: string): Promise<AttachResult> {
		return this.deliverLater(this.core().attach(projectId, distinctId, personId));
	}

	async mergeAway(targetPersonId: string, allowIdentified: boolean): Promise<MergeAwayResult> {
		return this.deliverLater(this.core().mergeAway(targetPersonId, allowIdentified));
	}

	async absorb(sourceJson: string, stepJson: string): Promise<AbsorbResult> {
		return this.deliverLater(this.core().absorb(sourceJson, stepJson));
	}

	async move(distinctId: string, fromPersonId: string, toPersonId: string): Promise<MoveResult> {
		return this.deliverLater(this.core().move(distinctId, fromPersonId, toPersonId));
	}

	cohortMembership(cohortId: number, member: boolean, projectId?: string): CohortResult {
		return this.core().cohortMembership(cohortId, member, projectId);
	}

	/** Live counts of the person's events, for their realtime cohorts. */
	observeTallies(deltasJson: string): TallyResult {
		return this.core().observeTallies(deltasJson);
	}

	/** A tally's seed from the events table, for the events it put on `person`. */
	seedTally(key: string, since: number, countsJson: string, person: string): TallyResult {
		return this.core().seedTally(key, since, countsJson, person);
	}

	describe(): Description {
		return this.core().describe();
	}

	/**
	 * Forgets everything this object holds, for erasure: its home, the person
	 * born here with every distinct id they had, and the outbox, alarm and all.
	 * Returns what it held, so the caller can find the other objects that point
	 * here — `erase.ts` walks them.
	 *
	 * The object works as new afterwards. An event for one of the ids later is
	 * a new person, which is what PostHog does with a deleted person's ids too.
	 */
	async erase(): Promise<Description> {
		const held = this.core().describe();
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		this.storage.forget();
		return held;
	}

	/**
	 * Delivers the outbox. Runs from `alarm()`; public so tests can hand it
	 * streams. What a stream refuses stays, and is tried again later — never
	 * given up on, as the alarm's own retries would after six. Whatever calls
	 * wrote while this was sending goes out on the next alarm.
	 */
	async deliver(streams: DeliveryStreams): Promise<void> {
		const record = this.core();
		let refused = false;

		if (streams.overrides) {
			for (;;) {
				const pending = record.pendingOverrides(DELIVERY_BATCH);
				if (pending.length === 0) break;
				try {
					await streams.overrides.send(pending.map(toOverrideRecord));
				} catch (error) {
					console.error("person overrides not delivered, retrying later", error);
					refused = true;
					break;
				}
				record.delivered(pending);
			}
		}

		const person = streams.persons ? record.pendingPerson() : null;
		if (streams.persons && person) {
			try {
				await streams.persons.send([toPersonVersionRecord(person)]);
				record.personDelivered(person.version);
			} catch (error) {
				console.error("person version not delivered, retrying later", error);
				refused = true;
			}
		}

		const home = streams.distinctIds ? record.pendingHome() : null;
		if (streams.distinctIds && home) {
			try {
				await streams.distinctIds.send([{ ...home }]);
				record.homeDelivered(home.version);
			} catch (error) {
				console.error("distinct id not delivered, retrying later", error);
				refused = true;
			}
		}

		if (refused) await this.ctx.storage.setAlarm(Date.now() + RETRY_AFTER_MS);
		else if (this.pending(streams)) await this.ctx.storage.setAlarm(Date.now() + DELIVERY_DELAY_MS);
	}

	override async alarm(): Promise<void> {
		await this.deliver(this.streams());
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
	 * fires. Only where there is a stream to deliver to, so an object with none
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
		const record = this.core();
		return (
			(streams.overrides !== undefined && record.pendingOverrides(1).length > 0) ||
			(streams.persons !== undefined && record.pendingPerson() !== null) ||
			(streams.distinctIds !== undefined && record.pendingHome() !== null)
		);
	}

	private core(): PersonRecord {
		// Thrown per call rather than from the constructor, so that it reaches the
		// caller as an ordinary failed call instead of an uncaught exception.
		if (!this.record) {
			throw new Error("PersonDO must be addressed by a person id (getByName(personIdFor(...)))");
		}
		return this.record;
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

interface HomeSqlRow extends Record<string, SqlStorageValue> {
	project_id: string;
	distinct_id: string;
	person_id: string;
	version: number;
}

interface PersonSqlRow extends Record<string, SqlStorageValue> {
	project_id: string;
	properties: string;
	is_identified: number;
	created_at: number;
	last_seen_at: number | null;
	version: number;
	merged_into: string | null;
}

interface OverrideSqlRow extends Record<string, SqlStorageValue> {
	project_id: string;
	distinct_id: string;
	from_person_id: string;
	person_id: string;
	version: number;
	created_at: number;
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS home (
		id          INTEGER PRIMARY KEY CHECK (id = 1),
		project_id  TEXT    NOT NULL,
		distinct_id TEXT    NOT NULL,
		person_id   TEXT    NOT NULL,
		version     INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS person (
		id                INTEGER PRIMARY KEY CHECK (id = 1),
		project_id        TEXT    NOT NULL,
		properties        TEXT    NOT NULL,
		is_identified     INTEGER NOT NULL,
		created_at        INTEGER NOT NULL,
		last_seen_at      INTEGER,
		version           INTEGER NOT NULL,
		merged_into       TEXT,
		-- The highest version the persons table has had. Not part of the row a
		-- write replaces: only delivery moves it.
		delivered_version INTEGER
	);
	CREATE TABLE IF NOT EXISTS person_distinct_id (distinct_id TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS absorbed (source_person_id TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS override_outbox (
		seq            INTEGER PRIMARY KEY AUTOINCREMENT,
		project_id     TEXT    NOT NULL,
		distinct_id    TEXT    NOT NULL,
		from_person_id TEXT    NOT NULL,
		person_id      TEXT    NOT NULL,
		version     INTEGER NOT NULL,
		created_at  INTEGER NOT NULL
	);
`;

/** The static cohorts a person was added to (FLAGS.md §5). */
const COHORT_SCHEMA = "CREATE TABLE IF NOT EXISTS static_cohort (cohort_id INTEGER PRIMARY KEY)";

/**
 * The tallies of a person's events, for their realtime cohorts (FLAGS.md §5):
 * by key, its incarnations as a JSON list, newest first.
 */
const TALLY_SCHEMA =
	"CREATE TABLE IF NOT EXISTS tallies (key TEXT PRIMARY KEY, states TEXT NOT NULL)";

/** The highest version of the home the `person_distinct_ids` table has had. */
const HOME_DELIVERED_SCHEMA =
	"CREATE TABLE IF NOT EXISTS home_delivered (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)";

/** Exported for tests, which seed persons directly as PostHog's do. */
export class SqlPersonStorage implements PersonStorage {
	private readonly sql: SqlStorage;
	private schema: boolean | null = null;
	private cohorts: boolean | null = null;
	private tallyTable: boolean | null = null;
	private homeDeliveredTable: boolean | null = null;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	readHome(): HomeRow | null {
		if (!this.hasSchema()) return null;
		const row = this.sql
			.exec<HomeSqlRow>("SELECT project_id, distinct_id, person_id, version FROM home WHERE id = 1")
			.toArray()[0];
		return row
			? {
					project_id: row.project_id,
					distinct_id: row.distinct_id,
					person_id: row.person_id,
					version: row.version,
				}
			: null;
	}

	writeHome(row: HomeRow): void {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO home (id, project_id, distinct_id, person_id, version) VALUES (1, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id,
			   distinct_id = excluded.distinct_id, person_id = excluded.person_id, version = excluded.version`,
			row.project_id,
			row.distinct_id,
			row.person_id,
			row.version,
		);
	}

	readPerson(): PersonRow | null {
		if (!this.hasSchema()) return null;
		const row = this.sql
			.exec<PersonSqlRow>(
				`SELECT project_id, properties, is_identified, created_at, last_seen_at, version, merged_into
				 FROM person WHERE id = 1`,
			)
			.toArray()[0];
		if (!row) return null;
		return {
			project_id: row.project_id,
			properties_json: row.properties,
			is_identified: row.is_identified === 1,
			created_at: row.created_at,
			last_seen_at: row.last_seen_at,
			version: row.version,
			merged_into: row.merged_into,
		};
	}

	writePerson(row: PersonRow): void {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO person
			   (id, project_id, properties, is_identified, created_at, last_seen_at, version, merged_into)
			 VALUES (1, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id,
			   properties = excluded.properties, is_identified = excluded.is_identified,
			   created_at = excluded.created_at, last_seen_at = excluded.last_seen_at,
			   version = excluded.version, merged_into = excluded.merged_into`,
			row.project_id,
			row.properties_json,
			row.is_identified ? 1 : 0,
			row.created_at,
			row.last_seen_at,
			row.version,
			row.merged_into,
		);
	}

	staticCohorts(): number[] {
		if (!this.hasCohorts()) return [];
		return this.sql
			.exec<{ cohort_id: number }>("SELECT cohort_id FROM static_cohort ORDER BY cohort_id")
			.toArray()
			.map((row) => row.cohort_id);
	}

	joinCohorts(ids: number[]): void {
		if (ids.length === 0) return;
		this.ensureSchema();
		if (!this.hasCohorts()) {
			this.sql.exec(COHORT_SCHEMA);
			this.cohorts = true;
		}
		for (const id of ids) {
			this.sql.exec("INSERT OR IGNORE INTO static_cohort (cohort_id) VALUES (?)", id);
		}
	}

	leaveCohort(id: number): void {
		if (!this.hasCohorts()) return;
		this.sql.exec("DELETE FROM static_cohort WHERE cohort_id = ?", id);
	}

	tallies(): Record<string, TallyState[]> {
		if (!this.hasTallies()) return {};
		const out: Record<string, TallyState[]> = {};
		for (const row of this.sql.exec<{ key: string; states: string }>(
			"SELECT key, states FROM tallies ORDER BY key",
		)) {
			out[row.key] = JSON.parse(row.states) as TallyState[];
		}
		return out;
	}

	writeTally(key: string, states: TallyState[]): void {
		this.ensureSchema();
		if (!this.hasTallies()) {
			this.sql.exec(TALLY_SCHEMA);
			this.tallyTable = true;
		}
		this.sql.exec(
			`INSERT INTO tallies (key, states) VALUES (?, ?)
			 ON CONFLICT (key) DO UPDATE SET states = excluded.states`,
			key,
			JSON.stringify(states),
		);
	}

	personDelivered(): number | null {
		if (!this.hasSchema()) return null;
		const row = this.sql
			.exec<{ delivered_version: number | null }>(
				"SELECT delivered_version FROM person WHERE id = 1",
			)
			.toArray()[0];
		return row?.delivered_version ?? null;
	}

	markPersonDelivered(version: number): void {
		if (!this.hasSchema()) return;
		this.sql.exec(
			"UPDATE person SET delivered_version = MAX(COALESCE(delivered_version, -1), ?) WHERE id = 1",
			version,
		);
	}

	homeDelivered(): number | null {
		if (!this.hasHomeDelivered()) return null;
		const row = this.sql
			.exec<{ version: number }>("SELECT version FROM home_delivered WHERE id = 1")
			.toArray()[0];
		return row?.version ?? null;
	}

	markHomeDelivered(version: number): void {
		if (!this.hasSchema()) return;
		if (!this.hasHomeDelivered()) {
			this.sql.exec(HOME_DELIVERED_SCHEMA);
			this.homeDeliveredTable = true;
		}
		this.sql.exec(
			`INSERT INTO home_delivered (id, version) VALUES (1, ?)
			 ON CONFLICT (id) DO UPDATE SET version = MAX(version, excluded.version)`,
			version,
		);
	}

	distinctIds(): string[] {
		if (!this.hasSchema()) return [];
		return this.sql
			.exec<{ distinct_id: string }>(
				"SELECT distinct_id FROM person_distinct_id ORDER BY distinct_id",
			)
			.toArray()
			.map((row) => row.distinct_id);
	}

	addDistinctIds(ids: string[]): void {
		this.ensureSchema();
		for (const id of ids) {
			this.sql.exec("INSERT OR IGNORE INTO person_distinct_id (distinct_id) VALUES (?)", id);
		}
	}

	hasAbsorbed(sourcePersonId: string): boolean {
		if (!this.hasSchema()) return false;
		return (
			this.sql.exec("SELECT 1 FROM absorbed WHERE source_person_id = ?", sourcePersonId).toArray()
				.length > 0
		);
	}

	markAbsorbed(sourcePersonId: string): void {
		this.ensureSchema();
		this.sql.exec("INSERT OR IGNORE INTO absorbed (source_person_id) VALUES (?)", sourcePersonId);
	}

	addOverride(override: PersonOverride): void {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO override_outbox (project_id, distinct_id, from_person_id, person_id, version, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			override.project_id,
			override.distinct_id,
			override.from_person_id,
			override.person_id,
			override.version,
			override.created_at,
		);
	}

	pendingOverrides(limit: number): PersonOverride[] {
		if (!this.hasSchema()) return [];
		return this.sql
			.exec<OverrideSqlRow>(
				`SELECT project_id, distinct_id, from_person_id, person_id, version, created_at
				 FROM override_outbox ORDER BY seq LIMIT ?`,
				limit,
			)
			.toArray()
			.map((row) => ({
				project_id: row.project_id,
				distinct_id: row.distinct_id,
				from_person_id: row.from_person_id,
				person_id: row.person_id,
				// Derived on the way out rather than stored in the outbox: the keys
				// are a pure function of the ids, and a stored copy is one more
				// thing that can disagree with them.
				from_person_key: personKeyFor(row.from_person_id),
				person_key: personKeyFor(row.person_id),
				version: row.version,
				created_at: row.created_at,
			}));
	}

	removeOverrides(overrides: PersonOverride[]): void {
		if (!this.hasSchema()) return;
		for (const o of overrides) {
			this.sql.exec(
				"DELETE FROM override_outbox WHERE distinct_id = ? AND version = ? AND person_id = ?",
				o.distinct_id,
				o.version,
				o.person_id,
			);
		}
	}

	/** After the storage was wiped: the tables are gone, so look again. */
	forget(): void {
		this.schema = null;
		this.cohorts = null;
		this.tallyTable = null;
		this.homeDeliveredTable = null;
	}

	/** Its own table, made on the first delivery: objects written before it existed have none. */
	private hasHomeDelivered(): boolean {
		this.homeDeliveredTable ??=
			this.sql
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_delivered'")
				.toArray().length > 0;
		return this.homeDeliveredTable;
	}

	/** Its own table, made on the first tally: objects written before it existed have none. */
	private hasTallies(): boolean {
		this.tallyTable ??=
			this.sql
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tallies'")
				.toArray().length > 0;
		return this.tallyTable;
	}

	/** Its own table, made on the first join: objects written before it existed have none. */
	private hasCohorts(): boolean {
		this.cohorts ??=
			this.sql
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'static_cohort'")
				.toArray().length > 0;
		return this.cohorts;
	}

	private hasSchema(): boolean {
		this.schema ??=
			this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home'").toArray()
				.length > 0;
		return this.schema;
	}

	private ensureSchema(): void {
		if (this.hasSchema()) return;
		this.sql.exec(SCHEMA);
		this.schema = true;
	}
}
