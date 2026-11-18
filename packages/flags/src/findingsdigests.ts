/**
 * A project's findings digests, kept (API.md §5.58, the internal plan
 * plan's D3): each digest the weekly Workflow or a caller computed, as it
 * was computed, so `GET /v0/findings` reads the latest and any before it by
 * id, and a finding an agent acted on can be read again as it said.
 *
 * Kept by the project's flags object, beside the evidence items, the most
 * recent `DIGESTS_KEPT` (two years of weeks), the oldest let go first. A
 * digest computed again under its id (the same window, asked again the same
 * day) replaces it.
 */

/** A digest as kept: its id, when it was computed, and its document. */
export interface DigestRecord {
	/** `dg_<window end, YYYYMMDD>_<by>`: the window it read, and who asked. */
	id: string;
	/** When it was computed, epoch ms. */
	at: number;
	doc: Record<string, unknown>;
}

export type DigestOp =
	/** Keeps it, replacing any of its id. */
	| { op: "put"; record: DigestRecord }
	/** The most recent first, at most `limit`, those computed before `before` where said. */
	| { op: "list"; limit: number; before?: number }
	| { op: "get"; id: string };

export type DigestAnswer = DigestRecord[];

/** The most digests kept. */
export const DIGESTS_KEPT = 104;
/** A digest's id. */
export const DIGEST_ID = /^dg_\d{8}_(weekly|asked)$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS findings_digests (
	id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_digests_at ON findings_digests (at);
`;

const most = (limit: number) => Math.max(1, Math.min(DIGESTS_KEPT, Math.floor(limit)));

/** Answers one ask of the digests kept, from rows kept in SQLite. */
export function sqlDigests(sql: SqlStorage): (op: DigestOp) => DigestAnswer {
	sql.exec(SCHEMA);
	const read = (row: { id: string; at: number; doc: string }): DigestRecord => ({
		id: row.id,
		at: row.at,
		doc: JSON.parse(row.doc) as Record<string, unknown>,
	});
	return (op) => {
		if (op.op === "get") {
			if (!DIGEST_ID.test(op.id)) return [];
			return sql
				.exec<{ id: string; at: number; doc: string }>(
					"SELECT id, at, doc FROM findings_digests WHERE id = ?",
					op.id,
				)
				.toArray()
				.map(read);
		}
		if (op.op === "list") {
			return sql
				.exec<{ id: string; at: number; doc: string }>(
					"SELECT id, at, doc FROM findings_digests WHERE at < ? ORDER BY at DESC, id DESC LIMIT ?",
					op.before ?? Number.MAX_SAFE_INTEGER,
					most(op.limit),
				)
				.toArray()
				.map(read);
		}
		if (!DIGEST_ID.test(op.record.id)) return [];
		sql.exec(
			"INSERT INTO findings_digests (id, at, doc) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at, doc = excluded.doc",
			op.record.id,
			op.record.at,
			JSON.stringify(op.record.doc),
		);
		sql.exec(
			"DELETE FROM findings_digests WHERE id IN (SELECT id FROM findings_digests ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)",
			DIGESTS_KEPT,
		);
		return [];
	};
}

/** The same, in memory. */
export function memoryDigests(kept = DIGESTS_KEPT): (op: DigestOp) => DigestAnswer {
	const rows = new Map<string, DigestRecord>();
	const ordered = () =>
		[...rows.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	return (op) => {
		if (op.op === "get") {
			const found = rows.get(op.id);
			return found ? [structuredClone(found)] : [];
		}
		if (op.op === "list") {
			return ordered()
				.filter((one) => one.at < (op.before ?? Number.MAX_SAFE_INTEGER))
				.slice(0, most(op.limit))
				.map((one) => structuredClone(one));
		}
		if (!DIGEST_ID.test(op.record.id)) return [];
		rows.set(op.record.id, structuredClone(op.record));
		for (const one of ordered().slice(kept)) rows.delete(one.id);
		return [];
	};
}
