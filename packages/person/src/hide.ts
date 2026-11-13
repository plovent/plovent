/**
 * Hiding an erased person from every query, at once; and a recording, its
 * rows and its console lines, when it is deleted or its person erased
 * (`hideSession`, `eraseRecordings`).
 *
 * `erasePerson` wipes the objects; the tables wait for the daily batch, which
 * needs a JVM to rewrite the files a person sits in. Until it runs, the person
 * would still be in every dashboard and every `persons` listing. So the route
 * also commits an equality delete to each table (`@plovent/iceberg`) —
 * a file of the person's ids in each partition they are in — which R2 SQL
 * honours from the moment it lands: measured on the test deployment, the next
 * query after the commit already returned none of them.
 *
 * ## Only where they are
 *
 * A delete applies within its own partition, so it goes where the rows are:
 * R2 SQL names the days of arrival each table holds them in, and nowhere else
 * gets one. That is also the batch's cost — an equality delete applies to
 * every older file in its partition, so the batch rewrites each such
 * partition whole, and a delete in a partition the person is not in would buy
 * a rewrite for nothing.
 *
 * One query asks every table, as a `UNION ALL`: measured, four queries sent
 * at once took 5.6 s, as R2 SQL answered them one after another, and the one
 * query 3.6 s. If it fails — a deployment without the rollup has no
 * `person_event_daily` to ask — each table is asked on its own, so the
 * others are still hidden.
 *
 * ## Only the tables there are
 *
 * A parked product's table is left out before anything is asked
 * (`HideDeps.absent`): no question reads it while it is parked, and the
 * deployment may never have made it — the test deployment has neither
 * `person_event_revenue` nor `person_distinct_ids`. One that R2 SQL says is
 * not there (`tableMissing`) is left out of the answer, not reported as an
 * error: there is nothing in it to hide. The daily batch erases whatever
 * table does exist, a parked product's among them (`scripts/erase.py`).
 *
 * ## Twice
 *
 * Events sent in the minutes before an erasure are still in Pipelines, which
 * commits every few minutes, and land after the delete — which applies only
 * to rows written before it. So each request is hidden again once they have
 * landed (`rehideTick`, from the hourly cron): the same query finds whatever
 * arrived since, and only that.
 *
 * ## Only what the erasure reaches
 *
 * A person id is made from a distinct id, so the same visitor back after
 * their erasure is a new person under the same id, and what they send is
 * theirs (`arrivedBy` in `queue.ts`). The first hiding cannot touch it: a
 * delete applies only to rows written before it. A later one would: it
 * hides every row of its partition whose column holds the id, whenever it
 * arrived. So a hiding told what its erasure reaches leaves whole, for the
 * batch, any day that holds something of theirs that arrived later, by the
 * column that says when a row's data arrived: `__ingest_ts`, but the events'
 * own arrival for what is made from them (`ingested_at`, and the rollup's
 * `slice`, the hour it began). The batch deletes by that time, row by row
 * (`scripts/erase.py`). Recordings are found and hidden by their blocks
 * then, each of which arrived by it, never by the person's id.
 *
 * ## Not needed for the erasure
 *
 * If hiding fails — R2 SQL refusing the scan, the catalog unreachable — the
 * batch still erases the rows; the answer says which tables were not hidden.
 * Nothing it reports or logs names anyone.
 *
 * ## However many ids
 *
 * A person's ids go to Basin SQL in statements of at most `STATEMENT_BYTES`,
 * as many as it takes, and what they find is merged: each table still gets
 * one delete file a partition, holding every id. And a call spends no more
 * of its invocation's subrequests than its `Allowance` holds: a table whose
 * commit would pass it is left to the batch, as one in too many partitions
 * is.
 *
 * ## Heatmaps' points
 *
 * A heatmap's point holds no person id: its project, its distinct id and its
 * session. So where the caller says whose the erasure is (`Visitor`: the
 * project and the person's distinct ids, which only the route and the queue
 * know), their points are hidden by `distinct_id`, in the days the project
 * holds them. A delete is one column's, and applies to every row of its
 * partition, whatever its project: an id another project's points were sent
 * under too is left out, for the batch, which derives each point's person id
 * from its project and so deletes this project's alone (`scripts/erase.py`).
 */

import { commitEqualityDeletes, type ObjectStore, type RestCatalog } from "@plovent/iceberg";
import { literal, QueryError, type QueryEngine, timestamp } from "@plovent/query";
import {
	CONSOLE_LOGS_TABLE,
	EVENTS_NAMESPACE,
	EVENTS_TABLE,
	FIRSTS_TABLE,
	HEATMAPS_TABLE,
	PERSON_DISTINCT_IDS_TABLE,
	PERSON_OVERRIDES_TABLE,
	PERSONS_TABLE,
	personKeyFor,
	RECORDINGS_TABLE,
	RETENTIONS,
	REVENUE_EVENTS_TABLE,
	ROLLUP_TABLE,
	recordingSessionPrefix,
	utf8Bytes,
} from "@plovent/schema";
import { Allowance } from "./subrequests.ts";

export interface HideDeps {
	/** R2 SQL, which finds the partitions. */
	engine: QueryEngine;
	/** R2 Data Catalog, which takes the commit. */
	catalog: RestCatalog;
	/** The tables' bucket, which takes the files. */
	store: ObjectStore;
	/**
	 * Tables left out of an erasure's hiding: a parked product's, which no
	 * question reads while it is parked (`person_event_revenue` for revenue
	 * analytics, `person_distinct_ids` for batch exports). Nothing is asked
	 * of them, and the answer does not name them.
	 */
	absent?: ReadonlySet<string>;
}

/**
 * Whether R2 SQL refused a statement because this table is not there: a 404
 * naming it, as Basin SQL answers for a table never made, such as a parked
 * product's (`iceberg table not found "plovent.person_event_revenue"`).
 */
export function tableMissing(error: unknown, table: string): boolean {
	return (
		error instanceof QueryError &&
		error.status === 404 &&
		new RegExp(`(^|\\W)${table}(\\W|$)`).test(error.message)
	);
}

/**
 * Where each table keeps a person, and by which of their ids; and the column
 * that says when a row's data arrived, where it is not the row's own
 * `__ingest_ts`: the events' arrival for what is made from them, however
 * late the row was written, as `scripts/erase.py` reads them.
 */
const TABLES: ReadonlyArray<{
	table: string;
	columns: ReadonlyArray<{ column: string; by: "ids" | "keys" }>;
	arrived?: string;
}> = [
	{ table: EVENTS_TABLE, columns: [{ column: "person_id", by: "ids" }] },
	{ table: ROLLUP_TABLE, columns: [{ column: "person_key", by: "keys" }], arrived: "slice" },
	// Rows of events: whose they are, as the events table says it.
	{ table: FIRSTS_TABLE, columns: [{ column: "person_id", by: "ids" }], arrived: "ingested_at" },
	{
		table: REVENUE_EVENTS_TABLE,
		columns: [{ column: "person_id", by: "ids" }],
		arrived: "ingested_at",
	},
	{
		table: PERSON_OVERRIDES_TABLE,
		columns: [
			{ column: "person_id", by: "ids" },
			{ column: "from_person_id", by: "ids" },
		],
	},
	// Each of their distinct ids, whose it was or is.
	{ table: PERSON_DISTINCT_IDS_TABLE, columns: [{ column: "person_id", by: "ids" }] },
	{ table: PERSONS_TABLE, columns: [{ column: "id", by: "ids" }] },
];

/** The partition field of every table: `days(__ingest_ts)`, as Pipelines creates them. */
const PARTITION_FIELD = "__ingest_ts_day";

/**
 * More partitions than this in one table and it is left to the batch: a file
 * each is a subrequest each, and Workers allow 10,000 per invocation on the
 * paid plan. Three years of daily activity fits.
 */
export const MAX_HIDE_PARTITIONS = 1_100;

/**
 * The most bytes of SQL one statement to Basin SQL carries here. Basin SQL
 * documents no limit on a statement (its limitations page, updated
 * 2026-10-01); measured on plovent-test 2026-11-10
 * (`scripts/measure-erasure.ts`), its API refuses a request body past 5 MiB
 * (5,242,880 bytes) as `request body too large`, and took this file's
 * discovery statement at 5.24 MB, scanning the same 3.67 MB of id columns
 * whatever its size: 1.8 s at 1 MB, 3 s at 4 MB, 5.2 s at 5.24 MB. Each
 * statement scans the tables' id columns again, and is billed for it, so
 * the fewer the better: 4 MB keeps a fifth under the cap, and holds about
 * 13,000 ids in the discovery of every table, 60,000 in 5 statements, where
 * 1 MB took 19.
 */
export const STATEMENT_BYTES = 4_000_000;

/**
 * Subrequests one call's hiding may spend, when not handed an `Allowance`
 * of its invocation's: with the route's wipes and the rest, well inside
 * `SUBREQUESTS` (`erase.ts`).
 */
export const HIDING_SUBREQUESTS = 5_500;

/**
 * The calls one table's commit makes besides a put for each delete file, at
 * most: over its five attempts, the table loaded, the manifest written, and
 * each attempt's list read, written and committed, or cleared.
 */
export const COMMIT_CALLS = 32;

/**
 * `values` in runs, in order, as long as each run's statement — `build`
 * writes it — keeps within `budget` bytes. Each value is reckoned at what
 * the widest adds; a statement past the budget after all is a fault, thrown.
 */
export function statementRuns<T extends string>(
	values: readonly T[],
	build: (run: readonly T[]) => string,
	budget: number = STATEMENT_BYTES,
): T[][] {
	if (values.length === 0) return [];
	const widest = values.reduce((a, b) => (utf8Bytes(b) > utf8Bytes(a) ? b : a));
	const one = utf8Bytes(build([widest]));
	const each = utf8Bytes(build([widest, widest])) - one;
	const size = Math.floor((budget - one + each) / each);
	if (size < 1) throw new Error(`hide: a statement of one value is ${one} bytes, past ${budget}`);
	const runs: T[][] = [];
	for (let at = 0; at < values.length; at += size) {
		const run = values.slice(at, at + size);
		const bytes = utf8Bytes(build(run));
		if (bytes > budget) throw new Error(`hide: a statement of ${bytes} bytes, past ${budget}`);
		runs.push(run);
	}
	return runs;
}

export type Hidden =
	/**
	 * Hidden. `rows` is how many a query saw before; zero means there was nothing to hide.
	 * `shared_ids`, for heatmaps: distinct ids another project's points were sent under
	 * too, left to the batch. `newer_partitions`: days left whole to the batch,
	 * as they hold something of theirs that arrived after what the erasure reaches.
	 */
	| {
			rows: number;
			partitions: number;
			delete_files: number;
			shared_ids?: number;
			newer_partitions?: number;
	  }
	/** Left to the batch. */
	| { rows: number; partitions: number; skipped: string }
	| { error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[0-9a-f]{16}$/;

/** An error's message, with anything that could be a person's id taken out. */
function scrub(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
		.replace(/\b[0-9a-f]{16}\b/gi, "<key>")
		.slice(0, 300);
}

/** Days since the epoch, from R2 SQL's rendering of a day: `2026-09-23T00:00:00.000000Z`. */
function epochDay(value: unknown): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
	if (!match) throw new Error(`R2 SQL answered a day as ${String(value).slice(0, 40)}`);
	return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86_400_000;
}

/** Epoch ms, from R2 SQL's rendering of a time, `2026-09-23T10:11:12.123456Z`: 0 where it gave none. */
function epochMs(value: unknown): number {
	if (typeof value === "number") return value;
	if (typeof value !== "string") return 0;
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/.exec(value);
	if (!match) throw new Error(`R2 SQL answered a time as ${value.slice(0, 40)}`);
	const [, year, month, day, hour, minute, second, fraction] = match;
	return Date.UTC(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour),
		Number(minute),
		Number(second),
		Number((fraction ?? "").padEnd(3, "0")),
	);
}

type Target = {
	table: string;
	columns: ReadonlyArray<{ column: string; by: "ids" | "keys" }>;
	/** The column that says when a row's data arrived, where not its own `__ingest_ts`. */
	arrived?: string;
};
type Values = { ids: string[]; keys: string[] };
/** Each day's rows, and the latest that any of their data arrived, epoch ms (`Target.arrived`). */
type Found = Array<{ day: number; n: number; latest?: number }>;

function discovery(target: Target, values: Values): string {
	const list = (v: string[]) => v.map((x) => `'${x}'`).join(", ");
	const where = target.columns.map((c) => `${c.column} IN (${list(values[c.by])})`).join(" OR ");
	return (
		`SELECT '${target.table}' AS t, date_trunc('day', __ingest_ts) AS day, count(*) AS n, ` +
		`max(${target.arrived ?? "__ingest_ts"}) AS latest ` +
		`FROM ${EVENTS_NAMESPACE}.${target.table} WHERE ${where} GROUP BY date_trunc('day', __ingest_ts)`
	);
}

/** A run of ids, as the statements below take them: the ids, and each one's key, in order. */
const valuesOf = (ids: readonly string[]): Values => ({
	ids: [...ids],
	keys: ids.map(personKeyFor).sort(),
});

/** The statement that asks `targets` where these people are. */
const asking = (targets: readonly Target[], values: Values): string =>
	targets.map((t) => discovery(t, values)).join(" UNION ALL ");

/**
 * The statement the hiding asks of Basin SQL to find these people, in every
 * table but those left out: as `locate` sends it, for measuring it against a
 * deployment (`scripts/measure-erasure.ts`).
 */
export const discoveryStatement = (
	ids: readonly string[],
	absent: ReadonlySet<string> = new Set(),
): string =>
	asking(
		TABLES.filter((t) => !absent.has(t.table)),
		valuesOf(ids),
	);

async function ask(
	targets: readonly Target[],
	values: Values,
	engine: QueryEngine,
): Promise<Map<string, Found>> {
	const { rows } = await engine.run({
		sql: asking(targets, values),
		reads: ["__ingest_ts"],
		tables: [],
		source: "raw",
	});
	const found = new Map<string, Found>(targets.map((t) => [t.table, []]));
	for (const row of rows)
		found.get(String(row.t))?.push({
			day: epochDay(row.day),
			n: Number(row.n ?? 0),
			latest: epochMs(row.latest),
		});
	return found;
}

/** What a table that was not looked for says: the allowance went first. */
const NOT_ASKED = { error: "not looked for: past what this invocation spends hiding" };

/**
 * The days each of `tables` holds these people in: a statement a run of
 * their ids, each run one query, or one per table where that fails; what
 * each run finds joined. A table that fails, or is not asked, says so; one
 * R2 SQL says is not there is left out, and not asked again.
 */
async function locate(
	ids: readonly string[],
	engine: QueryEngine,
	allowance: Allowance,
	tables: readonly Target[],
): Promise<Map<string, Found | { error: string }>> {
	const located = new Map<string, Found | { error: string }>(tables.map((t) => [t.table, []]));
	const missing = new Set<string>();
	const join = (table: string, found: Found | { error: string }) => {
		const was = located.get(table);
		if (!Array.isArray(was)) return;
		located.set(table, Array.isArray(found) ? [...was, ...found] : found);
	};
	for (const run of statementRuns(ids, (r) => asking(tables, valuesOf(r)))) {
		const values = valuesOf(run);
		const there = tables.filter((t) => !missing.has(t.table));
		if (there.length === 0) break;
		if (!allowance.take(1)) {
			for (const target of there) join(target.table, NOT_ASKED);
			break;
		}
		try {
			for (const [table, found] of await ask(there, values, engine)) join(table, found);
			continue;
		} catch {
			// Each on its own below, so the others are still found.
		}
		await Promise.all(
			there.map(async (target) => {
				if (!allowance.take(1)) return join(target.table, NOT_ASKED);
				try {
					join(target.table, (await ask([target], values, engine)).get(target.table) ?? []);
				} catch (error) {
					if (tableMissing(error, target.table)) missing.add(target.table);
					else join(target.table, { error: scrub(error) });
				}
			}),
		);
	}
	for (const table of missing) located.delete(table);
	return located;
}

async function hideIn(
	target: Target,
	found: Found,
	values: Values,
	deps: HideDeps,
	allowance: Allowance,
	/** What the erasure reaches (`arrivedBy`): a day holding anything newer is left to the batch. */
	arrivedBy?: number,
): Promise<Hidden> {
	const newer = new Set(
		arrivedBy === undefined
			? []
			: found.filter((f) => (f.latest ?? 0) > arrivedBy).map((f) => f.day),
	);
	const reached = found.filter((f) => !newer.has(f.day));
	const left = newer.size > 0 ? { newer_partitions: newer.size } : {};
	const days = [...new Set(reached.map((f) => f.day))].sort((a, b) => a - b);
	const seen = reached.reduce((n, f) => n + f.n, 0);
	if (days.length === 0) return { rows: 0, partitions: 0, delete_files: 0, ...left };
	if (days.length > MAX_HIDE_PARTITIONS) {
		return {
			rows: seen,
			partitions: days.length,
			skipped: `more than ${MAX_HIDE_PARTITIONS} partitions: the batch erases them`,
		};
	}
	if (!allowance.take(days.length * target.columns.length + COMMIT_CALLS)) {
		return {
			rows: seen,
			partitions: days.length,
			skipped: "past what this invocation spends hiding: the batch erases them",
		};
	}
	const committed = await commitEqualityDeletes({
		catalog: deps.catalog,
		store: deps.store,
		namespace: EVENTS_NAMESPACE,
		table: target.table,
		deletes: days.flatMap((day) =>
			target.columns.map((c) => ({
				partition: { [PARTITION_FIELD]: day },
				column: c.column,
				values: values[c.by],
			})),
		),
		summary: { "engine-name": "plovent", "plovent.operation": "hide-erased" },
	});
	return {
		rows: seen,
		partitions: days.length,
		delete_files: committed?.delete_files ?? 0,
		...left,
	};
}

/** Whose an erasure is, for what is kept by distinct id alone: heatmaps' points. */
export interface Visitor {
	projectId: string;
	/** Every distinct id of the person's. */
	distinctIds: readonly string[];
}

/** The most rows Basin SQL answers: an answer of as many may have been cut. */
const ANSWER_ROWS = 10_000;

/** The days a project's heatmap points sent under these distinct ids, as SQL literals, arrived in. */
const heatmapDays = (projectId: string, quoted: readonly string[]): string =>
	`SELECT date_trunc('day', __ingest_ts) AS day, count(*) AS n, max(__ingest_ts) AS latest ` +
	`FROM ${EVENTS_NAMESPACE}.${HEATMAPS_TABLE} ` +
	`WHERE project_id = '${projectId}' AND distinct_id IN (${quoted.join(", ")}) ` +
	`GROUP BY date_trunc('day', __ingest_ts)`;

/** Which of these distinct ids another project's points were sent under too. */
const heatmapsShared = (projectId: string, quoted: readonly string[]): string =>
	`SELECT distinct_id, count(*) AS n FROM ${EVENTS_NAMESPACE}.${HEATMAPS_TABLE} ` +
	`WHERE project_id <> '${projectId}' AND distinct_id IN (${quoted.join(", ")}) ` +
	`GROUP BY distinct_id`;

/**
 * Hides a visitor's heatmap points: an equality delete on `distinct_id`,
 * their ids but those another project's points share, in each day their
 * project holds them. Null where Basin SQL says the deployment has no
 * `heatmaps` table. A failure is said, never thrown, and names nobody: a
 * distinct id is whatever the site chose, an email as likely as not, so
 * nothing of the error's own text is kept.
 */
export async function hideHeatmaps(
	visitor: Visitor,
	deps: HideDeps,
	allowance: Allowance = new Allowance(HIDING_SUBREQUESTS),
	arrivedBy?: number,
): Promise<Hidden | null> {
	try {
		if (!PROJECT.test(visitor.projectId)) throw new Error("hide: not a project id");
		const ids = [...new Set(visitor.distinctIds)].filter((id) => id !== "").sort();
		if (ids.length === 0) return { rows: 0, partitions: 0, delete_files: 0 };
		const found: Found = [];
		const shared = new Set<string>();
		const asked = (sql: string) =>
			deps.engine.run({ sql, reads: ["__ingest_ts"], tables: [], source: "raw" });
		// The ids as literals, so a run is reckoned at what it writes: a quote is doubled.
		for (const run of statementRuns(ids.map(literal), (r) => heatmapDays(visitor.projectId, r))) {
			if (!allowance.take(2)) return NOT_ASKED;
			const [days, others] = await Promise.all([
				asked(heatmapDays(visitor.projectId, run)),
				asked(heatmapsShared(visitor.projectId, run)),
			]);
			for (const row of days.rows) {
				found.push({ day: epochDay(row.day), n: Number(row.n ?? 0), latest: epochMs(row.latest) });
			}
			// Cut short, which of them are shared is not known: all left to the batch.
			if (others.rows.length >= ANSWER_ROWS) for (const id of ids) shared.add(id);
			for (const row of others.rows) shared.add(String(row.distinct_id));
		}
		const own = ids.filter((id) => !shared.has(id));
		if (own.length === 0) {
			return {
				rows: found.reduce((n, f) => n + f.n, 0),
				partitions: new Set(found.map((f) => f.day)).size,
				skipped: "another project's visitors share their ids: the batch erases them",
			};
		}
		const hidden = await hideIn(
			{ table: HEATMAPS_TABLE, columns: [{ column: "distinct_id", by: "ids" }] },
			found,
			{ ids: own, keys: [] },
			deps,
			allowance,
			arrivedBy,
		);
		return shared.size > 0 && "delete_files" in hidden
			? { ...hidden, shared_ids: shared.size }
			: hidden;
	} catch (error) {
		if (tableMissing(error, HEATMAPS_TABLE)) return null;
		const what =
			error instanceof QueryError
				? `Basin SQL answered ${error.status}`
				: error instanceof Error
					? error.name
					: "error";
		return { error: `not hidden (${what}); the batch erases them` };
	}
}

/**
 * Hides these people from every table, each table on its own: one failing
 * leaves the others hidden. Returns what happened per table, in counts, for
 * every table but those left out: a parked product's, and any R2 SQL says
 * is not there. With `visitor`, their heatmap points too (`hideHeatmaps`).
 * With `arrivedBy`, what the erasure reaches, a day holding anything of
 * theirs that arrived later is left whole to the batch: the second hiding's.
 */
export async function hideFromTables(
	personIds: readonly string[],
	deps: HideDeps,
	allowance: Allowance = new Allowance(HIDING_SUBREQUESTS),
	visitor?: Visitor,
	arrivedBy?: number,
): Promise<Record<string, Hidden>> {
	const ids = [...new Set(personIds.map((id) => id.toLowerCase()))].sort();
	// Written into SQL below: nothing but ids of the shape this code makes.
	if (ids.length === 0 || !ids.every((id) => UUID.test(id)))
		throw new Error("hide: person ids must be UUIDs");
	const keys = [...new Set(ids.map(personKeyFor))].sort();
	if (!keys.every((key) => KEY.test(key)))
		throw new Error("hide: a person key is not 16 hex digits");

	// Found a run at a time; hidden with every id at once, a file a partition.
	const values = { ids, keys };
	const tables = TABLES.filter((target) => !deps.absent?.has(target.table));
	// Beside the rest, on its own: it never throws.
	const heatmaps =
		visitor && !deps.absent?.has(HEATMAPS_TABLE)
			? hideHeatmaps(visitor, deps, allowance, arrivedBy)
			: null;
	const located = await locate(ids, deps.engine, allowance, tables);
	const results = await Promise.all(
		tables
			.flatMap((target) => {
				const found = located.get(target.table);
				return found === undefined ? [] : [{ target, found }];
			})
			.map(async ({ target, found }) => {
				if (!Array.isArray(found)) return [target.table, found] as const;
				try {
					return [
						target.table,
						await hideIn(target, found, values, deps, allowance, arrivedBy),
					] as const;
				} catch (error) {
					return [target.table, { error: scrub(error) }] as const;
				}
			}),
	);
	const points = await heatmaps;
	return { ...Object.fromEntries(results), ...(points ? { [HEATMAPS_TABLE]: points } : {}) };
}

/** A session id as capture keeps one: what is written into SQL below. */
const SESSION = /^[A-Za-z0-9-]{1,70}$/;

/** A project id as a deployment's `PROJECTS` allows one (`packages/adapters`): written into SQL below. */
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * The days a table holds a project's session's rows in, of those that
 * arrived between `arrivals` and come from a block: a deletion's row, which
 * has none, is not counted.
 */
async function sessionDays(
	table: string,
	session: { projectId: string; sessionId: string },
	arrivals: { from: number; to: number },
	engine: QueryEngine,
): Promise<Found> {
	const { rows } = await engine.run({
		sql:
			`SELECT date_trunc('day', __ingest_ts) AS day, count(*) AS n ` +
			`FROM ${EVENTS_NAMESPACE}.${table} ` +
			`WHERE project_id = '${session.projectId}' AND session_id = '${session.sessionId}' ` +
			`AND block_key IS NOT NULL ` +
			`AND __ingest_ts >= ${timestamp(new Date(arrivals.from))} AND __ingest_ts < ${timestamp(new Date(arrivals.to))} ` +
			`GROUP BY date_trunc('day', __ingest_ts)`,
		reads: ["__ingest_ts"],
		tables: [],
		source: "raw",
	});
	return rows.map((row) => ({ day: epochDay(row.day), n: Number(row.n ?? 0) }));
}

/**
 * A recording's console lines, hidden as its rows are, but on their own: a
 * deployment may keep none, and a line no row is left for is in no list,
 * so a failure is said rather than thrown. Null where R2 SQL says the
 * deployment has no `console_logs` table: there is nothing to hide.
 */
async function hideLines(hide: () => Promise<Hidden>): Promise<Hidden | null> {
	try {
		return await hide();
	} catch (error) {
		return tableMissing(error, CONSOLE_LOGS_TABLE) ? null : { error: scrub(error) };
	}
}

/** A recording to hide: its project and session, and its blocks' keys, each that session's own. */
export interface SessionToHide {
	projectId: string;
	sessionId: string;
	/** Its blocks' R2 keys, as listed under the project's and session's own prefix. */
	blockKeys: readonly string[];
}

/**
 * Hides one session's recording from every query: an equality delete on
 * `block_key`, its blocks' keys, in each day its rows, and then its console
 * lines, arrived between `arrivals`, epoch ms. What deleting a recording
 * does before it deletes the blocks. Says what it did per table.
 *
 * By block, not by `session_id`: a session id is the browser's, so a site's
 * visitor could send another site's as their own, and a delete by it would
 * hide that site's recording too. A block's key names its project
 * (`recordings/<period>/<project>/<session>/…`), so what is hidden is this
 * project's alone, and the days are asked by `project_id` too. Each key is
 * checked to be this session's before anything is asked. One column, as
 * every equality delete here is: the kind Basin SQL was measured honouring.
 */
export async function hideSession(
	session: SessionToHide,
	arrivals: { from: number; to: number },
	deps: HideDeps,
): Promise<Record<string, Hidden>> {
	const { projectId, sessionId } = session;
	if (!SESSION.test(sessionId)) throw new Error("hide: not a session id");
	if (!PROJECT.test(projectId)) throw new Error("hide: not a project id");
	const prefixes = RETENTIONS.map((period) => recordingSessionPrefix(period, projectId, sessionId));
	const keys = [...new Set(session.blockKeys)].sort();
	if (!keys.every((key) => prefixes.some((prefix) => key.startsWith(prefix))))
		throw new Error("hide: a block key is not this project's session's");
	const values = { ids: keys, keys: [] };
	const allowance = new Allowance(HIDING_SUBREQUESTS);
	const byBlock = (table: string): Target => ({
		table,
		columns: [{ column: "block_key", by: "ids" }],
	});
	const rows = await hideIn(
		byBlock(RECORDINGS_TABLE),
		await sessionDays(RECORDINGS_TABLE, session, arrivals, deps.engine),
		values,
		deps,
		allowance,
	);
	const lines = await hideLines(async () =>
		hideIn(
			byBlock(CONSOLE_LOGS_TABLE),
			await sessionDays(CONSOLE_LOGS_TABLE, session, arrivals, deps.engine),
			values,
			deps,
			allowance,
		),
	);
	return { [RECORDINGS_TABLE]: rows, ...(lines ? { [CONSOLE_LOGS_TABLE]: lines } : {}) };
}

/** Blocks a page: their keys are short, so a page is small. */
const BLOCKS_PAGE = 10_000;

/** Block keys a call to delete them takes: R2's 1,000 (`packages/adapters/src/recordings.ts`). */
const BLOCKS_A_DELETE = 1_000;

/**
 * The statement that finds a page of these people's blocks, after `after`.
 * Reckoned for the run's size with the longest key R2 keeps, 1,024 bytes,
 * every one of its characters a quote doubled. With `arrivedBy`, those
 * that arrived by what their erasure reaches alone.
 */
function blocksQuery(ids: readonly string[], after: string | null, arrivedBy?: number): string {
	return (
		`SELECT block_key, min(__ingest_ts) AS first, max(__ingest_ts) AS last, count(*) AS n ` +
		`FROM ${EVENTS_NAMESPACE}.${RECORDINGS_TABLE} ` +
		`WHERE person_id IN (${ids.map((id) => `'${id}'`).join(", ")}) AND block_key IS NOT NULL` +
		(arrivedBy === undefined ? "" : ` AND __ingest_ts <= ${timestamp(new Date(arrivedBy))}`) +
		(after === null ? "" : ` AND block_key > '${after.replaceAll("'", "''")}'`) +
		` GROUP BY block_key ORDER BY block_key LIMIT ${BLOCKS_PAGE}`
	);
}
const LONGEST_KEY = "'".repeat(1_024);

/** The days these blocks' console lines arrived in: the blocks' keys as SQL literals. */
const linesOfBlocks = (quoted: readonly string[]): string =>
	`SELECT date_trunc('day', __ingest_ts) AS day, count(*) AS n ` +
	`FROM ${EVENTS_NAMESPACE}.${CONSOLE_LOGS_TABLE} ` +
	`WHERE block_key IN (${quoted.join(", ")}) GROUP BY date_trunc('day', __ingest_ts)`;

/**
 * A person's recordings: each block's key, and the days its rows arrived;
 * a statement a run of their ids, a page of blocks at a time. `complete`
 * where every page was read, which the allowance can stop first.
 */
async function recordingBlocks(
	ids: readonly string[],
	engine: QueryEngine,
	allowance: Allowance,
	arrivedBy?: number,
): Promise<{ keys: string[]; days: number[]; rows: number; complete: boolean }> {
	const keys: string[] = [];
	const days = new Set<number>();
	let seen = 0;
	const found = (complete: boolean) => ({
		keys,
		days: [...days].sort((a, b) => a - b),
		rows: seen,
		complete,
	});
	for (const run of statementRuns(ids, (r) => blocksQuery(r, LONGEST_KEY, arrivedBy))) {
		let after: string | null = null;
		for (;;) {
			if (!allowance.take(1)) return found(false);
			const { rows } = await engine.run({
				sql: blocksQuery(run, after, arrivedBy),
				reads: ["block_key", "__ingest_ts"],
				tables: [],
				source: "raw",
			});
			for (const row of rows) {
				keys.push(String(row.block_key));
				seen += Number(row.n ?? 0);
				for (let day = epochDay(row.first); day <= epochDay(row.last); day++) days.add(day);
			}
			if (rows.length < BLOCKS_PAGE) break;
			after = keys[keys.length - 1] as string;
		}
	}
	return found(true);
}

export interface ErasedRecordings {
	blocks_deleted: number;
	hidden: Hidden;
	/**
	 * Their console lines, hidden by `person_id` wherever they are still
	 * seen; left out where the deployment has no `console_logs` table.
	 */
	console_logs?: Hidden;
}

/**
 * Erases a person's recordings: every block recorded under these person ids
 * deleted, then their rows hidden, by `person_id`, in the days they arrived,
 * then their console lines, in the days R2 SQL still sees them. In that
 * order, and on their own rather than with the other tables: a failure part
 * way leaves the rows to be found again, by the second hiding, and nothing
 * hides a row whose block is still in R2 — so where the allowance stops the
 * search for blocks before the last, nothing is done, for the next look.
 *
 * With `arrivedBy`, what the erasure reaches: the blocks that arrived by it
 * alone, and their rows and lines hidden by those blocks' keys, not by the
 * person's id, which would hide what the same visitor, back since as a new
 * person, recorded on the same days.
 */
export async function eraseRecordings(
	personIds: readonly string[],
	deps: HideDeps & { deleteBlocks(keys: string[]): Promise<void> },
	allowance: Allowance = new Allowance(HIDING_SUBREQUESTS),
	arrivedBy?: number,
): Promise<ErasedRecordings> {
	const ids = [...new Set(personIds.map((id) => id.toLowerCase()))].sort();
	if (ids.length === 0 || !ids.every((id) => UUID.test(id)))
		throw new Error("hide: person ids must be UUIDs");
	const { keys, days, rows, complete } = await recordingBlocks(
		ids,
		deps.engine,
		allowance,
		arrivedBy,
	);
	const later = (why: string): ErasedRecordings => ({
		blocks_deleted: 0,
		hidden: { error: why },
		console_logs: { error: why },
	});
	// Every block found, or nothing done: the next look starts over.
	if (!complete)
		return later(
			"their blocks not all found: past what this invocation spends; the next look does it",
		);
	if (keys.length > 0) {
		if (!allowance.take(Math.ceil(keys.length / BLOCKS_A_DELETE)))
			return later("not deleted: past what this invocation spends; the next look does it");
		await deps.deleteBlocks(keys);
	}
	if (arrivedBy !== undefined) {
		const nothing: Hidden = { rows: 0, partitions: 0, delete_files: 0 };
		const blocks = { ids: keys, keys: [] };
		const byBlock = (table: string): Target => ({
			table,
			columns: [{ column: "block_key", by: "ids" }],
		});
		const hidden =
			keys.length === 0
				? nothing
				: await hideIn(
						byBlock(RECORDINGS_TABLE),
						days.map((day) => ({ day, n: 0 })),
						blocks,
						deps,
						allowance,
					);
		const console_logs = await hideLines(async () => {
			if (keys.length === 0) return nothing;
			const found: Found = [];
			for (const run of statementRuns(keys.map(literal), linesOfBlocks)) {
				if (!allowance.take(1))
					return { error: "not looked for: past what this invocation spends" };
				const answer = await deps.engine.run({
					sql: linesOfBlocks(run),
					reads: ["__ingest_ts"],
					tables: [],
					source: "raw",
				});
				for (const row of answer.rows)
					found.push({ day: epochDay(row.day), n: Number(row.n ?? 0) });
			}
			return hideIn(byBlock(CONSOLE_LOGS_TABLE), found, blocks, deps, allowance);
		});
		return {
			blocks_deleted: keys.length,
			hidden: "rows" in hidden ? { ...hidden, rows } : hidden,
			...(console_logs ? { console_logs } : {}),
		};
	}
	const values = { ids, keys: [] };
	const hidden = await hideIn(
		{ table: RECORDINGS_TABLE, columns: [{ column: "person_id", by: "ids" }] },
		days.map((day) => ({ day, n: 0 })),
		values,
		deps,
		allowance,
	);
	const lines: Target = {
		table: CONSOLE_LOGS_TABLE,
		columns: [{ column: "person_id", by: "ids" }],
	};
	const console_logs = await hideLines(async () => {
		const found: Found = [];
		for (const run of statementRuns(ids, (r) => asking([lines], valuesOf(r)))) {
			if (!allowance.take(1)) return { error: "not looked for: past what this invocation spends" };
			found.push(...((await ask([lines], valuesOf(run), deps.engine)).get(lines.table) ?? []));
		}
		return hideIn(lines, found, values, deps, allowance);
	});
	return {
		blocks_deleted: keys.length,
		hidden: "rows" in hidden ? { ...hidden, rows } : hidden,
		...(console_logs ? { console_logs } : {}),
	};
}
