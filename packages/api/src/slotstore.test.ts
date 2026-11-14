// The slot catalogues a project keeps (API.md §5.52), held to one set of
// cases twice: the project's FlagsDO, on Durable Object SQLite in workerd,
// and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	CATALOGUES_KEPT,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	readCatalogue,
	schemaHash,
	type StoredCatalogue,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `slots${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const SCHEMA = { type: "object", properties: { headline: { type: "string", maxLength: 80 } } };

function catalogue(build: number): Omit<StoredCatalogue, "id"> {
	const read = readCatalogue({
		format: 1,
		build_id: `build-${build}`,
		release: null,
		slots: [{ key: "hero", version: 1, schema: SCHEMA, schema_hash: schemaHash(SCHEMA) }],
		routes: { "/": ["hero"] },
	});
	if ("problems" in read) throw new Error(JSON.stringify(read.problems));
	return { ...read.catalogue, uploaded_at: build * 1000, uploaded_by: "admin", forced: [] };
}

describe.each(stores)("%s", (_name, open) => {
	it("keeps each catalogue as the deployed one, the newest first, the last 20", async () => {
		const store = open();
		expect(await store.slotCatalogue?.()).toBeNull();
		const first = await store.putSlotCatalogue?.(catalogue(1));
		expect(first).toMatchObject({ id: 1, build_id: "build-1", uploaded_at: 1000 });
		expect(await store.slotCatalogue?.()).toEqual(first);
		for (let build = 2; build <= CATALOGUES_KEPT + 5; build++) {
			await store.putSlotCatalogue?.(catalogue(build));
		}
		const newest = await store.slotCatalogue?.();
		expect(newest).toMatchObject({
			id: CATALOGUES_KEPT + 5,
			build_id: `build-${CATALOGUES_KEPT + 5}`,
		});
		expect(newest?.slots[0]).toMatchObject({
			key: "hero",
			schema: SCHEMA,
			schema_hash: schemaHash(SCHEMA),
		});
	});
});
