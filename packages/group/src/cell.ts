/**
 * Many groups to an object: a pool's SQLite, its one table keyed by `cell`,
 * the group's id (`groupIdFor`).
 *
 * A group on an object of its own kept a database of its own, and SQLite
 * gives the database and every table and index at least a page: 8,192 bytes
 * a group however little it held, and 4.0 rows written for a company's
 * first `$groupidentify` and its delivery. Here a group costs about its row,
 * measured the same way at 265 bytes and 3.0 rows (`cell-size.test.ts`). A
 * pool's own pages, its first, its table's and its pending index's, are
 * 12,288 bytes, so a group alone in its pool keeps a page more than an object
 * of its own did. `GroupRecord` (core.ts) runs over a cell as it ran over an
 * object, through the same `GroupStorage`.
 *
 * A pool belongs to one project, which its name says, so its rows carry no
 * project. The table is made on the pool's first write, never on a read: a
 * pool only ever asked about groups it does not hold keeps nothing, as an
 * object did.
 */
import type { GroupRow, GroupStorage } from "./core.ts";

/** What a group version not yet delivered is. */
const PENDING = "delivered_version < version";

/**
 * The pool's groups, and those it has yet to deliver, found without reading
 * every row. A query uses the partial index only where its WHERE says the
 * same, word for word: `PoolOutbox` reads it with `PENDING`.
 */
export const POOL_SCHEMA = `
	CREATE TABLE IF NOT EXISTS grp (
		cell              TEXT    PRIMARY KEY,
		group_type        TEXT    NOT NULL,
		group_key         TEXT    NOT NULL,
		properties        TEXT    NOT NULL,
		created_at        INTEGER NOT NULL,
		version           INTEGER NOT NULL,
		delivered_version INTEGER NOT NULL
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS grp_pending ON grp (cell) WHERE ${PENDING};
`;

/** Whether a pool has made its table: once true, true for the object's life. */
export class PoolTables {
	private made: boolean | null = null;
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	has(): boolean {
		this.made ??=
			this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'grp'").toArray()
				.length > 0;
		return this.made;
	}

	ensure(): void {
		if (this.has()) return;
		this.sql.exec(POOL_SCHEMA);
		this.made = true;
	}
}

interface CellSqlRow extends Record<string, SqlStorageValue> {
	group_type: string;
	group_key: string;
	properties: string;
	created_at: number;
	version: number;
	delivered_version: number;
}

/** One group's cell in a pool, as `GroupRecord` reads and writes it. */
export class CellStorage implements GroupStorage {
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

	read(): GroupRow | null {
		if (!this.tables.has()) return null;
		const row = this.sql
			.exec<CellSqlRow>(
				`SELECT group_type, group_key, properties, created_at, version, delivered_version
				 FROM grp WHERE cell = ?`,
				this.cell,
			)
			.toArray()[0];
		return row ? { project_id: this.projectId, ...row } : null;
	}

	write(row: GroupRow): void {
		this.tables.ensure();
		this.sql.exec(
			`INSERT INTO grp (cell, group_type, group_key, properties, created_at, version,
			                  delivered_version)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (cell) DO UPDATE SET group_type = excluded.group_type,
			   group_key = excluded.group_key, properties = excluded.properties,
			   created_at = excluded.created_at, version = excluded.version,
			   delivered_version = excluded.delivered_version`,
			this.cell,
			row.group_type,
			row.group_key,
			row.properties,
			row.created_at,
			row.version,
			row.delivered_version,
		);
	}
}

/** A pool's groups waiting for the `groups` stream, whichever cells they are. */
export class PoolOutbox {
	private readonly sql: SqlStorage;
	private readonly tables: PoolTables;

	constructor(sql: SqlStorage, tables: PoolTables) {
		this.sql = sql;
		this.tables = tables;
	}

	/** Cells whose group has a version the `groups` table has not had. */
	cells(limit: number): string[] {
		if (!this.tables.has()) return [];
		return this.sql
			.exec<{ cell: string }>(`SELECT cell FROM grp WHERE ${PENDING} LIMIT ?`, limit)
			.toArray()
			.map((row) => row.cell);
	}
}
