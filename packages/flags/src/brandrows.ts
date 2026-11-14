/**
 * The brand packs a project keeps (API.md §5.53, the internal plan's
 * B4), in its flags object beside the slot catalogue whose variants they
 * hold to the brand: the current one, and the last `BRANDS_KEPT` by hash,
 * so a variant written under an older pack (its value's `brand`) still
 * finds it. A pack is checked and hashed by the API (`@plovent/schema/brand`)
 * before it reaches here; this keeps it as sent.
 */

import type { BrandPack, Problem } from "@plovent/schema/brand";

/** Packs kept, the newest first; an older one sent again becomes the current one again. */
export const BRANDS_KEPT = 20;

export interface StoredBrand {
	/** SHA-256 of its canonical JSON, hex: its version. */
	hash: string;
	pack: BrandPack;
	/** Its size as canonical JSON. */
	bytes: number;
	/** When it was last made the current one, epoch ms. */
	uploaded_at: number;
	/** Who made it so: a token's id, or `admin`. */
	uploaded_by: string;
	/** What it lacks, as `checkBrand` said at upload. */
	warnings: Problem[];
}

/** A kept pack without its content, for the list of versions. */
export type BrandVersion = Pick<StoredBrand, "hash" | "bytes" | "uploaded_at" | "uploaded_by">;

export interface BrandPut {
	brand: StoredBrand;
	/** False where it was the current one already. */
	changed: boolean;
}

export interface BrandRows {
	/** The current pack; null before the first. */
	current(): StoredBrand | null;
	/** A kept pack by its hash; null where none is kept. */
	get(hash: string): StoredBrand | null;
	/** Every kept pack's version, the current first. */
	versions(): BrandVersion[];
	/** Makes a pack the current one: kept anew, or an older one again; the oldest past `BRANDS_KEPT` go. */
	put(brand: StoredBrand): BrandPut;
}

const BRAND_SCHEMA = `
CREATE TABLE IF NOT EXISTS brand_packs (
	hash TEXT PRIMARY KEY,
	seq INTEGER NOT NULL,
	uploaded_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
`;

const versionOf = (brand: StoredBrand): BrandVersion => ({
	hash: brand.hash,
	bytes: brand.bytes,
	uploaded_at: brand.uploaded_at,
	uploaded_by: brand.uploaded_by,
});

export function sqlBrandRows(sql: SqlStorage): BrandRows {
	sql.exec(BRAND_SCHEMA);
	const read = (row: { doc: string } | undefined) =>
		row ? (JSON.parse(row.doc) as StoredBrand) : null;
	const current = () =>
		read(
			sql
				.exec<{ doc: string }>("SELECT doc FROM brand_packs ORDER BY seq DESC LIMIT 1")
				.toArray()[0],
		);
	return {
		current,
		get(hash) {
			return read(
				sql.exec<{ doc: string }>("SELECT doc FROM brand_packs WHERE hash = ?", hash).toArray()[0],
			);
		},
		versions() {
			return sql
				.exec<{ doc: string }>("SELECT doc FROM brand_packs ORDER BY seq DESC")
				.toArray()
				.map((row) => versionOf(JSON.parse(row.doc) as StoredBrand));
		},
		put(brand) {
			const now = current();
			if (now?.hash === brand.hash) return { brand: now, changed: false };
			const last = sql
				.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM brand_packs")
				.toArray()[0];
			const seq = (last?.seq ?? 0) + 1;
			sql.exec(
				"INSERT INTO brand_packs (hash, seq, uploaded_at, doc) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO UPDATE SET seq = excluded.seq, uploaded_at = excluded.uploaded_at, doc = excluded.doc",
				brand.hash,
				seq,
				brand.uploaded_at,
				JSON.stringify(brand),
			);
			sql.exec("DELETE FROM brand_packs WHERE seq <= ?", seq - BRANDS_KEPT);
			return { brand: structuredClone(brand), changed: true };
		},
	};
}

export class MemoryBrandRows implements BrandRows {
	/** The oldest first. */
	private readonly kept: StoredBrand[] = [];

	current(): StoredBrand | null {
		const last = this.kept.at(-1);
		return last ? structuredClone(last) : null;
	}

	get(hash: string): StoredBrand | null {
		const found = this.kept.find((brand) => brand.hash === hash);
		return found ? structuredClone(found) : null;
	}

	versions(): BrandVersion[] {
		return this.kept.toReversed().map(versionOf);
	}

	put(brand: StoredBrand): BrandPut {
		const now = this.kept.at(-1);
		if (now?.hash === brand.hash) return { brand: structuredClone(now), changed: false };
		const at = this.kept.findIndex((kept) => kept.hash === brand.hash);
		if (at !== -1) this.kept.splice(at, 1);
		this.kept.push(structuredClone(brand));
		while (this.kept.length > BRANDS_KEPT) this.kept.shift();
		return { brand: structuredClone(brand), changed: true };
	}
}
