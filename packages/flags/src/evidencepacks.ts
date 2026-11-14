/**
 * An opportunity's evidence, kept (API.md §5.56, the internal plan's
 * D1): each item an evidence pack held, under its content-addressed id
 * (`ev:<kind>:<hash>` of its kind, page, window and numbers), as it was
 * computed, so an id a slot variant cites (`propose_variant`'s
 * `evidence_ids`, B3) can be read again later, its facts as of then: the
 * proposal's check of its cites, and the approval's evidence (B6), read them.
 *
 * Kept by the project's flags object, beside the slots' checks that cite
 * them: 90 days since an item was last computed, and at most 20,000 items,
 * the least recently computed let go first. An item computed again keeps
 * what it said first; its id says the same facts anyway.
 */

/** An evidence item as kept. */
export interface EvidenceRecord {
	/** `ev:<kind>:<16 hex>`: what it is, and a hash of what it says. */
	id: string;
	kind: string;
	/** The page it is of, its path; null for one of the project's. */
	page: string | null;
	/** The item as answered: its numbers, window and hint. */
	facts: Record<string, unknown>;
	/** When it was first computed, epoch ms. */
	at: number;
	/** When it was last computed. */
	seen: number;
}

export type EvidenceOp =
	/** Keeps each, or notes it computed again: what it said first is kept. */
	| { op: "put"; records: EvidenceRecord[] }
	/** Those of these ids kept, in the order asked; one not kept left out. */
	| { op: "get"; ids: string[] };

export type EvidenceAnswer = EvidenceRecord[];

/** How long an item is kept after it was last computed. */
export const EVIDENCE_KEPT_MS = 90 * 86_400_000;
/** The most items kept: past it, the least recently computed are let go. */
export const EVIDENCE_KEPT_MOST = 20_000;
/** The most ids one read asks for. */
export const EVIDENCE_READ_MOST = 100;

/** An evidence id: `ev:`, its kind, and 16 hex digits. */
export const EVIDENCE_ID = /^ev:[a-z_]{1,40}:[0-9a-f]{16}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS evidence_items (
	id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	seen INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS evidence_items_seen ON evidence_items (seen);
`;

/** The ids worth asking for: well formed, each once, at most `EVIDENCE_READ_MOST`. */
function asked(ids: readonly string[]): string[] {
	return [...new Set(ids.filter((id) => EVIDENCE_ID.test(id)))].slice(0, EVIDENCE_READ_MOST);
}

/** Answers one ask of the evidence kept, from rows kept in SQLite. */
export function sqlEvidence(sql: SqlStorage): (op: EvidenceOp) => EvidenceAnswer {
	sql.exec(SCHEMA);
	return (op) => {
		if (op.op === "get") {
			const found: EvidenceRecord[] = [];
			for (const id of asked(op.ids)) {
				const row = sql
					.exec<{ doc: string; seen: number }>(
						"SELECT doc, seen FROM evidence_items WHERE id = ?",
						id,
					)
					.toArray()[0];
				if (row) found.push({ ...(JSON.parse(row.doc) as EvidenceRecord), seen: row.seen });
			}
			return found;
		}
		let latest = 0;
		for (const record of op.records) {
			if (!EVIDENCE_ID.test(record.id)) continue;
			latest = Math.max(latest, record.seen);
			sql.exec(
				"INSERT INTO evidence_items (id, at, seen, doc) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET seen = max(seen, excluded.seen)",
				record.id,
				record.at,
				record.seen,
				JSON.stringify(record),
			);
		}
		if (latest > 0) {
			sql.exec("DELETE FROM evidence_items WHERE seen < ?", latest - EVIDENCE_KEPT_MS);
			sql.exec(
				"DELETE FROM evidence_items WHERE id IN (SELECT id FROM evidence_items ORDER BY seen DESC, id LIMIT -1 OFFSET ?)",
				EVIDENCE_KEPT_MOST,
			);
		}
		return [];
	};
}

/** The same, in memory. */
export function memoryEvidence(most = EVIDENCE_KEPT_MOST): (op: EvidenceOp) => EvidenceAnswer {
	const kept = new Map<string, EvidenceRecord>();
	return (op) => {
		if (op.op === "get") {
			return asked(op.ids).flatMap((id) => {
				const found = kept.get(id);
				return found ? [structuredClone(found)] : [];
			});
		}
		let latest = 0;
		for (const record of op.records) {
			if (!EVIDENCE_ID.test(record.id)) continue;
			latest = Math.max(latest, record.seen);
			const before = kept.get(record.id);
			kept.set(
				record.id,
				before ? { ...before, seen: Math.max(before.seen, record.seen) } : structuredClone(record),
			);
		}
		if (latest > 0) {
			for (const [id, one] of kept) if (one.seen < latest - EVIDENCE_KEPT_MS) kept.delete(id);
			const order = [...kept.values()].sort(
				(a, b) => b.seen - a.seen || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
			);
			for (const one of order.slice(most)) kept.delete(one.id);
		}
		return [];
	};
}
