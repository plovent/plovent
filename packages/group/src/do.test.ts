// The object itself: one GroupDO in workerd, on real SQLite, with real alarms.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { GroupRecordRow, GroupStream } from "./do.ts";
import { groupNameFor, groupProperties } from "./do.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `grp${runs}x${Math.floor(Math.random() * 1e9)}`;
});

const NOW = Date.parse("2026-09-19T12:00:00.000Z");

type Stub = ReturnType<typeof env.GROUP.getByName>;

function objectFor(type: string, key: string): Stub {
	return env.GROUP.getByName(groupNameFor(project, type, key));
}

const identify = (stub: Stub, set: Record<string, unknown>, timestamp = NOW) =>
	stub.identify(project, "organization", "org::5", JSON.stringify(set), timestamp);

/** Binds a groups stream for this one object, as `GROUPS` would be in production. */
async function withStream(stub: Stub, refuse = false): Promise<GroupRecordRow[]> {
	const sent: GroupRecordRow[] = [];
	const stream: GroupStream = {
		send: async (records) => {
			if (refuse) throw new Error("stream down");
			sent.push(...records);
		},
	};
	await runInDurableObject(stub, (object) => {
		Object.assign(object as object, { env: { GROUPS: stream } });
	});
	return sent;
}

const alarmOf = (stub: Stub) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

const tablesOf = (stub: Stub) =>
	runInDurableObject(stub, (_object, state) =>
		state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
	);

describe("GroupDO", () => {
	it("writes a group the first time it is identified, and merges after", async () => {
		const stub = objectFor("organization", "org::5");
		expect(await identify(stub, { plan: "pro" })).toBe(true);
		expect(await identify(stub, { plan: "pro" })).toBe(false);
		expect(await identify(stub, { seats: 12 })).toBe(true);

		const { group } = await stub.describe();
		expect(group).toMatchObject({ project_id: project, version: 2, created_at: NOW });
		expect(JSON.parse(group?.properties ?? "{}")).toEqual({ plan: "pro", seats: 12 });
	});

	it("keeps two group types with the same key apart", async () => {
		await identify(objectFor("organization", "org::5"), { plan: "pro" });
		const other = objectFor("project", "org::5");
		await other.identify(project, "project", "org::5", JSON.stringify({ plan: "free" }), NOW);
		const described = await other.describe();
		expect(JSON.parse(described.group?.properties ?? "{}")).toEqual({ plan: "free" });
	});

	it("keeps no storage for a group nothing has identified", async () => {
		const stub = objectFor("organization", "unseen");
		expect(await stub.describe()).toEqual({ group: null, pending: null });
		expect(await tablesOf(stub)).toEqual([]);
	});

	it("sends the group once for a burst of writes, on one alarm", async () => {
		const stub = objectFor("organization", "org::5");
		const sent = await withStream(stub);
		await identify(stub, { plan: "pro" });
		await identify(stub, { seats: 12 });
		expect(await alarmOf(stub)).not.toBeNull();
		expect(sent).toEqual([]);

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			project_id: project,
			group_type: "organization",
			group_key: "org::5",
			version: 2,
			created_at: new Date(NOW).toISOString(),
		});
		expect(JSON.parse(sent[0]?.properties ?? "{}")).toEqual({ plan: "pro", seats: 12 });
		expect(await alarmOf(stub)).toBeNull();
	});

	it("keeps the version and tries again when the stream refuses", async () => {
		const stub = objectFor("organization", "org::5");
		await withStream(stub, true);
		await identify(stub, { plan: "pro" });
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await stub.describe()).pending?.version).toBe(1);
		expect(await alarmOf(stub)).not.toBeNull();

		// And sends it once the stream takes it.
		const sent = await withStream(stub);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(sent).toHaveLength(1);
		expect((await stub.describe()).pending).toBeNull();
	});

	it("holds no alarm at all where there is no stream to deliver to", async () => {
		const stub = objectFor("organization", "org::5");
		await identify(stub, { plan: "pro" });
		expect(await alarmOf(stub)).toBeNull();
		expect((await stub.describe()).pending?.version).toBe(1);
	});
});

describe("groupNameFor", () => {
	it("gives flags a group's properties as they are now, and nothing for a group never identified", async () => {
		await identify(objectFor("organization", "org::5"), { plan: "pro", seats: 12 });
		await identify(objectFor("organization", "org::5"), { seats: 14 });
		expect(await groupProperties(env.GROUP, project, "organization", "org::5")).toEqual({
			plan: "pro",
			seats: 14,
		});
		expect(await groupProperties(env.GROUP, project, "organization", "org::6")).toBeNull();
		const unseen = await runInDurableObject(objectFor("organization", "org::6"), (_o, state) =>
			state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		);
		expect(unseen.filter((table) => table.name !== "_cf_KV")).toEqual([]);
	});

	it("keeps a key that contains the separator from naming another group", () => {
		expect(groupNameFor("p", "company", "a:b")).not.toBe(groupNameFor("p", "company:a", "b"));
	});
});
