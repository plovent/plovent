// An opportunity's evidence items kept (API.md §5.56), held to one set of
// cases twice: the project's FlagsDO, on Durable Object SQLite in workerd,
// and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	EVIDENCE_KEPT_MS,
	type EvidenceRecord,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `evidence${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const item = (n: number, seen: number, facts: Record<string, unknown> = { n }): EvidenceRecord => ({
	id: `ev:rage_clicks:${n.toString(16).padStart(16, "0")}`,
	kind: "rage_clicks",
	page: "/pricing",
	facts,
	at: seen,
	seen,
});

describe.each(stores)("%s", (_name, open) => {
	it("reads an item again by its id, as first computed, in the order asked", async () => {
		const store = open();
		await store.evidence?.({ op: "put", records: [item(1, 1000), item(2, 1000)] });
		// Computed again: noted seen, what it said first kept.
		await store.evidence?.({ op: "put", records: [item(1, 5000, { n: "later" })] });
		const read = await store.evidence?.({
			op: "get",
			ids: [item(2, 0).id, "ev:rage_clicks:ffffffffffffffff", item(1, 0).id, "not an id"],
		});
		expect(read).toEqual([item(2, 1000), { ...item(1, 1000), seen: 5000 }]);
	});

	it("lets an item go 90 days after it was last computed", async () => {
		const store = open();
		await store.evidence?.({ op: "put", records: [item(1, 1000), item(2, 1000)] });
		await store.evidence?.({ op: "put", records: [item(2, 2000)] });
		await store.evidence?.({ op: "put", records: [item(3, 1000 + EVIDENCE_KEPT_MS + 500)] });
		const read = await store.evidence?.({
			op: "get",
			ids: [item(1, 0).id, item(2, 0).id, item(3, 0).id],
		});
		expect(read?.map((one) => one.id)).toEqual([item(2, 0).id, item(3, 0).id]);
	});
});
