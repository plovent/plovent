// A proposed slot variant's checks (API.md §5.52), held to one set of cases
// twice: the project's FlagsDO, on Durable Object SQLite in workerd, and the
// in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	CONTROL_RENDER_MS,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	PENDING_RENDER_MS,
	SLOT_CHECKS_KEPT_MS,
	type SlotChecksRecord,
	settledByDeadline,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `checks${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const record = (id: string, at: number, rendered: boolean): SlotChecksRecord => ({
	id,
	slot: "hero",
	v: 1,
	schema: "a".repeat(64),
	props_hash: "b".repeat(64),
	flag: "slot-hero",
	experiment_id: 1,
	variant: "variant_1",
	page: "https://shop.example.com/",
	status: "fail",
	checks: [{ id: "overflow", name: "Horizontal overflow", status: "fail", detail: "wide" }],
	screenshots: [],
	rationale: "shorter",
	evidence_ids: [],
	rendered,
	at,
	by: "agent",
});

describe.each(stores)("%s", (_name, open) => {
	it("keeps a variant's checks by their id, and counts the renders since an instant", async () => {
		const store = open();
		const ask = store.slotChecks?.bind(store);
		if (!ask) throw new Error("no slot checks");
		expect(await ask({ op: "get", id: "chk_1" })).toBeNull();
		await ask({ op: "put", record: record("chk_1", 1_000, true) });
		await ask({ op: "put", record: record("chk_2", 2_000, false) });
		await ask({ op: "put", record: record("chk_3", 3_000, true) });
		expect(await ask({ op: "get", id: "chk_1" })).toEqual(record("chk_1", 1_000, true));
		expect(await ask({ op: "renders", since: 0 })).toBe(2);
		expect(await ask({ op: "renders", since: 2_000 })).toBe(1);
		// Kept 180 days: one put past that drops what is older.
		await ask({ op: "put", record: record("chk_4", 3_000 + SLOT_CHECKS_KEPT_MS, false) });
		expect(await ask({ op: "get", id: "chk_1" })).toBeNull();
		expect(await ask({ op: "get", id: "chk_4" })).not.toBeNull();
	});

	it("settles a pending record once, never over one already final, and counts it rendered meanwhile", async () => {
		const store = open();
		const ask = store.slotChecks?.bind(store);
		if (!ask) throw new Error("no slot checks");
		const pending: SlotChecksRecord = {
			...record("chk_p", 1_000, true),
			status: "pending",
			checks: [{ id: "render", name: "Rendered", status: "pending", detail: "Pending" }],
			pending_until: 1_000 + PENDING_RENDER_MS,
			settled_at: null,
		};
		expect(await ask({ op: "settle", record: pending })).toBeNull();
		await ask({ op: "put", record: pending });
		// Held against the day's renders while it is pending.
		expect(await ask({ op: "renders", since: 0 })).toBe(1);
		expect(settledByDeadline(pending, 1_000 + PENDING_RENDER_MS - 1)).toBeNull();
		const late = settledByDeadline(pending, 1_000 + PENDING_RENDER_MS) as SlotChecksRecord;
		expect(late).toMatchObject({ status: "warn", pending_until: null });
		const rendered: SlotChecksRecord = {
			...pending,
			status: "pass",
			checks: [{ id: "render", name: "Rendered", status: "pass", detail: "Rendered" }],
			rendered: false,
			pending_until: null,
			settled_at: 5_000,
		};
		expect(await ask({ op: "settle", record: rendered })).toEqual(rendered);
		expect(await ask({ op: "renders", since: 0 })).toBe(0);
		// The deadline's settling, after the render's, changes nothing.
		expect(await ask({ op: "settle", record: late })).toEqual(rendered);
		expect(await ask({ op: "get", id: "chk_p" })).toEqual(rendered);
	});

	it("settles only the proposal it read: one proposed again since, under the same id, is not", async () => {
		const store = open();
		const ask = store.slotChecks?.bind(store);
		if (!ask) throw new Error("no slot checks");
		const pendingAt = (at: number): SlotChecksRecord => ({
			...record("chk_again", at, true),
			status: "pending",
			checks: [{ id: "render", name: "Rendered", status: "pending", detail: "Pending" }],
			pending_until: at + PENDING_RENDER_MS,
			settled_at: null,
		});
		const first = pendingAt(1_000);
		await ask({ op: "put", record: first });
		// Proposed again unchanged: the same id, a new proposal.
		const again = pendingAt(2_000);
		await ask({ op: "put", record: again });
		const stale: SlotChecksRecord = {
			...first,
			status: "pass",
			checks: [{ id: "render", name: "Rendered", status: "pass", detail: "Rendered" }],
			pending_until: null,
			settled_at: 3_000,
		};
		expect(await ask({ op: "settle", record: stale })).toEqual(again);
		const own: SlotChecksRecord = { ...stale, at: 2_000, settled_at: 4_000 };
		expect(await ask({ op: "settle", record: own })).toEqual(own);
	});

	it("reuses a control's render within its hours, never past them", async () => {
		const store = open();
		const ask = store.slotChecks?.bind(store);
		if (!ask) throw new Error("no slot checks");
		await ask({
			op: "put_control",
			render: { key: "1:hero:/:mobile", at: 10_000, doc: { cls: 0 } },
		});
		expect(await ask({ op: "control", key: "1:hero:/:mobile", since: 5_000 })).toEqual({
			key: "1:hero:/:mobile",
			at: 10_000,
			doc: { cls: 0 },
		});
		expect(await ask({ op: "control", key: "1:hero:/:mobile", since: 10_001 })).toBeNull();
		expect(await ask({ op: "control", key: "1:hero:/:desktop", since: 0 })).toBeNull();
		expect(CONTROL_RENDER_MS).toBe(6 * 3_600_000);
	});
});
