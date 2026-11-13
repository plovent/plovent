/**
 * ErasureDO — the erasures still owed to the tables.
 *
 * Erasing a person happens in two places. Their Durable Objects are wiped at
 * once, by the route (`erase.ts`). Their rows in the Iceberg tables need a JVM
 * and a rewrite of every file they sit in — measured, 27 events cost a 54.3 MB
 * rewrite — so they are erased in a batch: `scripts/erase.py --queue`, run once
 * a day wherever a JVM can run on a schedule, claims everything waiting here
 * whose in-flight events have landed, erases it in one pass, and reports back.
 *
 * ## What it keeps
 *
 * The person ids the tables know an erased person by, until the tables have
 * been erased too — and then not: a completed request keeps only when it was
 * asked for, when it was done, and how many rows went, which is what an
 * auditor needs and nothing that identifies anyone. A request's distinct ids
 * are kept as long, and forgotten with them: heatmaps' points hold no person
 * id, so the second hiding finds them by these (`hide.ts`). Past that they
 * are kept only as hashes, and only while a batch captured before the erasure
 * could still reach ingest (`erased`, below).
 *
 * ## Tombstones
 *
 * A restore brings back what an erasure took out: a table rolled back a
 * snapshot, or written back from the daily backup (docs/recovery.md), holds
 * the person's rows again, and a queue that had forgotten whom it erased
 * could not take them out a second time. So a request done leaves hashes,
 * and nothing else: of each person id it erased by, and of the two keys made
 * from one that a table keeps a person by instead (`tombstoneHashes`), each
 * SHA-256 over a salt this object made at random and keeps, so a hash means
 * nothing outside the deployment and none is an id. With them the time the
 * erasure reaches to (`arrivedBy`): what a restore can bring back arrived by
 * then, and a visitor who came back after is a new person, whose rows are
 * their own.
 * `scripts/erase.py --reapply` reads them a page at a time (`tombstones`),
 * with the salt, and deletes again every row whose own hash is one of them.
 *
 * They are kept as long as a restore could bring the rows back
 * (`tombstoneDays`): the week of the tables' snapshot history, and, where
 * the deployment keeps the daily backup, its copies' days and a day of R2's
 * lifecycle, with a day to spare; then the alarm deletes them. About 80
 * bytes a hash, three a person id: a person of three ids costs 0.7 KB, and
 * a purge of 5,000 such people 3.6 MB, for those days.
 *
 * A request's two lists — those person ids, the person's own and the one
 * each of their distinct ids would have had alone, and the hours their
 * events arrived in — are rows of their own (`erasure_ids`, `erasure_hours`),
 * keyed by the request, not columns of its row: a person can have any number
 * of either, where one row holds 2 MB (`SQL_LIMITS`). Each is written a part
 * at a time (`inParts`) and read a page at a time, so no statement binds more
 * than Cloudflare allows and no message grows with them; the batch takes them
 * in pages too (`batchIds`).
 *
 * One object for the deployment, so a claim is a single-threaded
 * read-modify-write: two batches running at once cannot both take a request.
 * Each request says whose project it is, so that a token's status and run
 * reach only its own projects' requests (API.md §7.5).
 *
 * It also says which erasures are due their second hiding (`hide.ts`): each
 * once, some minutes after it was asked for, unless a batch has it in hand —
 * a delete committed under a running batch can fail the batch's own commit.
 *
 * ## The wipes
 *
 * A request is recorded here before anything of the person is touched, and
 * then their objects are wiped: the route wipes the first of them, its
 * person's own first (`erase.ts`), and this object's alarm the rest, a page
 * (`WIPE_PAGE`) an invocation, well inside the subrequests each may make.
 * Each id is marked once its object is wiped, so a page done twice — an
 * alarm retried, the route and the alarm on the same ids — wipes nothing
 * new, and a page whose calls failed is tried again. A batch takes a
 * request only once every object is wiped, and `summary` says how far each
 * has got.
 *
 * ## What the ingest queue still holds
 *
 * A capture batch can wait in the ingest queue, its retries, its dead-letter
 * queue and the bucket's dead batches for weeks, and ingested after the
 * erasure it would make the person again. So an erasure that asks marks each
 * of the person's distinct ids erased (`markErased`), as a hash with its
 * project (`erasedKey`, `erased.ts`), until no batch from before could still
 * arrive; ingest drops an event captured before its id's erasure
 * (`ErasedGate`), and the alarm deletes each mark once it has lapsed. The
 * gate reads the marks at most `ERASED_FRESH_MS` old, so a batch ingested in
 * that while can miss one: the request's objects are wiped a second time
 * after `REWIPE_AFTER_MS`, and what it stored lands before the batch takes
 * the request, which waits for that wipe.
 *
 * ## The erasure epoch
 *
 * An answer a location keeps — a count, a list of people — would outlive the
 * person in it: its SQL is the same before and after they are hidden. So
 * each project has an epoch here, a number that only rises, in the key of
 * every answer kept (`epoch.ts`): it moves when an erasure is recorded, when
 * each hiding of it has been committed (`moveEpoch`, as the route and the
 * second hiding call it), and when the batch has taken it out of the files
 * (`complete`), and an answer kept under an epoch before is never read again.
 * Moved after a hiding, never only before: an answer computed while the
 * tables still showed the person is under the epoch from before the move.
 *
 * ## Its schema
 *
 * Kept as migrations, in order (`MIGRATIONS`), each applied once, in one
 * transaction, and recorded in `migrations`. The first is the queue as it was
 * before it counted them, its lists JSON in the request's row; the second
 * moves them into their own tables.
 */

import { createHash } from "node:crypto";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { inParts, objectSql, personKeyFor } from "@plovent/schema";
import type { PersonDO } from "./do.ts";
import { personCell } from "./pool.ts";

/** A distinct id marked erased: by hash with its project, when, and until when (`markErased`). */
export interface ErasedMark {
	seq: number;
	key: string;
	erased_at: number;
	until: number;
}

/** Marks past a sequence number: a full page says more may follow. */
export interface ErasedPage {
	marks: ErasedMark[];
	/** Where the page ended, to ask past; null where nothing follows. */
	next: number | null;
}

/** How long a claimed request waits for its batch before another may take it. */
const LEASE_MS = 6 * 60 * 60_000;

/**
 * How long after an erasure the person's events can still be arriving: those
 * in Pipelines when it ran land within a roll interval — five minutes, as
 * provisioned — and a little more for the commit. A batch takes a request
 * only after this, so what was in flight is in the files it rewrites: taken
 * sooner, the request would be done before they landed, and nothing would
 * hide or erase them.
 */
export const IN_FLIGHT_MS = 10 * 60_000;

/**
 * What an erasure reaches: whatever of the person arrived by this, the
 * moment it was asked for and the in-flight window after it. A person id is
 * made from a distinct id, so the same visitor back after an erasure is a
 * new person under the same id (API.md §7.4): what arrives later is theirs,
 * and nothing erases it, hides it, or holds the request waiting for it. The
 * one definition: the second hiding and the last look for recordings skip
 * what is newer, the batch deletes only what arrived by it
 * (`scripts/erase.py`), and a tombstone keeps it for `--reapply`.
 */
export const arrivedBy = (requestedAt: number): number => requestedAt + IN_FLIGHT_MS;

/** The one object. */
export const ERASURE_QUEUE_NAME = "queue";

/**
 * The most of a request's list in one message, either way: a page of person
 * ids is about 390 KB of JSON, where Workers RPC takes 32 MiB.
 */
export const ERASURE_PAGE = 10_000;

/**
 * Objects one alarm wipes: a call each, a tenth of the `SUBREQUESTS` the
 * alarm may make, and seconds of its 15 minutes at `WIPE_CONCURRENCY`:
 * measured on plovent-test, 39 to 51 s a page of 1,000 (`scripts/measure-wipes.ts`).
 */
export const WIPE_PAGE = 1_000;

/**
 * Wipes in flight at once: as many as ingest reads people with, measured
 * there to turn minutes into seconds (`packages/ingest/src/pipeline.ts`).
 */
export const WIPE_CONCURRENCY = 32;

/** How long after a request is recorded its alarm starts: the route wipes the first itself. */
export const WIPE_GRACE_MS = 60_000;

/** How long an alarm whose page wiped nothing waits before it tries again. */
const WIPE_RETRY_MS = 60_000;

/** Requests one hourly pass hides again; the rest wait for the next. */
export const REHIDES_PER_TICK = 25;

/**
 * Requests one batch takes, the oldest: the rest wait for the next run. A
 * batch reports each of its requests done, and looks once more for their
 * recordings as it does, so one of any size could not end inside the daily
 * job's half hour; of a purge of many thousands, each night's run completes
 * these, and the queue drains over the nights after.
 */
export const CLAIM_REQUESTS = 5_000;

const DAY_MS = 86_400_000;

/** Days the tables keep their snapshots, and so the files from before an erasure's rewrite: as provisioned. */
const SNAPSHOT_DAYS = 7;

/**
 * How many days a done erasure's tombstones are kept: as long as a restore
 * could bring its rows back. The tables' week of snapshots; where the
 * deployment keeps the daily backup, `backupDays` its copies last
 * (`BACKUP_RETENTION_DAYS`) and a day of R2's lifecycle after; and a day to
 * spare. 8 without a backup, 30 with one kept its 21.
 */
export function tombstoneDays(backupDays: number | null): number {
	return SNAPSHOT_DAYS + (backupDays === null ? 0 : backupDays + 1) + 1;
}

/**
 * A person id's 30 hex digits that are its hash's: without the version
 * digit and the variant's, which UUIDv5 sets over the SHA-1 it is made from.
 * What a heatmap's point, which holds no person id, is matched by: the same
 * digits of the same SHA-1, of its project and distinct id (`visitor_key`
 * and `HEATMAP_KEY` in scripts/erase.py).
 */
export function visitorKeyFor(personId: string): string {
	const digits = personId.replaceAll("-", "").toLowerCase();
	return digits.slice(0, 12) + digits.slice(13, 16) + digits.slice(17);
}

/**
 * A person id's tombstones: SHA-256, as hex, of the salt and then each of
 * what a table keeps the person by: the id, its rollup key and its
 * heatmaps' key. `scripts/erase.py --reapply` makes the same of a row.
 */
export function tombstoneHashes(salt: string, personId: string): string[] {
	const id = personId.toLowerCase();
	return [id, personKeyFor(id), visitorKeyFor(id)].map((value) =>
		createHash("sha256")
			.update(salt + value)
			.digest("hex"),
	);
}

/** Where a page of tombstones ended: the last one handed over. */
export interface TombstoneCursor {
	until: number;
	hash: string;
}

/** A page of tombstones: each hash with what its erasure reached (`arrivedBy`), and the salt they were made with. */
export interface TombstonePage {
	/** Null where none was ever made. */
	salt: string | null;
	tombstones: Array<{ hash: string; at: number }>;
	next: TombstoneCursor | null;
}

/** What the queue's own work reaches: the person cells it wipes. */
export interface ErasureQueueEnv {
	PERSON?: DurableObjectNamespace<PersonDO>;
	/** Whose a request recorded before requests said is: the deployment's own project. */
	PROJECT_ID?: string;
}

/** What wiping a person's cell takes: a call that forgets all it holds (`PersonDO.erase`). */
export interface Wipeable {
	erase(): Promise<unknown>;
}

/** A request whose objects are still being wiped, and how far it has got. */
export interface Wiping {
	id: string;
	requested_at: number;
	objects: number;
	wiped: number;
}

/**
 * Each of `items` through `run`, at most `limit` at once; whether each
 * finished, in their order.
 */
export async function inPool<T>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<unknown>,
): Promise<boolean[]> {
	const done = Array.from({ length: items.length }, () => false);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const at = next++;
			try {
				await run(items[at] as T);
				done[at] = true;
			} catch {
				// Left undone, for the next try.
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return done;
}

/** A request a batch has claimed. */
export interface ClaimedErasure {
	id: string;
	requested_at: number;
	/** What it reaches: the batch deletes only what arrived by this (`arrivedBy`). */
	arrived_by: number;
	/** How many person ids it holds, which the batch's pages hand over (`batchIds`). */
	person_ids: number;
}

/** What a batch claims: the requests, and the name its pages of their person ids go by. */
export interface ErasureClaim {
	batch: string;
	requests: ClaimedErasure[];
}

/** Where a page of a list ended: its request, and the last value handed over. */
export interface ErasureCursor {
	request: string;
	value: string | number;
}

/** A page of a list: its values, and where the next begins; null where the list has ended. */
export interface ErasurePage<T extends string | number> {
	values: T[];
	next: ErasureCursor | null;
}

export interface ErasureSummary {
	/** Waiting for a batch, or claimed by one that has not reported yet. */
	pending: number;
	claimed: number;
	/** When the oldest outstanding request was made: GDPR allows a month. */
	oldest_pending_at: number | null;
	/** The most recent completions, without anything that identifies anyone. */
	recent: Array<{ id: string; requested_at: number; completed_at: number; report: unknown }>;
	/** The oldest requests whose objects are still being wiped, and how far each has got. */
	wiping: Wiping[];
}

interface WipingRow extends Record<string, SqlStorageValue> {
	id: string;
	requested_at: number;
	objects: number;
	wiped: number;
}

/** Requests `summary` lists as still being wiped. */
const WIPING_LISTED = 10;

/** Of a request's objects, whether any is still to be wiped: `r` the request. */
const UNWIPED = "EXISTS (SELECT 1 FROM erasure_ids AS u WHERE u.request = r.id AND u.wiped = 0)";

interface RecentRow extends Record<string, SqlStorageValue> {
	id: string;
	requested_at: number;
	completed_at: number;
	report: string | null;
}

interface ClaimedRow extends Record<string, SqlStorageValue> {
	id: string;
	requested_at: number;
	person_ids: number;
}

/** A request's list, in a table of its own: one row a value. */
interface List {
	table: "erasure_ids" | "erasure_hours" | "erasure_distinct_ids";
	column: "person_id" | "hour" | "distinct_id";
}

const IDS: List = { table: "erasure_ids", column: "person_id" };
const HOURS: List = { table: "erasure_hours", column: "hour" };
const DISTINCT_IDS: List = { table: "erasure_distinct_ids", column: "distinct_id" };

/** A step of the schema: applied once, in one transaction with its record. */
export interface QueueMigration {
	/** One more than the one before it, from 1. */
	version: number;
	name: string;
	apply(sql: SqlStorage): void;
}

export const MIGRATIONS: readonly QueueMigration[] = [
	{
		version: 1,
		name: "requests",
		// What every object kept before the schema was counted: a row a request,
		// its lists JSON in it. Objects made before the second hiding or the
		// hours lack their columns, which `CREATE TABLE IF NOT EXISTS` would not
		// add: each is added where it is missing.
		apply(sql) {
			sql.exec(`
				CREATE TABLE IF NOT EXISTS requests (
					id           TEXT PRIMARY KEY,
					requested_at INTEGER NOT NULL,
					person_ids   TEXT,
					claimed_at   INTEGER,
					completed_at INTEGER,
					report       TEXT
				)`);
			const columns = new Set(
				sql
					.exec<{ name: string }>("PRAGMA table_info(requests)")
					.toArray()
					.map((column) => column.name),
			);
			if (!columns.has("rehidden_at"))
				sql.exec("ALTER TABLE requests ADD COLUMN rehidden_at INTEGER");
			if (!columns.has("hours")) sql.exec("ALTER TABLE requests ADD COLUMN hours TEXT");
		},
	},
	{
		version: 2,
		name: "lists",
		// Each list into rows of its own, an outstanding request's whole and a
		// completed one's not at all — its hours were counted again when it was
		// done — and then out of the request's row. `json_each` reads them where
		// they are, binding nothing. An id is marked once its object is wiped,
		// which the route did for every request queued before this. And the
		// batch a claim names, for its pages.
		apply(sql) {
			sql.exec(`
				CREATE TABLE IF NOT EXISTS erasure_ids (
					request   TEXT    NOT NULL,
					person_id TEXT    NOT NULL,
					wiped     INTEGER NOT NULL DEFAULT 0,
					PRIMARY KEY (request, person_id)
				) WITHOUT ROWID`);
			sql.exec(
				"CREATE INDEX IF NOT EXISTS erasure_ids_unwiped ON erasure_ids (request, person_id) WHERE wiped = 0",
			);
			sql.exec(`
				CREATE TABLE IF NOT EXISTS erasure_hours (
					request TEXT    NOT NULL,
					hour    INTEGER NOT NULL,
					PRIMARY KEY (request, hour)
				) WITHOUT ROWID`);
			sql.exec(`
				INSERT OR IGNORE INTO erasure_ids (request, person_id, wiped)
				SELECT r.id, j.value, 1 FROM requests AS r, json_each(r.person_ids) AS j
				WHERE r.completed_at IS NULL`);
			sql.exec(`
				INSERT OR IGNORE INTO erasure_hours (request, hour)
				SELECT r.id, j.value FROM requests AS r, json_each(r.hours) AS j
				WHERE r.completed_at IS NULL`);
			sql.exec("ALTER TABLE requests DROP COLUMN person_ids");
			sql.exec("ALTER TABLE requests DROP COLUMN hours");
			sql.exec("ALTER TABLE requests ADD COLUMN batch TEXT");
			sql.exec("CREATE INDEX IF NOT EXISTS requests_batch ON requests (batch, id)");
		},
	},
	{
		version: 3,
		name: "projects",
		// Whose each request is, so that a token sees and runs only its own
		// projects' erasures (API.md §7.5). One made before has none: only a
		// caller that reaches every project sees it, and only a batch for every
		// project takes it.
		apply(sql) {
			sql.exec("ALTER TABLE requests ADD COLUMN project TEXT");
		},
	},
	{
		version: 4,
		name: "erased",
		// The distinct ids erased lately, as hashes, until a batch captured
		// before could no longer arrive, for ingest to drop it; and when a
		// request's objects are to be wiped again.
		apply(sql) {
			sql.exec(`
				CREATE TABLE IF NOT EXISTS erased (
					seq       INTEGER PRIMARY KEY AUTOINCREMENT,
					key       TEXT    NOT NULL,
					erased_at INTEGER NOT NULL,
					until     INTEGER NOT NULL
				)`);
			sql.exec("CREATE INDEX IF NOT EXISTS erased_until ON erased (until)");
			sql.exec("ALTER TABLE requests ADD COLUMN rewipe_at INTEGER");
		},
	},
	{
		version: 5,
		name: "distinct ids",
		// An outstanding request's distinct ids, for the second hiding of what
		// is kept by them alone: heatmaps' points. Forgotten when it is done.
		apply(sql) {
			sql.exec(`
				CREATE TABLE IF NOT EXISTS erasure_distinct_ids (
					request     TEXT NOT NULL,
					distinct_id TEXT NOT NULL,
					PRIMARY KEY (request, distinct_id)
				) WITHOUT ROWID`);
		},
	},
	{
		version: 6,
		name: "tombstones",
		// What a done erasure leaves, for a restore that brings its rows back:
		// hashes, each with when it lapses and what its erasure reached, in the
		// order they lapse, so the alarm deletes from the front; and the salt
		// they are made with, one for the object.
		apply(sql) {
			sql.exec(`
				CREATE TABLE IF NOT EXISTS tombstones (
					until INTEGER NOT NULL,
					hash  TEXT    NOT NULL,
					at    INTEGER NOT NULL,
					PRIMARY KEY (until, hash)
				) WITHOUT ROWID`);
			sql.exec(
				"CREATE TABLE IF NOT EXISTS tombstone_salt (one INTEGER PRIMARY KEY CHECK (one = 1), salt TEXT NOT NULL)",
			);
		},
	},
	{
		version: 7,
		name: "epochs",
		// Each project's erasure epoch, which the answers a location keeps are
		// keyed by (`epoch.ts`): one row a project, and one under
		// `EVERY_PROJECT` for the requests made before they said whose they
		// were, which move every project's.
		apply(sql) {
			sql.exec(
				"CREATE TABLE IF NOT EXISTS epochs (project TEXT PRIMARY KEY, epoch INTEGER NOT NULL) WITHOUT ROWID",
			);
		},
	},
];

/** The row of `epochs` that is every project's: a request that names none moves it. No project's id is empty. */
const EVERY_PROJECT = "";

/**
 * Of requests `r`, those of these projects, as a condition and what it
 * binds: every one where null. The list goes as one JSON value, however
 * long, so it never passes what a statement binds.
 */
function ofProjects(projects: readonly string[] | null): { where: string; binds: string[] } {
	if (projects === null) return { where: "", binds: [] };
	return {
		where: " AND r.project IN (SELECT value FROM json_each(?))",
		binds: [JSON.stringify(projects)],
	};
}

/**
 * Applies the migrations an object has not, in order, each in one
 * transaction: the version it is at after. A list out of order, or with a
 * gap, is a fault, refused before anything is applied.
 */
export function migrate(
	sql: SqlStorage,
	transact: (apply: () => void) => void,
	now: number,
	migrations: readonly QueueMigration[] = MIGRATIONS,
): number {
	for (const [index, migration] of migrations.entries()) {
		if (migration.version !== index + 1)
			throw new Error(
				`migration ${migration.name} is version ${migration.version}, not ${index + 1}`,
			);
	}
	sql.exec(
		"CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
	);
	const at =
		sql
			.exec<{ version: number | null }>("SELECT max(version) AS version FROM migrations")
			.toArray()[0]?.version ?? 0;
	for (const migration of migrations.slice(at)) {
		transact(() => {
			migration.apply(sql);
			sql.exec(
				"INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, ?)",
				migration.version,
				migration.name,
				now,
			);
		});
	}
	return Math.max(at, migrations.length);
}

export class ErasureDO extends DurableObject<ErasureQueueEnv> {
	private schema = false;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	/**
	 * A person to erase, owed to the tables, recorded before anything of
	 * theirs is touched, with the first of its lists: the rest follow by
	 * `addPersonIds` and `addHours`, a page at a time. Their objects are all
	 * still to wipe, and the alarm wipes whatever the route leaves. No batch
	 * takes it, nor hides it again, for minutes yet. Kept as its project's,
	 * which is whose status shows it and whose run takes it. With `rewipeAt`,
	 * every object is wiped again then, and no batch takes it before. Its
	 * project's erasure epoch moves with it: from here on, no answer a
	 * location kept before is read (`moveEpoch`).
	 */
	async enqueue(
		personIds: string[],
		now: number,
		hours: number[] = [],
		project: string | null = null,
		rewipeAt: number | null = null,
	): Promise<string> {
		this.ensureSchema();
		const id = crypto.randomUUID();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			sql.exec(
				"INSERT INTO requests (id, requested_at, project, rewipe_at) VALUES (?, ?, ?, ?)",
				id,
				now,
				project,
				rewipeAt,
			);
			this.write(IDS, id, personIds);
			this.write(HOURS, id, hours);
			this.moved(project, now);
		});
		await this.wake(Date.now() + WIPE_GRACE_MS);
		return id;
	}

	/** More of a request's person ids, while it is outstanding: their objects to wipe too. */
	async addPersonIds(id: string, personIds: string[]): Promise<void> {
		this.ensureSchema();
		this.add(IDS, id, personIds);
		await this.wake(Date.now() + WIPE_GRACE_MS);
	}

	/**
	 * Distinct ids erased at `erasedAt`, by `erasedKey`, kept until `until`:
	 * ingest drops their events captured before (`ErasedGate`). The alarm
	 * deletes each once it has lapsed.
	 */
	async markErased(keys: string[], erasedAt: number, until: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const part of inParts(keys, 2)) {
				sql.exec(
					`INSERT INTO erased (key, erased_at, until)
					 SELECT column1, ?, ? FROM (VALUES ${part.map(() => "(?)").join(", ")})`,
					erasedAt,
					until,
					...part,
				);
			}
		});
		await this.wake(until);
	}

	/** Up to `limit` marks past `seq` not lapsed by `now`, oldest first: what `ErasedGate` reads. */
	async erasedAfter(seq: number, now: number, limit = ERASURE_PAGE): Promise<ErasedPage> {
		this.ensureSchema();
		const size = Math.min(ERASURE_PAGE, Math.max(1, Math.floor(limit)));
		const marks = this.sql
			.exec<{ seq: number; key: string; erased_at: number; until: number }>(
				"SELECT seq, key, erased_at, until FROM erased WHERE seq > ? AND until > ? ORDER BY seq LIMIT ?",
				seq,
				now,
				size,
			)
			.toArray()
			.map((row) => ({ ...row }));
		return { marks, next: marks.length === size ? (marks.at(-1)?.seq ?? null) : null };
	}

	/**
	 * These of a request's objects are wiped, by the route: the alarm passes
	 * over them. Returns how many of its objects are still to wipe.
	 */
	async wiped(id: string, personIds: string[]): Promise<number> {
		this.ensureSchema();
		this.markWiped(id, personIds);
		return this.unwiped(id);
	}

	/**
	 * A page of wipes: the oldest request's next `WIPE_PAGE` objects still
	 * to wipe, `WIPE_CONCURRENCY` at a time, each marked once it is done.
	 * Again at once while there are more and this page did something; a
	 * minute on where it did nothing, every call failing.
	 */
	override async alarm(): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		const now = Date.now();
		this.rewipeDue(now);
		sql.exec("DELETE FROM erased WHERE until <= ?", now);
		// Tombstones past the days a restore could bring their rows back.
		sql.exec("DELETE FROM tombstones WHERE until <= ?", now);
		const oldest = sql
			.exec<{ id: string; project: string | null }>(
				`SELECT r.id, r.project FROM requests AS r WHERE r.completed_at IS NULL AND ${UNWIPED}
				 ORDER BY r.requested_at, r.id LIMIT 1`,
			)
			.toArray()[0];
		if (oldest === undefined) return this.wakeForLater();
		const request = oldest.id;
		const project = oldest.project ?? this.env.PROJECT_ID;
		if (project === undefined)
			throw new Error(
				"a request that says no project is the deployment's: PROJECT_ID, not set here",
			);
		const ids = sql
			.exec<{ person_id: string }>(
				"SELECT person_id FROM erasure_ids WHERE request = ? AND wiped = 0 ORDER BY person_id LIMIT ?",
				request,
				WIPE_PAGE,
			)
			.toArray()
			.map((row) => row.person_id);
		const done = await inPool(ids, WIPE_CONCURRENCY, (id) => this.objectOf(project, id).erase());
		const wiped = ids.filter((_, at) => done[at]);
		this.markWiped(request, wiped);
		const more =
			sql
				.exec(
					`SELECT 1 AS one FROM requests AS r WHERE r.completed_at IS NULL AND ${UNWIPED} LIMIT 1`,
				)
				.toArray().length > 0;
		if (more) await this.ctx.storage.setAlarm(Date.now() + (wiped.length > 0 ? 0 : WIPE_RETRY_MS));
		else await this.wakeForLater();
	}

	/** Requests due their second wipe: every object of theirs to wipe again. */
	private rewipeDue(now: number): void {
		const sql = this.sql;
		const due =
			"SELECT id FROM requests WHERE completed_at IS NULL AND rewipe_at IS NOT NULL AND rewipe_at <= ?";
		this.ctx.storage.transactionSync(() => {
			sql.exec(`UPDATE erasure_ids SET wiped = 0 WHERE request IN (${due})`, now);
			sql.exec(`UPDATE requests SET rewipe_at = NULL WHERE id IN (${due})`, now);
		});
	}

	/** With nothing to wipe now, the alarm again at the next second wipe or lapsed mark. */
	private async wakeForLater(): Promise<void> {
		const next = this.sql
			.exec<{ at: number | null }>(
				`SELECT min(at) AS at FROM (
					SELECT min(rewipe_at) AS at FROM requests WHERE completed_at IS NULL
					UNION ALL SELECT min(until) FROM erased
					UNION ALL SELECT min(until) FROM tombstones
				)`,
			)
			.one().at;
		if (next !== null) await this.ctx.storage.setAlarm(next);
	}

	/** The cell a project's person id names, wiped by a call to it. */
	protected objectOf(projectId: string, personId: string): Wipeable {
		const { PERSON } = this.env;
		if (!PERSON) throw new Error("the queue wipes people's cells through PERSON, not bound here");
		return personCell(PERSON, projectId, personId);
	}

	/**
	 * More hours for a request, while it is outstanding: events of the
	 * person's that landed after it was made. Every one is kept.
	 */
	async addHours(id: string, hours: number[]): Promise<void> {
		this.ensureSchema();
		this.add(HOURS, id, hours);
	}

	/**
	 * More of a request's distinct ids, while it is outstanding: what the
	 * second hiding finds heatmaps' points by. Every one is kept.
	 */
	async addDistinctIds(id: string, distinctIds: string[]): Promise<void> {
		this.ensureSchema();
		this.add(DISTINCT_IDS, id, distinctIds);
	}

	/** A page of these requests' distinct ids, while they are outstanding, as `idsOf` pages ids. */
	async distinctIdsOf(
		requests: string[],
		after: ErasureCursor | null = null,
		limit = ERASURE_PAGE,
	): Promise<ErasurePage<string>> {
		this.ensureSchema();
		return this.page<string>(DISTINCT_IDS, requests, after, limit);
	}

	/** Whose a request is: its project, or null for one made before requests said, or gone. */
	async projectOf(id: string): Promise<string | null> {
		this.ensureSchema();
		return (
			this.sql
				.exec<{ project: string | null }>("SELECT project FROM requests WHERE id = ?", id)
				.toArray()[0]?.project ?? null
		);
	}

	/**
	 * A page of these requests' person ids, while they are outstanding, from
	 * `after` on: each request's in order, the requests in id order.
	 */
	async idsOf(
		requests: string[],
		after: ErasureCursor | null = null,
		limit = ERASURE_PAGE,
	): Promise<ErasurePage<string>> {
		this.ensureSchema();
		return this.page<string>(IDS, requests, after, limit);
	}

	/** A page of the hours these requests' persons' events arrived in, as `idsOf` pages ids. */
	async hoursOf(
		requests: string[],
		after: ErasureCursor | null = null,
		limit = ERASURE_PAGE,
	): Promise<ErasurePage<number>> {
		this.ensureSchema();
		return this.page<number>(HOURS, requests, after, limit);
	}

	/** A page of the person ids of the requests a claim named `batch` took, as `idsOf` pages them. */
	async batchIds(
		batch: string,
		after: ErasureCursor | null = null,
		limit = ERASURE_PAGE,
	): Promise<ErasurePage<string> & { requests: string[] }> {
		this.ensureSchema();
		const requests = this.sql
			.exec<{ id: string }>("SELECT id FROM requests WHERE batch = ? ORDER BY id", batch)
			.toArray()
			.map((row) => row.id);
		// Whose each id is: the batch erases each request's by what that request reaches.
		const whose: string[] = [];
		return { ...this.page<string>(IDS, requests, after, limit, whose), requests: whose };
	}

	/** What each of these requests reaches (`arrivedBy`), by its id: none for one that is gone. */
	async arrivedByOf(requests: string[]): Promise<Record<string, number>> {
		this.ensureSchema();
		return Object.fromEntries(
			this.sql
				.exec<{ id: string; requested_at: number }>(
					"SELECT id, requested_at FROM requests WHERE id IN (SELECT value FROM json_each(?))",
					JSON.stringify(requests),
				)
				.toArray()
				.map((row) => [row.id, arrivedBy(row.requested_at)]),
		);
	}

	/**
	 * Everything a batch should erase now: every outstanding request whose
	 * person's in-flight events have landed (`IN_FLIGHT_MS`) and whose
	 * objects are all wiped, not held by a batch that is still within its
	 * lease. Claimed in the same call, so a second batch started meanwhile
	 * gets nothing; named for the pages of their person ids, which are not in
	 * the claim. One still being wiped waits for the next batch: done before,
	 * it would forget whom the rest of its wipes are for. Only these
	 * projects' requests, where it names some: a run a token started for its
	 * own projects (API.md §7.5). At most `limit`, the oldest: the rest are
	 * the next run's (`CLAIM_REQUESTS`).
	 */
	async claim(
		now: number,
		projects: readonly string[] | null = null,
		limit = CLAIM_REQUESTS,
	): Promise<ErasureClaim> {
		this.ensureSchema();
		const batch = crypto.randomUUID();
		const sql = this.sql;
		const scope = ofProjects(projects);
		const requests = this.ctx.storage.transactionSync(() => {
			sql.exec(
				`UPDATE requests SET claimed_at = ?, batch = ?
				 WHERE id IN (
				   SELECT r.id FROM requests AS r
				   WHERE r.completed_at IS NULL AND r.requested_at <= ? AND r.rewipe_at IS NULL
				     AND (r.claimed_at IS NULL OR r.claimed_at < ?) AND NOT ${UNWIPED}${scope.where}
				   ORDER BY r.requested_at, r.id LIMIT ?)`,
				now,
				batch,
				now - IN_FLIGHT_MS,
				now - LEASE_MS,
				...scope.binds,
				Math.max(1, Math.floor(limit)),
			);
			return sql
				.exec<ClaimedRow>(
					`SELECT r.id, r.requested_at,
					        (SELECT count(*) FROM erasure_ids AS e WHERE e.request = r.id) AS person_ids
					 FROM requests AS r WHERE r.batch = ? ORDER BY r.requested_at, r.id`,
					batch,
				)
				.toArray();
		});
		return {
			batch,
			requests: requests.map((row) => ({
				id: row.id,
				requested_at: row.requested_at,
				arrived_by: arrivedBy(row.requested_at),
				person_ids: row.person_ids,
			})),
		};
	}

	/**
	 * A batch that failed gives back what it claimed, so that the next run
	 * takes it at once rather than once the lease runs out. Its requests stay
	 * outstanding, their lists whole; one already done is left done. Returns
	 * how many it gave back.
	 */
	async release(batch: string): Promise<number> {
		this.ensureSchema();
		// Counted by what comes back: `rowsWritten` counts the batch's index too.
		return this.sql
			.exec(
				`UPDATE requests SET claimed_at = NULL, batch = NULL
				 WHERE batch = ? AND completed_at IS NULL RETURNING id`,
				batch,
			)
			.toArray().length;
	}

	/**
	 * The batch is done with these: record what it did, and forget whom it did
	 * it to, its lists with it. Returns how many were outstanding — a report
	 * for a request already completed changes nothing, and one whose objects
	 * are still being wiped stays outstanding, as no batch should have it.
	 * What each erased by is kept as tombstones for `keepMs`, hashes alone
	 * (`tombstoneDays`: the tables' week of snapshots unless said), for a
	 * restore that brings its rows back; nothing of one not done here. Each
	 * one's project's erasure epoch moves: the batch took out of the files
	 * what no hiding had reached.
	 */
	async complete(
		ids: string[],
		report: string,
		now: number,
		keepMs = tombstoneDays(null) * DAY_MS,
	): Promise<number> {
		this.ensureSchema();
		const sql = this.sql;
		const completed = this.ctx.storage.transactionSync(() => {
			let completed = 0;
			const projects = new Set<string | null>();
			for (const id of ids) {
				const done = sql
					.exec<{ requested_at: number; project: string | null }>(
						`UPDATE requests AS r SET completed_at = ?, report = ?
						 WHERE r.id = ? AND r.completed_at IS NULL AND NOT ${UNWIPED}
						 RETURNING requested_at, project`,
						now,
						report,
						id,
					)
					.toArray()[0];
				if (done === undefined) continue;
				completed++;
				projects.add(done.project);
				// Before it forgets whom it was for: what it erased by, and what it reached.
				if (keepMs > 0) this.entomb(id, arrivedBy(done.requested_at), now + keepMs);
				sql.exec("DELETE FROM erasure_ids WHERE request = ?", id);
				sql.exec("DELETE FROM erasure_hours WHERE request = ?", id);
				sql.exec("DELETE FROM erasure_distinct_ids WHERE request = ?", id);
			}
			for (const project of projects) this.moved(project, now);
			return completed;
		});
		// The alarm comes back for them once they have had their days.
		if (completed > 0 && keepMs > 0) await this.wake(now + keepMs);
		return completed;
	}

	/**
	 * Moves a project's erasure epoch, and answers what it is now: called
	 * once a hiding of one of its erasures has been committed, so that an
	 * answer computed while the tables still showed the person, kept under the
	 * epoch before, is never read again (`epoch.ts`). A request that names no
	 * project moves every project's.
	 */
	async moveEpoch(project: string | null, now: number): Promise<number> {
		this.ensureSchema();
		return this.ctx.storage.transactionSync(() => this.moved(project, now));
	}

	/**
	 * A project's erasure epoch: the later of its own and every project's, 0
	 * where nothing of either was ever erased. It only rises.
	 */
	async epochOf(project: string): Promise<number> {
		this.ensureSchema();
		return this.epoch(project);
	}

	private epoch(project: string): number {
		return (
			this.sql
				.exec<{ epoch: number | null }>(
					"SELECT max(epoch) AS epoch FROM epochs WHERE project IN (?, ?)",
					project,
					EVERY_PROJECT,
				)
				.toArray()[0]?.epoch ?? 0
		);
	}

	/**
	 * A project's epoch moved to `now`, or one past what its readers have
	 * seen where the clock has not passed that: two moves in a millisecond
	 * are two epochs, and none comes round again. Every project's is moved
	 * past each one's own, so each sees it move. Answers the epoch after.
	 * A time that is none moves it by one: it is moved inside the recording
	 * of a request, which nothing here may fail.
	 */
	private moved(project: string | null, now: number): number {
		const key = project ?? EVERY_PROJECT;
		const seen =
			key === EVERY_PROJECT
				? (this.sql
						.exec<{ epoch: number | null }>("SELECT max(epoch) AS epoch FROM epochs")
						.toArray()[0]?.epoch ?? 0)
				: this.epoch(key);
		const next = Math.max(Number.isFinite(now) ? Math.floor(now) : 0, seen + 1);
		this.sql.exec(
			`INSERT INTO epochs (project, epoch) VALUES (?, ?)
			 ON CONFLICT (project) DO UPDATE SET epoch = excluded.epoch`,
			key,
			next,
		);
		return next;
	}

	/** A request's person ids as tombstones, reaching what arrived by `at` and kept until `until`: a part a statement. */
	private entomb(request: string, at: number, until: number): void {
		const sql = this.sql;
		const salt = this.salt();
		const hashes = sql
			.exec<{ person_id: string }>("SELECT person_id FROM erasure_ids WHERE request = ?", request)
			.toArray()
			.flatMap((row) => tombstoneHashes(salt, row.person_id));
		for (const part of inParts(hashes, 2)) {
			sql.exec(
				`INSERT OR IGNORE INTO tombstones (until, at, hash)
				 SELECT ?, ?, column1 FROM (VALUES ${part.map(() => "(?)").join(", ")})`,
				until,
				at,
				...part,
			);
		}
	}

	/** The salt tombstones are made with: 256 random bits, made once and kept. */
	private salt(): string {
		const kept = this.keptSalt();
		if (kept !== null) return kept;
		const made = [...crypto.getRandomValues(new Uint8Array(32))]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		this.sql.exec("INSERT INTO tombstone_salt (one, salt) VALUES (1, ?)", made);
		return made;
	}

	private keptSalt(): string | null {
		return (
			this.sql.exec<{ salt: string }>("SELECT salt FROM tombstone_salt").toArray()[0]?.salt ?? null
		);
	}

	/**
	 * A page of the tombstones not lapsed at `now`, past `after`, in the order
	 * they lapse, with the salt they were made with: what
	 * `scripts/erase.py --reapply` matches rows by. Hashes, and nobody's id.
	 */
	async tombstones(
		after: TombstoneCursor | null,
		now: number,
		limit = ERASURE_PAGE,
	): Promise<TombstonePage> {
		this.ensureSchema();
		const size = Math.min(ERASURE_PAGE, Math.max(1, Math.floor(limit)));
		const rows = this.sql
			.exec<{ until: number; hash: string; at: number }>(
				`SELECT until, hash, at FROM tombstones
				 WHERE until > ? AND (until > ? OR (until = ? AND hash > ?))
				 ORDER BY until, hash LIMIT ?`,
				now,
				after?.until ?? -1,
				after?.until ?? -1,
				after?.hash ?? "",
				size,
			)
			.toArray();
		const last = rows.at(-1);
		return {
			salt: this.keptSalt(),
			tombstones: rows.map((row) => ({ hash: row.hash, at: row.at })),
			next: rows.length === size && last ? { until: last.until, hash: last.hash } : null,
		};
	}

	/**
	 * Erasures due their second hiding: asked for at least `after` ms ago, not
	 * hidden again yet, not done, and not held by a batch. Marked as handed
	 * out, so each is hidden again once — the batch erases it regardless.
	 * At most `limit`, the oldest: the rest wait for the next pass. Their
	 * ids, to be paged through with `idsOf`.
	 */
	async dueForRehide(now: number, after: number, limit = REHIDES_PER_TICK): Promise<string[]> {
		this.ensureSchema();
		const sql = this.sql;
		return this.ctx.storage.transactionSync(() => {
			const due = sql
				.exec<{ id: string }>(
					`SELECT id FROM requests
					 WHERE completed_at IS NULL AND rehidden_at IS NULL
					   AND requested_at <= ? AND (claimed_at IS NULL OR claimed_at < ?)
					 ORDER BY requested_at LIMIT ?`,
					now - after,
					now - LEASE_MS,
					limit,
				)
				.toArray()
				.map((row) => row.id);
			for (const id of due) sql.exec("UPDATE requests SET rehidden_at = ? WHERE id = ?", now, id);
			return due;
		});
	}

	/**
	 * What is owed, in counts: every request's, or these projects' alone,
	 * where it names some (API.md §7.5).
	 */
	async summary(now: number, projects: readonly string[] | null = null): Promise<ErasureSummary> {
		this.ensureSchema();
		const sql = this.sql;
		const scope = ofProjects(projects);
		const outstanding = sql
			.exec<{ pending: number; claimed: number; oldest: number | null }>(
				`SELECT count(*) AS pending,
				        count(*) FILTER (WHERE r.claimed_at IS NOT NULL AND r.claimed_at >= ?) AS claimed,
				        min(r.requested_at) AS oldest
				 FROM requests AS r WHERE r.completed_at IS NULL${scope.where}`,
				now - LEASE_MS,
				...scope.binds,
			)
			.toArray()[0];
		const recent = sql
			.exec<RecentRow>(
				`SELECT r.id, r.requested_at, r.completed_at, r.report FROM requests AS r
				 WHERE r.completed_at IS NOT NULL${scope.where} ORDER BY r.completed_at DESC LIMIT 10`,
				...scope.binds,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				requested_at: row.requested_at,
				completed_at: row.completed_at,
				report: row.report ? (JSON.parse(row.report) as unknown) : null,
			}));
		const wiping = sql
			.exec<WipingRow>(
				`SELECT r.id, r.requested_at, count(*) AS objects, sum(e.wiped) AS wiped
				 FROM requests AS r JOIN erasure_ids AS e ON e.request = r.id
				 WHERE r.completed_at IS NULL AND ${UNWIPED}${scope.where}
				 GROUP BY r.id, r.requested_at ORDER BY r.requested_at, r.id LIMIT ?`,
				...scope.binds,
				WIPING_LISTED,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				requested_at: row.requested_at,
				objects: row.objects,
				wiped: row.wiped,
			}));
		return {
			pending: outstanding?.pending ?? 0,
			claimed: outstanding?.claimed ?? 0,
			oldest_pending_at: outstanding?.oldest ?? null,
			recent,
			wiping,
		};
	}

	/** Writes a request's values to a list, a part at a time: the request and 99 values a statement. */
	private write(list: List, request: string, values: readonly (string | number)[]): void {
		for (const part of inParts(values, 1)) {
			this.sql.exec(
				`INSERT OR IGNORE INTO ${list.table} (request, ${list.column})
				 SELECT ?, column1 FROM (VALUES ${part.map(() => "(?)").join(", ")})`,
				request,
				...part,
			);
		}
	}

	/** Marks these of a request's objects wiped, a part at a time. */
	private markWiped(request: string, personIds: readonly string[]): void {
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const part of inParts(personIds, 1)) {
				sql.exec(
					`UPDATE erasure_ids SET wiped = 1
					 WHERE request = ? AND person_id IN (${part.map(() => "?").join(", ")})`,
					request,
					...part,
				);
			}
		});
	}

	/** How many of a request's objects are still to wipe. */
	private unwiped(request: string): number {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM erasure_ids WHERE request = ? AND wiped = 0",
					request,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	/** Has the alarm come by `at`, or sooner where it is set sooner. */
	private async wake(at: number): Promise<void> {
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > at) await this.ctx.storage.setAlarm(at);
	}

	/** Adds to a list of an outstanding request; a request done, or gone, keeps none. */
	private add(list: List, request: string, values: readonly (string | number)[]): void {
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			const outstanding = sql
				.exec("SELECT 1 AS one FROM requests WHERE id = ? AND completed_at IS NULL", request)
				.toArray();
			if (outstanding.length > 0) this.write(list, request, values);
		});
	}

	/**
	 * Up to `limit` of a list's values — at most `ERASURE_PAGE` — for these
	 * requests, past `after`: each request's in order, the requests in id
	 * order. A full page says where it ended, as more may follow; one that is
	 * not, that nothing does.
	 */
	private page<T extends string | number>(
		list: List,
		requests: readonly string[],
		after: ErasureCursor | null,
		limit: number,
		/** Given, filled with each value's request, in their order. */
		whose?: string[],
	): ErasurePage<T> {
		const size = Math.min(ERASURE_PAGE, Math.max(1, Math.floor(limit)));
		const values: T[] = [];
		for (const request of [...new Set(requests)].sort()) {
			if (after && request < after.request) continue;
			const within = after?.request === request;
			const rows = this.sql
				.exec<{ value: T }>(
					`SELECT ${list.column} AS value FROM ${list.table}
					 WHERE request = ?${within ? ` AND ${list.column} > ?` : ""}
					 ORDER BY ${list.column} LIMIT ?`,
					...(within ? [request, after.value] : [request]),
					size - values.length,
				)
				.toArray();
			for (const row of rows) {
				values.push(row.value);
				whose?.push(request);
			}
			if (values.length === size)
				return { values, next: { request, value: values[size - 1] as T } };
		}
		return { values, next: null };
	}

	private ensureSchema(): void {
		if (this.schema) return;
		migrate(this.sql, (apply) => this.ctx.storage.transactionSync(apply), Date.now());
		this.schema = true;
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, lists added to (kept once each), objects marked wiped, and an
	// epoch moved, which moved twice is only moved.
	// Not the rest: `enqueue` makes an id, `markErased` appends marks, `claim` and
	// `dueForRehide` hand out once, `release` and `complete` count only their first run.
	static {
		retryable(
			this.prototype.addPersonIds,
			this.prototype.addHours,
			this.prototype.addDistinctIds,
			this.prototype.wiped,
			this.prototype.erasedAfter,
			this.prototype.idsOf,
			this.prototype.hoursOf,
			this.prototype.distinctIdsOf,
			this.prototype.projectOf,
			this.prototype.arrivedByOf,
			this.prototype.tombstones,
			this.prototype.batchIds,
			this.prototype.summary,
			this.prototype.moveEpoch,
			this.prototype.epochOf,
		);
	}
}
