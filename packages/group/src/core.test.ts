/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `calculateUpdate`'s behaviour as
 * batch-writing-group-store.test.ts pins it, and `upsertGroup`'s as
 * process-groups-step.test.ts does. Each `it` names what it ports.
 */

import { describe, expect, it } from "vitest";
import { GroupRecord, type GroupRow, type GroupStorage } from "./core.ts";

class MemoryStorage implements GroupStorage {
	row: GroupRow | null = null;
	writes = 0;

	read(): GroupRow | null {
		return this.row ? { ...this.row } : null;
	}

	write(row: GroupRow): void {
		this.writes++;
		this.row = { ...row };
	}
}

const NOW = Date.parse("2026-09-19T12:00:00.000Z");

function record() {
	const storage = new MemoryStorage();
	return { storage, group: new GroupRecord(storage) };
}

const identify = (
	group: GroupRecord,
	set: Record<string, unknown>,
	timestamp = NOW,
	type = "organization",
	key = "org::5",
) => group.identify("proj_1", type, key, JSON.stringify(set), timestamp);

const properties = (storage: MemoryStorage) => JSON.parse(storage.row?.properties ?? "{}");

describe("identify", () => {
	it("should immediately write to db if new group", () => {
		const { storage, group } = record();
		expect(identify(group, { foo: "bar" })).toEqual({ changed: true, version: 1 });
		expect(storage.row).toMatchObject({
			project_id: "proj_1",
			group_type: "organization",
			group_key: "org::5",
			created_at: NOW,
			version: 1,
		});
		expect(properties(storage)).toEqual({ foo: "bar" });
	});

	it("should not write to db if no properties are changed", () => {
		const { storage, group } = record();
		identify(group, { foo: "bar" });
		const writes = storage.writes;
		expect(identify(group, { foo: "bar" })).toEqual({ changed: false, version: 1 });
		expect(storage.writes).toBe(writes);
	});

	it("should not write when object-valued properties are deeply equal", () => {
		const { storage, group } = record();
		identify(group, { plan: { tier: "pro", seats: [1, 2] } });
		const writes = storage.writes;
		// A fresh parse of the same JSON: a reference compare would call this a
		// change, and write a version for every event.
		expect(identify(group, { plan: { tier: "pro", seats: [1, 2] } }).changed).toBe(false);
		expect(storage.writes).toBe(writes);
	});

	it("writes a version when a value changes, and when a key is new", () => {
		const { storage, group } = record();
		identify(group, { foo: "bar" });
		expect(identify(group, { foo: "other" })).toEqual({ changed: true, version: 2 });
		expect(identify(group, { extra: 1 })).toEqual({ changed: true, version: 3 });
		expect(properties(storage)).toEqual({ foo: "other", extra: 1 });
	});

	it("upserts with empty properties when $group_set is null", () => {
		const { storage, group } = record();
		expect(identify(group, {}).changed).toBe(true);
		expect(properties(storage)).toEqual({});
		expect(storage.row?.version).toBe(1);
	});

	it("keeps the time it was created, however often it is identified again", () => {
		const { storage, group } = record();
		identify(group, { foo: "bar" }, NOW);
		identify(group, { foo: "later" }, NOW + 86_400_000);
		expect(storage.row?.created_at).toBe(NOW);
	});
});

describe("what waits for the stream", () => {
	it("is the group as it ended up, once", () => {
		const { group } = record();
		identify(group, { foo: "bar" });
		identify(group, { foo: "baz" });
		expect(group.pending()).toMatchObject({ version: 2, properties: '{"foo":"baz"}' });
	});

	it("is nothing when the stream has had this version", () => {
		const { group } = record();
		identify(group, { foo: "bar" });
		group.delivered(1);
		expect(group.pending()).toBeNull();
	});

	it("is the newer version when one was written since", () => {
		const { group } = record();
		identify(group, { foo: "bar" });
		group.delivered(1);
		identify(group, { foo: "baz" });
		expect(group.pending()?.version).toBe(2);
		// An older acknowledgement cannot retire a newer version.
		group.delivered(1);
		expect(group.pending()?.version).toBe(2);

		// Nor can one arriving late undo what a later one retired.
		group.delivered(2);
		expect(group.pending()).toBeNull();
		group.delivered(1);
		expect(group.pending()).toBeNull();
	});

	it("is nothing at all for a group nothing has identified", () => {
		const { group } = record();
		expect(group.pending()).toBeNull();
		expect(group.describe()).toEqual({ group: null, pending: null });
	});
});
