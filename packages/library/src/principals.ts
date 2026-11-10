/**
 * Who the project's principals are (API.md §5.51): each credential that wrote
 * here by its id — a token's `tok_…`, `oauth:<person>` for a person signed in,
 * `admin` — with the label it last wrote with (a person's name, a token's
 * label, `ADMIN_TOKEN`) and when. What the project keeps names its maker by id
 * alone (`created_by`); this is what turns that id back into who it was.
 *
 * The API notes a principal on its writes, a label changed or an hour gone
 * by; and the first time ids are asked for that it does not know, it seeds
 * from the flags object's activity record, which keeps each change's
 * principal, once. Only an id and a label are kept: nothing else of a
 * credential.
 */

import { marks, type Sql, type Transact } from "./sql.ts";

/** A principal, as the directory keeps it. */
export interface Principal {
	id: string;
	label: string;
	/** When it last wrote, or was last seen writing, epoch ms. */
	seen_at: number;
}

/** The ids asked for, as the directory knows them, and whether it was ever seeded from the record. */
export interface PrincipalsFound {
	principals: Principal[];
	seeded: boolean;
}

/** The longest id or label kept: anything longer is no credential's. */
export const PRINCIPAL_MAX_CHARS = 200;
/** The most ids one lookup reads. */
export const PRINCIPALS_PER_LOOKUP = 100;

/**
 * The directory, as the twentieth migration makes it: seeded from the gaps
 * agents reported, which keep their credential's label.
 */
export const PRINCIPAL_TABLES: readonly string[] = [
	`CREATE TABLE principals (
		id TEXT PRIMARY KEY,
		label TEXT NOT NULL,
		seen_at INTEGER NOT NULL
	)`,
	"CREATE TABLE principals_seeded (one INTEGER PRIMARY KEY CHECK (one = 1), at INTEGER NOT NULL)",
	`INSERT INTO principals (id, label, seen_at)
		SELECT credential, label, MAX(at) FROM agent_gaps
		WHERE label IS NOT NULL AND label <> '' AND credential <> ''
		GROUP BY credential`,
];

const fits = (text: string) => text !== "" && text.length <= PRINCIPAL_MAX_CHARS;

export class Principals {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	/**
	 * A principal seen writing at `at`: its label kept, unless one seen later
	 * is already. Safe to run again.
	 */
	note(id: string, label: string, at: number): void {
		if (!fits(id) || !fits(label)) return;
		this.sql.exec(
			`INSERT INTO principals (id, label, seen_at) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET label = excluded.label, seen_at = excluded.seen_at
			 WHERE excluded.seen_at >= principals.seen_at`,
			id,
			label,
			at,
		);
	}

	/** The ids asked for that the directory knows, at most `PRINCIPALS_PER_LOOKUP`. */
	lookup(ids: readonly string[]): PrincipalsFound {
		const asked = [...new Set(ids)].filter(fits).slice(0, PRINCIPALS_PER_LOOKUP);
		const principals = asked.length
			? this.sql
					.exec<{ id: string; label: string; seen_at: number }>(
						`SELECT id, label, seen_at FROM principals WHERE id IN (${marks(asked)})`,
						...asked,
					)
					.toArray()
					.map((row) => ({ id: row.id, label: row.label, seen_at: row.seen_at }))
			: [];
		const seeded =
			this.sql.exec<{ one: number }>("SELECT one FROM principals_seeded").toArray().length > 0;
		return { principals, seeded };
	}

	/**
	 * The record's principals, kept where the directory has none of its own
	 * (what it noted is newer), and the directory marked seeded; then the
	 * ids asked for, as `lookup` reads them.
	 */
	seed(found: readonly Principal[], at: number, ids: readonly string[]): PrincipalsFound {
		this.transact(() => {
			for (const principal of found) {
				if (!fits(principal.id) || !fits(principal.label)) continue;
				this.sql.exec(
					"INSERT INTO principals (id, label, seen_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
					principal.id,
					principal.label,
					principal.seen_at,
				);
			}
			this.sql.exec(
				"INSERT INTO principals_seeded (one, at) VALUES (1, ?) ON CONFLICT (one) DO NOTHING",
				at,
			);
		});
		return this.lookup(ids);
	}
}
