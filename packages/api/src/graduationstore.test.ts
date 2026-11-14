// What a project keeps of its flags' graduations (API.md §5.54), held to one
// set of cases twice: the project's FlagsDO, on Durable Object SQLite in
// workerd, and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	type FlagStore,
	MANIFESTS_KEPT,
	MemoryFlagStore,
	objectFlagStore,
	type StoredGraduation,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `graduation${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const manifest = (n: number) => ({
	format: 1 as const,
	build_id: `b${n}`,
	release: { name: "site", version: String(n) },
	references: [{ key: `flag-${n}`, kind: "useVariant" as const, file: "src/a.tsx", line: n }],
	uploaded_at: n * 1000,
	uploaded_by: "build",
});

const graduation = (key: string, archived: number | null = null): StoredGraduation => ({
	key,
	flag_id: 7,
	value: { headline: "Ship faster" },
	variant: "test",
	experiment_id: 3,
	graduated_at: 1000,
	graduated_by: "admin",
	observed: { how: "extinct", at: 900, detail: "gone" },
	archive_after: 2000,
	archived_at: archived,
	archived_by: archived === null ? null : "admin",
});

describe.each(stores)("%s", (_name, open) => {
	it("keeps the last 20 manifests, the newest first, each with an id of its own", async () => {
		const store = open();
		expect(await store.codeManifests?.()).toEqual([]);
		const first = await store.putCodeManifest?.(manifest(1));
		expect(first).toEqual({ ...manifest(1), id: 1 });
		for (let n = 2; n <= MANIFESTS_KEPT + 2; n++) await store.putCodeManifest?.(manifest(n));
		const kept = (await store.codeManifests?.()) ?? [];
		expect(kept).toHaveLength(MANIFESTS_KEPT);
		expect(kept[0]).toEqual({ ...manifest(MANIFESTS_KEPT + 2), id: MANIFESTS_KEPT + 2 });
		// The oldest two went.
		expect(kept.at(-1)?.id).toBe(3);
	});

	it("keeps each flag's graduation by its key, replaced as it is archived", async () => {
		const store = open();
		expect(await store.flagGraduations?.()).toEqual([]);
		await store.putFlagGraduation?.(graduation("b"));
		await store.putFlagGraduation?.(graduation("a"));
		await store.putFlagGraduation?.(graduation("b", 5000));
		expect(await store.flagGraduations?.()).toEqual([graduation("a"), graduation("b", 5000)]);
	});
});
