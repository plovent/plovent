/**
 * AI evaluations' documents in the flags object (API.md §5.43): kept by
 * kind, a stale write and a taken name refused, the daily cap counted, and
 * what the definitions copy carries. Each rule is held on the object's SQL
 * (here `node:sqlite`) and on the memory store tests use, which must agree.
 */

import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { objectDatabase } from "../../destinations/src/sql.fixture.ts";
import {
	admitEvaluationRuns,
	deleteEvaluationDoc,
	type EvaluationDoc,
	type EvaluationDocKind,
	type EvaluationDocWrite,
	type EvaluationDocWritten,
	type EvaluationSql,
	evaluationTables,
	listedEvaluations,
	MemoryEvaluationDocs,
	readEvaluationDoc,
	readEvaluationDocs,
	STALE_EVALUATION_DOC,
	TAKEN_EVALUATION_DOC,
	writeEvaluationDoc,
} from "./evaluations.ts";

function nodeSql(): EvaluationSql {
	const db = objectDatabase();
	return {
		exec<T>(query: string, ...bindings: unknown[]) {
			const values = bindings as SQLInputValue[];
			if (/^\s*(SELECT|WITH)\b/i.test(query)) {
				const rows = db.prepare(query).all(...values) as T[];
				return { toArray: () => rows };
			}
			if (values.length === 0) db.exec(query);
			else db.prepare(query).run(...values);
			return { toArray: () => [] as T[] };
		},
	} as EvaluationSql;
}

interface Docs {
	list(kind: EvaluationDocKind): EvaluationDoc[];
	get(kind: EvaluationDocKind, id: string): EvaluationDoc | null;
	put(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	): EvaluationDocWritten;
	delete(kind: EvaluationDocKind, id: string): boolean;
	admit(day: string, wanted: number, cap: number): ReturnType<MemoryEvaluationDocs["admit"]>;
	listed(): ReturnType<MemoryEvaluationDocs["listed"]>;
}

function sqlDocs(): Docs {
	const sql = evaluationTables(nodeSql());
	return {
		list: (kind) => readEvaluationDocs(sql, kind),
		get: (kind, id) => readEvaluationDoc(sql, kind, id),
		put: (kind, doc, write) => writeEvaluationDoc(sql, kind, doc, write),
		delete: (kind, id) => deleteEvaluationDoc(sql, kind, id),
		admit: (day, wanted, cap) => admitEvaluationRuns(sql, day, wanted, cap),
		listed: () => listedEvaluations(sql),
	};
}

describe.each([
	["the object's SQL", sqlDocs],
	["memory", () => new MemoryEvaluationDocs() as Docs],
])("Plovent: evaluation documents, on %s", (_name, make) => {
	it("keeps documents by kind, the newest change first", () => {
		const docs = make();
		docs.put("evaluation", { id: "a", updated_at: 1, name: "A" });
		docs.put("evaluation", { id: "b", updated_at: 2, name: "B" });
		docs.put("evaluation_directory", { id: "a", updated_at: 3, name: "Folder" });
		expect(docs.list("evaluation").map((doc) => doc.id)).toEqual(["b", "a"]);
		expect(docs.get("evaluation_directory", "a")?.name).toBe("Folder");
		expect(docs.get("evaluation", "missing")).toBeNull();
	});

	it("refuses a write older than what is kept", () => {
		const docs = make();
		docs.put("evaluation", { id: "a", updated_at: 10, name: "A" });
		expect(
			docs.put("evaluation", { id: "a", updated_at: 11, name: "B" }, { ifUpdatedAt: 9 }),
		).toEqual({ refused: { status: 409, detail: STALE_EVALUATION_DOC } });
		expect(docs.get("evaluation", "a")?.name).toBe("A");
		expect(
			"doc" in docs.put("evaluation", { id: "a", updated_at: 12, name: "C" }, { ifUpdatedAt: 10 }),
		).toBe(true);
	});

	it("keeps a unique key to one document of the kind, its own rewrite allowed", () => {
		const docs = make();
		docs.put(
			"evaluation_directory",
			{ id: "a", updated_at: 1, name: "Folder" },
			{ unique: "folder" },
		);
		expect(
			docs.put(
				"evaluation_directory",
				{ id: "b", updated_at: 2, name: "FOLDER" },
				{ unique: "folder" },
			),
		).toEqual({ refused: { status: 409, detail: TAKEN_EVALUATION_DOC } });
		expect(
			"doc" in
				docs.put(
					"evaluation_directory",
					{ id: "a", updated_at: 3, name: "folder" },
					{ unique: "folder" },
				),
		).toBe(true);
		// Another kind may hold the same key.
		expect("doc" in docs.put("evaluation", { id: "c", updated_at: 4 }, { unique: "folder" })).toBe(
			true,
		);
		// Once deleted, the key is free.
		expect(docs.delete("evaluation_directory", "a")).toBe(true);
		expect(docs.delete("evaluation_directory", "a")).toBe(false);
		expect(
			"doc" in
				docs.put(
					"evaluation_directory",
					{ id: "b", updated_at: 5, name: "Folder" },
					{ unique: "folder" },
				),
		).toBe(true);
	});

	it("admits judged runs up to the day's cap, counting those turned away", () => {
		const docs = make();
		expect(docs.admit("2026-10-04", 6, 10)).toEqual({ admitted: 6, runs: 6, capped: 0 });
		expect(docs.admit("2026-10-04", 6, 10)).toEqual({ admitted: 4, runs: 10, capped: 2 });
		expect(docs.admit("2026-10-04", 3, 10)).toEqual({ admitted: 0, runs: 10, capped: 5 });
		// Asking for none reads the day.
		expect(docs.admit("2026-10-04", 0, 10)).toEqual({ admitted: 0, runs: 10, capped: 5 });
		// A new day starts again, and the old one is forgotten.
		expect(docs.admit("2026-10-05", 2, 10)).toEqual({ admitted: 2, runs: 2, capped: 0 });
		expect(docs.admit("2026-10-04", 0, 10)).toEqual({ admitted: 0, runs: 0, capped: 0 });
	});

	it("carries the enabled, not deleted evaluations, every key and the settings in the copy", () => {
		const docs = make();
		docs.put("evaluation", { id: "on", updated_at: 1, enabled: true, deleted: false });
		docs.put("evaluation", { id: "off", updated_at: 2, enabled: false, deleted: false });
		docs.put("evaluation", { id: "gone", updated_at: 3, enabled: true, deleted: true });
		docs.put("llm_provider_key", { id: "k", updated_at: 4, state: "ok" });
		docs.put("evaluation_config", { id: "config", updated_at: 5, active_provider_key_id: "k" });
		const listed = docs.listed();
		expect(listed.evaluations.map((doc) => doc.id)).toEqual(["on"]);
		expect(listed.keys.map((doc) => doc.id)).toEqual(["k"]);
		expect(listed.config?.active_provider_key_id).toBe("k");
	});
});
