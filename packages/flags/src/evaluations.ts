/**
 * AI evaluations' documents (API.md §5.43), kept in the project's flags
 * object beside its hog functions: the evaluations themselves, their
 * folders, the project's provider keys (each sealed), its evaluation
 * settings, backfills and scorers. `@plovent/evaluations` checks and
 * compiles each; this keeps them, as documents of a kind, and answers the
 * three things only the object can do at once:
 *
 * - **A stale write is refused**: `ifUpdatedAt`, the `updated_at` the
 *   caller read, against the one kept (409).
 * - **A unique key stays unique**: a folder's name, in lower case, among
 *   the folders (409).
 * - **The daily cap is counted** where every location's runs meet: each
 *   project's judged runs a UTC day, admitted up to the cap.
 * - **A document fits its row**: an evaluation's fields, changed by many
 *   writes and kept compiled beside their source, within what one row holds
 *   (`rowlimit.ts`, 400).
 *
 * The enabled evaluations, the provider keys and the active key travel in
 * the definitions copy ingest reads (`definitions.ts`), so a change to one
 * of those moves the revision.
 */

import { rowProblem } from "./rowlimit.ts";

/** What is kept, by kind. */
export const EVALUATION_DOC_KINDS = [
	"evaluation",
	"evaluation_directory",
	"llm_provider_key",
	"evaluation_config",
	"evaluation_backfill",
	"score_definition",
	"score_definition_version",
] as const;
export type EvaluationDocKind = (typeof EVALUATION_DOC_KINDS)[number];

/** The kinds the definitions copy carries: a change to one moves the revision. */
export const COPIED_EVALUATION_KINDS: ReadonlySet<EvaluationDocKind> = new Set([
	"evaluation",
	"llm_provider_key",
	"evaluation_config",
]);

/** A document as kept: an id, when it last changed, and the rest as the kind's module writes it. */
export interface EvaluationDoc {
	id: string;
	/** Epoch ms. */
	updated_at: number;
	[field: string]: unknown;
}

export interface EvaluationDocWrite {
	/** The `updated_at` the caller read: refused (409) where the one kept changed after it. */
	ifUpdatedAt?: number;
	/** A key no other document of the kind may hold: a folder's name, in lower case. */
	unique?: string | null;
}

export type EvaluationDocWritten =
	| { doc: EvaluationDoc }
	| { refused: { status: 409; detail: string } | EvaluationDocTooLarge };

/** A document that would pass what one row holds: `attr` its largest field. */
export interface EvaluationDocTooLarge {
	status: 400;
	detail: string;
	attr: string;
}

/** What a refusal calls each kind's document. */
const DOC_NAMES: Record<EvaluationDocKind, string> = {
	evaluation: "An evaluation",
	evaluation_directory: "A folder",
	llm_provider_key: "A provider key",
	evaluation_config: "The evaluation settings",
	evaluation_backfill: "A backfill",
	score_definition: "A scorer",
	score_definition_version: "A scorer's version",
};

/** A document's row as `writeEvaluationDoc` would write it, past what one row holds. */
function docTooLarge(
	kind: EvaluationDocKind,
	doc: EvaluationDoc,
	unique: string | null,
): EvaluationDocTooLarge | null {
	const problem = rowProblem(
		DOC_NAMES[kind],
		[kind, doc.id, JSON.stringify(doc), doc.updated_at, unique],
		doc,
	);
	return problem && { status: 400, ...problem };
}

/** What the definitions copy carries of a project's evaluations. */
export interface ListedEvaluations {
	/** Enabled, not deleted. */
	evaluations: EvaluationDoc[];
	/** Every provider key, its config sealed. */
	keys: EvaluationDoc[];
	/** The project's settings, its active key; null before any were kept. */
	config: EvaluationDoc | null;
}

export const STALE_EVALUATION_DOC =
	"This was changed since you loaded it. Reload it and apply your changes again.";

export const TAKEN_EVALUATION_DOC = "That name is already taken.";

/** The tables, made where they are not: run once per object before the first read. */
export const EVALUATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS evaluation_docs (
	kind TEXT NOT NULL,
	id TEXT NOT NULL,
	doc TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	unique_key TEXT,
	PRIMARY KEY (kind, id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS evaluation_docs_unique
	ON evaluation_docs (kind, unique_key) WHERE unique_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS evaluation_daily_runs (
	day TEXT PRIMARY KEY,
	runs INTEGER NOT NULL,
	capped INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
`;

/** The SQL these read and write with: a Durable Object's, or `node:sqlite` in tests. */
export interface EvaluationSql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

const made = new WeakSet<object>();

/** The tables made, once per SQL handle. */
export function evaluationTables<S extends EvaluationSql>(sql: S): S {
	if (!made.has(sql)) {
		sql.exec(EVALUATION_SCHEMA);
		made.add(sql);
	}
	return sql;
}

interface DocRow {
	doc: string;
	updated_at: number;
	[column: string]: SqlStorageValue;
}

const parse = (row: DocRow) => JSON.parse(row.doc) as EvaluationDoc;

export function readEvaluationDocs(sql: EvaluationSql, kind: EvaluationDocKind): EvaluationDoc[] {
	return sql
		.exec<DocRow>(
			"SELECT doc, updated_at FROM evaluation_docs WHERE kind = ? ORDER BY updated_at DESC, id",
			kind,
		)
		.toArray()
		.map(parse);
}

export function readEvaluationDoc(
	sql: EvaluationSql,
	kind: EvaluationDocKind,
	id: string,
): EvaluationDoc | null {
	const row = sql
		.exec<DocRow>("SELECT doc, updated_at FROM evaluation_docs WHERE kind = ? AND id = ?", kind, id)
		.toArray()[0];
	return row ? parse(row) : null;
}

/** Keeps a document, new or changed, unless it is stale or its unique key is another's. */
export function writeEvaluationDoc(
	sql: EvaluationSql,
	kind: EvaluationDocKind,
	doc: EvaluationDoc,
	write: EvaluationDocWrite = {},
): EvaluationDocWritten {
	const kept = sql
		.exec<{ updated_at: number }>(
			"SELECT updated_at FROM evaluation_docs WHERE kind = ? AND id = ?",
			kind,
			doc.id,
		)
		.toArray()[0];
	if (write.ifUpdatedAt !== undefined && kept && kept.updated_at > write.ifUpdatedAt)
		return { refused: { status: 409, detail: STALE_EVALUATION_DOC } };
	const unique = write.unique ?? null;
	if (unique !== null) {
		const holder = sql
			.exec<{ id: string }>(
				"SELECT id FROM evaluation_docs WHERE kind = ? AND unique_key = ? AND id != ?",
				kind,
				unique,
				doc.id,
			)
			.toArray()[0];
		if (holder) return { refused: { status: 409, detail: TAKEN_EVALUATION_DOC } };
	}
	const tooLarge = docTooLarge(kind, doc, unique);
	if (tooLarge) return { refused: tooLarge };
	sql.exec(
		`INSERT INTO evaluation_docs (kind, id, doc, updated_at, unique_key) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (kind, id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at,
		 unique_key = excluded.unique_key`,
		kind,
		doc.id,
		JSON.stringify(doc),
		doc.updated_at,
		unique,
	);
	return { doc };
}

/** Whether there was such a document to delete. */
export function deleteEvaluationDoc(
	sql: EvaluationSql,
	kind: EvaluationDocKind,
	id: string,
): boolean {
	const kept = readEvaluationDoc(sql, kind, id) !== null;
	if (kept) sql.exec("DELETE FROM evaluation_docs WHERE kind = ? AND id = ?", kind, id);
	return kept;
}

/** A project's judged runs on one UTC day: those admitted, and those the cap turned away. */
export interface DailyRuns {
	/** How many of those asked for now were admitted. */
	admitted: number;
	/** Admitted on the day, these among them. */
	runs: number;
	/** Turned away on the day, at the cap. */
	capped: number;
}

/**
 * Admits up to `wanted` judged runs on `day` (a UTC date, `YYYY-MM-DD`)
 * under `cap`, counting those admitted and those turned away; with `wanted`
 * 0, the day as it stands. Days before the one asked about are forgotten.
 */
export function admitEvaluationRuns(
	sql: EvaluationSql,
	day: string,
	wanted: number,
	cap: number,
): DailyRuns {
	const kept = sql
		.exec<{ runs: number; capped: number }>(
			"SELECT runs, capped FROM evaluation_daily_runs WHERE day = ?",
			day,
		)
		.toArray()[0] ?? { runs: 0, capped: 0 };
	const admitted = Math.max(0, Math.min(wanted, cap - kept.runs));
	const turnedAway = wanted - admitted;
	if (wanted > 0) {
		sql.exec(
			`INSERT INTO evaluation_daily_runs (day, runs, capped) VALUES (?, ?, ?)
			 ON CONFLICT (day) DO UPDATE SET runs = runs + excluded.runs, capped = capped + excluded.capped`,
			day,
			admitted,
			turnedAway,
		);
	}
	sql.exec("DELETE FROM evaluation_daily_runs WHERE day < ?", day);
	return { admitted, runs: kept.runs + admitted, capped: kept.capped + turnedAway };
}

/** What the definitions copy carries, as read from the object's tables. */
export function listedEvaluations(sql: EvaluationSql): ListedEvaluations {
	return {
		evaluations: readEvaluationDocs(sql, "evaluation").filter(
			(doc) => doc.enabled === true && doc.deleted !== true,
		),
		keys: readEvaluationDocs(sql, "llm_provider_key"),
		config: readEvaluationDoc(sql, "evaluation_config", "config"),
	};
}

/**
 * The same documents in memory, as `MemoryFlagStore` keeps them, for tests
 * that do not need workerd: the same refusals, the same order.
 */
export class MemoryEvaluationDocs {
	private readonly docs = new Map<string, { doc: EvaluationDoc; unique: string | null }>();
	private readonly runs = new Map<string, { runs: number; capped: number }>();

	private static key(kind: EvaluationDocKind, id: string): string {
		return `${kind}\u0000${id}`;
	}

	list(kind: EvaluationDocKind): EvaluationDoc[] {
		return [...this.docs]
			.filter(([key]) => key.startsWith(`${kind}\u0000`))
			.map(([, kept]) => structuredClone(kept.doc))
			.sort((a, b) =>
				a.updated_at === b.updated_at ? (a.id < b.id ? -1 : 1) : b.updated_at - a.updated_at,
			);
	}

	get(kind: EvaluationDocKind, id: string): EvaluationDoc | null {
		const kept = this.docs.get(MemoryEvaluationDocs.key(kind, id));
		return kept ? structuredClone(kept.doc) : null;
	}

	put(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write: EvaluationDocWrite = {},
	): EvaluationDocWritten {
		const key = MemoryEvaluationDocs.key(kind, doc.id);
		const kept = this.docs.get(key);
		if (write.ifUpdatedAt !== undefined && kept && kept.doc.updated_at > write.ifUpdatedAt)
			return { refused: { status: 409, detail: STALE_EVALUATION_DOC } };
		const unique = write.unique ?? null;
		if (unique !== null) {
			for (const [other, held] of this.docs) {
				if (other !== key && other.startsWith(`${kind}\u0000`) && held.unique === unique)
					return { refused: { status: 409, detail: TAKEN_EVALUATION_DOC } };
			}
		}
		const tooLarge = docTooLarge(kind, doc, unique);
		if (tooLarge) return { refused: tooLarge };
		this.docs.set(key, { doc: structuredClone(doc), unique });
		return { doc: structuredClone(doc) };
	}

	delete(kind: EvaluationDocKind, id: string): boolean {
		return this.docs.delete(MemoryEvaluationDocs.key(kind, id));
	}

	admit(day: string, wanted: number, cap: number): DailyRuns {
		const kept = this.runs.get(day) ?? { runs: 0, capped: 0 };
		const admitted = Math.max(0, Math.min(wanted, cap - kept.runs));
		// A Map's iteration survives deleting what it has passed.
		for (const other of this.runs.keys()) if (other < day) this.runs.delete(other);
		const now = { runs: kept.runs + admitted, capped: kept.capped + (wanted - admitted) };
		if (wanted > 0) this.runs.set(day, now);
		return { admitted, ...now };
	}

	listed(): ListedEvaluations {
		return {
			evaluations: this.list("evaluation").filter(
				(doc) => doc.enabled === true && doc.deleted !== true,
			),
			keys: this.list("llm_provider_key"),
			config: this.get("evaluation_config", "config"),
		};
	}
}
