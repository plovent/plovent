/**
 * Many persons to an object: a pool's SQLite, each table keyed by `cell`, the
 * name a person's object had when it had one of its own (its person id).
 *
 * A person on an object of its own kept a database of its own, and SQLite
 * gives every table and every index at least a page: about 40.5 KB a person
 * however little it held (122 GB for the ingest lab's ~3.0M). Here a person
 * costs about its rows. `PersonRecord` (core.ts) runs over a cell as it ran
 * over an object, through the same `PersonStorage`.
 *
 * A pool belongs to one project, so its rows carry no project; the one row
 * that says which it is is `pool_meta`'s. Tables are made on the pool's first
 * write, never on a read: an object only ever read keeps nothing, as before.
 */
import { type PersonOverride, personKeyFor, type TallyState } from "@plovent/schema";
import type { HomeRow, PersonRow, PersonStorage } from "./core.ts";

export const POOL_SCHEMA = `
	CREATE TABLE IF NOT EXISTS pool_meta (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		project_id TEXT    NOT NULL
	);
	CREATE TABLE IF NOT EXISTS home (
		cell              TEXT    PRIMARY KEY,
		distinct_id       TEXT    NOT NULL,
		person_id         TEXT    NOT NULL,
		version           INTEGER NOT NULL,
		delivered_version INTEGER
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS person (
		cell              TEXT    PRIMARY KEY,
		properties        TEXT    NOT NULL,
		is_identified     INTEGER NOT NULL,
		created_at        INTEGER NOT NULL,
		last_seen_at      INTEGER,
		version           INTEGER NOT NULL,
		merged_into       TEXT,
		delivered_version INTEGER
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS person_distinct_id (
		cell        TEXT NOT NULL,
		distinct_id TEXT NOT NULL,
		PRIMARY KEY (cell, distinct_id)
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS absorbed (
		cell             TEXT NOT NULL,
		source_person_id TEXT NOT NULL,
		PRIMARY KEY (cell, source_person_id)
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS static_cohort (
		cell      TEXT    NOT NULL,
		cohort_id INTEGER NOT NULL,
		PRIMARY KEY (cell, cohort_id)
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS tallies (
		cell   TEXT NOT NULL,
		key    TEXT NOT NULL,
		states TEXT NOT NULL,
		PRIMARY KEY (cell, key)
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS override_outbox (
		seq            INTEGER PRIMARY KEY AUTOINCREMENT,
		cell           TEXT    NOT NULL,
		distinct_id    TEXT    NOT NULL,
		from_person_id TEXT    NOT NULL,
		person_id      TEXT    NOT NULL,
		version        INTEGER NOT NULL,
		created_at     INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS override_outbox_cell ON override_outbox (cell, seq);
`;

/** What a person version or a home not yet delivered is. */
const PERSON_PENDING =
	"delivered_version IS NULL OR delivered_version < version + (merged_into IS NOT NULL)";
const HOME_PENDING = "delivered_version IS NULL OR delivered_version < version";

/**
 * The persons and homes a pool has yet to deliver, found without reading
 * every row. A query uses one only where its WHERE says the same, word for
 * word: `PoolOutbox` reads them with these conditions.
 */
export const POOL_PENDING_SCHEMA = `
	CREATE INDEX IF NOT EXISTS person_pending ON person (cell)
		WHERE ${PERSON_PENDING};
	CREATE INDEX IF NOT EXISTS home_pending ON home (cell)
		WHERE ${HOME_PENDING};
`;

/** Whether a pool has made its tables: once true, true for the object's life. */
export class PoolTables {
	private made: boolean | null = null;
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	has(): boolean {
		this.made ??=
			this.sql
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pool_meta'")
				.toArray().length > 0;
		return this.made;
	}

	ensure(projectId: string): void {
		if (this.has()) return;
		this.sql.exec(POOL_SCHEMA);
		this.sql.exec(POOL_PENDING_SCHEMA);
		this.sql.exec("INSERT OR IGNORE INTO pool_meta (id, project_id) VALUES (1, ?)", projectId);
		this.made = true;
	}

	/** After the pool was wiped whole. */
	forget(): void {
		this.made = null;
	}
}

/** One person's cell in a pool, as `PersonRecord` reads and writes it. */
export class CellStorage implements PersonStorage {
	private readonly sql: SqlStorage;
	private readonly cell: string;
	private readonly projectId: string;
	private readonly tables: PoolTables;

	constructor(sql: SqlStorage, cell: string, projectId: string, tables: PoolTables) {
		this.sql = sql;
		this.cell = cell;
		this.projectId = projectId;
		this.tables = tables;
	}

	readHome(): HomeRow | null {
		if (!this.tables.has()) return null;
		const row = this.sql
			.exec<{ distinct_id: string; person_id: string; version: number }>(
				"SELECT distinct_id, person_id, version FROM home WHERE cell = ?",
				this.cell,
			)
			.toArray()[0];
		return row ? { project_id: this.projectId, ...row } : null;
	}

	writeHome(row: HomeRow): void {
		this.write();
		this.sql.exec(
			`INSERT INTO home (cell, distinct_id, person_id, version) VALUES (?, ?, ?, ?)
			 ON CONFLICT (cell) DO UPDATE SET distinct_id = excluded.distinct_id,
			   person_id = excluded.person_id, version = excluded.version`,
			this.cell,
			row.distinct_id,
			row.person_id,
			row.version,
		);
	}

	readPerson(): PersonRow | null {
		if (!this.tables.has()) return null;
		const row = this.sql
			.exec<{
				properties: string;
				is_identified: number;
				created_at: number;
				last_seen_at: number | null;
				version: number;
				merged_into: string | null;
			}>(
				`SELECT properties, is_identified, created_at, last_seen_at, version, merged_into
				 FROM person WHERE cell = ?`,
				this.cell,
			)
			.toArray()[0];
		if (!row) return null;
		return {
			project_id: this.projectId,
			properties_json: row.properties,
			is_identified: row.is_identified === 1,
			created_at: row.created_at,
			last_seen_at: row.last_seen_at,
			version: row.version,
			merged_into: row.merged_into,
		};
	}

	writePerson(row: PersonRow): void {
		this.write();
		this.sql.exec(
			`INSERT INTO person
			   (cell, properties, is_identified, created_at, last_seen_at, version, merged_into)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (cell) DO UPDATE SET properties = excluded.properties,
			   is_identified = excluded.is_identified, created_at = excluded.created_at,
			   last_seen_at = excluded.last_seen_at, version = excluded.version,
			   merged_into = excluded.merged_into`,
			this.cell,
			row.properties_json,
			row.is_identified ? 1 : 0,
			row.created_at,
			row.last_seen_at,
			row.version,
			row.merged_into,
		);
	}

	distinctIds(): string[] {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{ distinct_id: string }>(
				"SELECT distinct_id FROM person_distinct_id WHERE cell = ? ORDER BY distinct_id",
				this.cell,
			)
			.toArray()
			.map((row) => row.distinct_id);
	}

	addDistinctIds(ids: string[]): void {
		this.write();
		for (const id of ids) {
			this.sql.exec(
				"INSERT OR IGNORE INTO person_distinct_id (cell, distinct_id) VALUES (?, ?)",
				this.cell,
				id,
			);
		}
	}

	hasAbsorbed(sourcePersonId: string): boolean {
		if (!this.tables.has()) return false;
		return (
			this.sql
				.exec(
					"SELECT 1 FROM absorbed WHERE cell = ? AND source_person_id = ?",
					this.cell,
					sourcePersonId,
				)
				.toArray().length > 0
		);
	}

	markAbsorbed(sourcePersonId: string): void {
		this.write();
		this.sql.exec(
			"INSERT OR IGNORE INTO absorbed (cell, source_person_id) VALUES (?, ?)",
			this.cell,
			sourcePersonId,
		);
	}

	addOverride(override: PersonOverride): void {
		this.write();
		this.sql.exec(
			`INSERT INTO override_outbox (cell, distinct_id, from_person_id, person_id, version, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			this.cell,
			override.distinct_id,
			override.from_person_id,
			override.person_id,
			override.version,
			override.created_at,
		);
	}

	pendingOverrides(limit: number): PersonOverride[] {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{
				distinct_id: string;
				from_person_id: string;
				person_id: string;
				version: number;
				created_at: number;
			}>(
				`SELECT distinct_id, from_person_id, person_id, version, created_at
				 FROM override_outbox WHERE cell = ? ORDER BY seq LIMIT ?`,
				this.cell,
				limit,
			)
			.toArray()
			.map((row) => ({
				project_id: this.projectId,
				...row,
				from_person_key: personKeyFor(row.from_person_id),
				person_key: personKeyFor(row.person_id),
			}));
	}

	removeOverrides(overrides: PersonOverride[]): void {
		if (!this.tables.has()) return;
		for (const o of overrides) {
			this.sql.exec(
				`DELETE FROM override_outbox
				 WHERE cell = ? AND distinct_id = ? AND version = ? AND person_id = ?`,
				this.cell,
				o.distinct_id,
				o.version,
				o.person_id,
			);
		}
	}

	staticCohorts(): number[] {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{ cohort_id: number }>(
				"SELECT cohort_id FROM static_cohort WHERE cell = ? ORDER BY cohort_id",
				this.cell,
			)
			.toArray()
			.map((row) => row.cohort_id);
	}

	joinCohorts(ids: number[]): void {
		if (ids.length === 0) return;
		this.write();
		for (const id of ids) {
			this.sql.exec(
				"INSERT OR IGNORE INTO static_cohort (cell, cohort_id) VALUES (?, ?)",
				this.cell,
				id,
			);
		}
	}

	leaveCohort(id: number): void {
		if (!this.tables.has()) return;
		this.sql.exec("DELETE FROM static_cohort WHERE cell = ? AND cohort_id = ?", this.cell, id);
	}

	tallies(): Record<string, TallyState[]> {
		if (!this.tables.has()) return {};
		const out: Record<string, TallyState[]> = {};
		for (const row of this.sql.exec<{ key: string; states: string }>(
			"SELECT key, states FROM tallies WHERE cell = ? ORDER BY key",
			this.cell,
		)) {
			out[row.key] = JSON.parse(row.states) as TallyState[];
		}
		return out;
	}

	writeTally(key: string, states: TallyState[]): void {
		this.write();
		this.sql.exec(
			`INSERT INTO tallies (cell, key, states) VALUES (?, ?, ?)
			 ON CONFLICT (cell, key) DO UPDATE SET states = excluded.states`,
			this.cell,
			key,
			JSON.stringify(states),
		);
	}

	personDelivered(): number | null {
		if (!this.tables.has()) return null;
		const row = this.sql
			.exec<{ delivered_version: number | null }>(
				"SELECT delivered_version FROM person WHERE cell = ?",
				this.cell,
			)
			.toArray()[0];
		return row?.delivered_version ?? null;
	}

	markPersonDelivered(version: number): void {
		if (!this.tables.has()) return;
		this.sql.exec(
			"UPDATE person SET delivered_version = MAX(COALESCE(delivered_version, -1), ?) WHERE cell = ?",
			version,
			this.cell,
		);
	}

	homeDelivered(): number | null {
		if (!this.tables.has()) return null;
		const row = this.sql
			.exec<{ delivered_version: number | null }>(
				"SELECT delivered_version FROM home WHERE cell = ?",
				this.cell,
			)
			.toArray()[0];
		return row?.delivered_version ?? null;
	}

	markHomeDelivered(version: number): void {
		if (!this.tables.has()) return;
		this.sql.exec(
			"UPDATE home SET delivered_version = MAX(COALESCE(delivered_version, -1), ?) WHERE cell = ?",
			version,
			this.cell,
		);
	}

	private write(): void {
		this.tables.ensure(this.projectId);
	}
}

/** Every table that holds a cell's rows, for erasure. */
const CELL_TABLES = [
	"home",
	"person",
	"person_distinct_id",
	"absorbed",
	"static_cohort",
	"tallies",
	"override_outbox",
] as const;

/** A pool's outbox across its cells, and a cell forgotten whole. */
export class PoolOutbox {
	private readonly sql: SqlStorage;
	private readonly projectId: string;
	private readonly tables: PoolTables;

	constructor(sql: SqlStorage, projectId: string, tables: PoolTables) {
		this.sql = sql;
		this.projectId = projectId;
		this.tables = tables;
	}

	/** Overrides waiting, oldest first, whichever cells wrote them; `seq` to mark them delivered by. */
	overrides(limit: number): Array<{ seq: number; override: PersonOverride }> {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{
				seq: number;
				distinct_id: string;
				from_person_id: string;
				person_id: string;
				version: number;
				created_at: number;
			}>(
				`SELECT seq, distinct_id, from_person_id, person_id, version, created_at
				 FROM override_outbox ORDER BY seq LIMIT ?`,
				limit,
			)
			.toArray()
			.map(({ seq, ...row }) => ({
				seq,
				override: {
					project_id: this.projectId,
					...row,
					from_person_key: personKeyFor(row.from_person_id),
					person_key: personKeyFor(row.person_id),
				},
			}));
	}

	/** Overrides up to `seq` delivered. Later ones have higher numbers, so none written since goes. */
	overridesDelivered(seq: number): void {
		if (!this.tables.has()) return;
		this.sql.exec("DELETE FROM override_outbox WHERE seq <= ?", seq);
	}

	/** Cells whose person has a version the `persons` table has not had. */
	persons(limit: number): string[] {
		return this.cells("person", PERSON_PENDING, limit);
	}

	/** Cells whose home has a version the `person_distinct_ids` table has not had. */
	homes(limit: number): string[] {
		return this.cells("home", HOME_PENDING, limit);
	}

	/** Whether anything waits to be delivered, in any cell. */
	pending(): boolean {
		if (!this.tables.has()) return false;
		return (
			this.sql.exec("SELECT 1 FROM override_outbox LIMIT 1").toArray().length > 0 ||
			this.persons(1).length > 0 ||
			this.homes(1).length > 0
		);
	}

	/** Forgets every row of a cell, its outbox's included; its neighbours keep theirs. */
	erase(cell: string): void {
		if (!this.tables.has()) return;
		for (const table of CELL_TABLES) this.sql.exec(`DELETE FROM ${table} WHERE cell = ?`, cell);
	}

	private cells(table: "person" | "home", pending: string, limit: number): string[] {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{ cell: string }>(`SELECT cell FROM ${table} WHERE ${pending} LIMIT ?`, limit)
			.toArray()
			.map((row) => row.cell);
	}
}
