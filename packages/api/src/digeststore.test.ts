// A project's findings digests kept (API.md §5.58), held to one set of
// cases twice: the project's FlagsDO, on Durable Object SQLite in workerd,
// and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	DIGESTS_KEPT,
	type DigestRecord,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `digests${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const digest = (day: number, at: number, doc: Record<string, unknown> = { day }): DigestRecord => ({
	id: `dg_${String(20260100 + day)}_weekly`,
	at,
	doc,
});

describe.each(stores)("%s", (_name, open) => {
	it("reads the latest first, one by its id, and a digest computed again as its latest", async () => {
		const store = open();
		await store.digests?.({ op: "put", record: digest(1, 1000) });
		await store.digests?.({ op: "put", record: digest(8, 2000) });
		await store.digests?.({ op: "put", record: digest(1, 3000, { day: 1, again: true }) });
		const listed = await store.digests?.({ op: "list", limit: 10 });
		expect(listed).toEqual([digest(1, 3000, { day: 1, again: true }), digest(8, 2000)]);
		expect(await store.digests?.({ op: "list", limit: 10, before: 3000 })).toEqual([
			digest(8, 2000),
		]);
		expect(await store.digests?.({ op: "get", id: digest(8, 0).id })).toEqual([digest(8, 2000)]);
		expect(await store.digests?.({ op: "get", id: "dg_nope" })).toEqual([]);
		// An id not a digest's is never kept.
		await store.digests?.({ op: "put", record: { id: "nope", at: 1, doc: {} } });
		expect((await store.digests?.({ op: "list", limit: 10 }))?.length).toBe(2);
	});

	it("keeps the most recent and lets the oldest go", async () => {
		const store = open();
		for (let day = 1; day <= DIGESTS_KEPT + 2; day++) {
			await store.digests?.({
				op: "put",
				record: { id: `dg_${String(20000000 + day)}_asked`, at: day, doc: {} },
			});
		}
		const listed = (await store.digests?.({ op: "list", limit: 1000 })) ?? [];
		expect(listed.length).toBe(DIGESTS_KEPT);
		expect(listed.at(-1)?.at).toBe(3);
		// The two oldest let go, not merely left off the list.
		expect(await store.digests?.({ op: "get", id: "dg_20000001_asked" })).toEqual([]);
		expect(await store.digests?.({ op: "get", id: "dg_20000002_asked" })).toEqual([]);
		expect((await store.digests?.({ op: "get", id: "dg_20000003_asked" }))?.length).toBe(1);
	});
});
