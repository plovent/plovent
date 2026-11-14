// The brand packs a project keeps (API.md §5.53), held to one set of cases
// twice: the project's FlagsDO, on Durable Object SQLite in workerd, and the
// in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	BRANDS_KEPT,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	type StoredBrand,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `brand${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const brand = (n: number, at = n * 1000): StoredBrand => ({
	hash: n.toString(16).padStart(64, "0"),
	pack: { format: 1, name: `Brand ${n}`, tokens: {} },
	bytes: 40,
	uploaded_at: at,
	uploaded_by: "admin",
	warnings: [{ path: "/voice", message: "no voice" }],
});

describe.each(stores)("%s", (_name, open) => {
	it("keeps the current pack, the last 20 by hash, and an older one sent again as current", async () => {
		const store = open();
		expect(await store.brandPack?.()).toBeNull();
		expect(await store.brandVersions?.()).toEqual([]);
		expect(await store.putBrandPack?.(brand(1))).toEqual({ brand: brand(1), changed: true });
		expect(await store.putBrandPack?.(brand(1, 5000))).toEqual({ brand: brand(1), changed: false });
		expect(await store.brandPack?.()).toEqual(brand(1));

		for (let n = 2; n <= BRANDS_KEPT + 3; n++) await store.putBrandPack?.(brand(n));
		expect(await store.brandPack?.()).toEqual(brand(BRANDS_KEPT + 3));
		const versions = (await store.brandVersions?.()) ?? [];
		expect(versions).toHaveLength(BRANDS_KEPT);
		expect(versions[0]).toEqual({
			hash: brand(BRANDS_KEPT + 3).hash,
			bytes: 40,
			uploaded_at: (BRANDS_KEPT + 3) * 1000,
			uploaded_by: "admin",
		});
		// The oldest went: 1, 2 and 3.
		expect(await store.brandPack?.(brand(3).hash)).toBeNull();
		expect(await store.brandPack?.(brand(4).hash)).toEqual(brand(4));

		const again = await store.putBrandPack?.(brand(4, 99_000));
		expect(again).toEqual({ brand: brand(4, 99_000), changed: true });
		expect(await store.brandPack?.()).toEqual(brand(4, 99_000));
		const after = (await store.brandVersions?.()) ?? [];
		expect(after.map((one) => one.hash).slice(0, 2)).toEqual([
			brand(4).hash,
			brand(BRANDS_KEPT + 3).hash,
		]);
		expect(after).toHaveLength(BRANDS_KEPT);
	});
});
