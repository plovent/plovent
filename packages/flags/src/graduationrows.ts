/**
 * What a project keeps of its flags' graduations (API.md §5.54,
 * `graduation.ts`), in its flags object: the last `MANIFESTS_KEPT`
 * code-reference manifests its builds uploaded, the newest first, and each
 * flag marked graduated, by key. A manifest is checked by the API before it
 * reaches here; this keeps it as sent.
 */

import { MANIFESTS_KEPT, type StoredGraduation, type StoredManifest } from "./graduation.ts";

export interface GraduationRows {
	/** The manifests kept, the newest first. */
	manifests(): StoredManifest[];
	/** Keeps a manifest as the latest, the oldest past `MANIFESTS_KEPT` dropped. */
	putManifest(manifest: Omit<StoredManifest, "id">): StoredManifest;
	/** Every flag marked graduated, archived ones too. */
	graduations(): StoredGraduation[];
	/** Keeps a flag's graduation, replacing the one kept under its key. */
	putGraduation(graduation: StoredGraduation): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS code_manifests (
	id INTEGER PRIMARY KEY,
	uploaded_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS flag_graduations (
	key TEXT PRIMARY KEY,
	doc TEXT NOT NULL
);
`;

export function sqlGraduationRows(sql: SqlStorage): GraduationRows {
	sql.exec(SCHEMA);
	return {
		manifests() {
			return sql
				.exec<{ doc: string }>("SELECT doc FROM code_manifests ORDER BY id DESC")
				.toArray()
				.map((row) => JSON.parse(row.doc) as StoredManifest);
		},
		putManifest(manifest) {
			const last = sql
				.exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM code_manifests")
				.toArray()[0];
			const id = (last?.id ?? 0) + 1;
			const stored: StoredManifest = { ...structuredClone(manifest), id };
			sql.exec(
				"INSERT INTO code_manifests (id, uploaded_at, doc) VALUES (?, ?, ?)",
				id,
				manifest.uploaded_at,
				JSON.stringify(stored),
			);
			sql.exec("DELETE FROM code_manifests WHERE id <= ?", id - MANIFESTS_KEPT);
			return stored;
		},
		graduations() {
			return sql
				.exec<{ doc: string }>("SELECT doc FROM flag_graduations ORDER BY key")
				.toArray()
				.map((row) => JSON.parse(row.doc) as StoredGraduation);
		},
		putGraduation(graduation) {
			sql.exec(
				"INSERT INTO flag_graduations (key, doc) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc",
				graduation.key,
				JSON.stringify(graduation),
			);
		},
	};
}

export class MemoryGraduationRows implements GraduationRows {
	/** The oldest first. */
	private readonly kept: StoredManifest[] = [];
	private next = 1;
	private readonly graduated = new Map<string, StoredGraduation>();

	manifests(): StoredManifest[] {
		return structuredClone(this.kept.toReversed());
	}

	putManifest(manifest: Omit<StoredManifest, "id">): StoredManifest {
		const stored: StoredManifest = { ...structuredClone(manifest), id: this.next++ };
		this.kept.push(stored);
		while (this.kept.length > MANIFESTS_KEPT) this.kept.shift();
		return structuredClone(stored);
	}

	graduations(): StoredGraduation[] {
		return [...this.graduated.values()]
			.sort((a, b) => a.key.localeCompare(b.key))
			.map((one) => structuredClone(one));
	}

	putGraduation(graduation: StoredGraduation): void {
		this.graduated.set(graduation.key, structuredClone(graduation));
	}
}
