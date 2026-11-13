// A cell on its own, and a pool of them: GroupDO in workerd, on real SQLite,
// with real alarms.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { GroupDO, GroupRecordRow, GroupStream } from "./do.ts";
import { groupProperties } from "./do.ts";
import { GroupLayer } from "./layer.ts";
import { groupCell, groupIdFor, poolName, poolSlots, slotOf } from "./pool.ts";

let project = "";
let runs = 0;

beforeEach(() => {
	runs++;
	project = `grp${runs}x${Math.floor(Math.random() * 1e9)}`;
});

const NOW = Date.parse("2026-09-19T12:00:00.000Z");

type Pool = ReturnType<typeof env.GROUP.getByName>;

/** A group's cell, and the pool it is in, for what only the pool shows. */
async function objectFor(type: string, key: string) {
	const id = await groupIdFor(type, key);
	return {
		id,
		stub: groupCell(env.GROUP, project, id),
		pool: env.GROUP.getByName(poolName(project, id)),
	};
}

type Cell = Awaited<ReturnType<typeof objectFor>>["stub"];

const identify = (stub: Cell, set: Record<string, unknown>, timestamp = NOW) =>
	stub.identify(project, "organization", "org::5", JSON.stringify(set), timestamp);

/** Binds a groups stream for this one pool, as `GROUPS` would be in production. */
async function withStream(pool: Pool, refuse = false): Promise<GroupRecordRow[][]> {
	const sends: GroupRecordRow[][] = [];
	const stream: GroupStream = {
		send: async (records) => {
			if (refuse) throw new Error("stream down");
			sends.push(records);
		},
	};
	await runInDurableObject(pool, (object) => {
		Object.assign(object as object, { env: { GROUPS: stream } });
	});
	return sends;
}

const alarmOf = (pool: Pool) =>
	runInDurableObject(pool, (_object, state) => state.storage.getAlarm());

const tablesOf = (pool: Pool) =>
	runInDurableObject(pool, (_object, state) =>
		state.storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.filter((table) => table.name !== "_cf_KV"),
	);

/**
 * What a refused RPC call says. A plain await, deliberately not
 * `expect(...).rejects`: an RPC promise inspected before it is awaited
 * pipelines a second call, which rejects with no one listening.
 */
async function refusal(call: () => Promise<unknown>): Promise<string> {
	try {
		await call();
	} catch (caught) {
		return String(caught);
	}
	return "";
}

describe("GroupDO", () => {
	it("writes a group the first time it is identified, and merges after", async () => {
		const { stub } = await objectFor("organization", "org::5");
		expect(await identify(stub, { plan: "pro" })).toBe(true);
		expect(await identify(stub, { plan: "pro" })).toBe(false);
		expect(await identify(stub, { seats: 12 })).toBe(true);

		const { group } = await stub.describe();
		expect(group).toMatchObject({ project_id: project, version: 2, created_at: NOW });
		expect(JSON.parse(group?.properties ?? "{}")).toEqual({ plan: "pro", seats: 12 });
	});

	it("keeps two group types with the same key apart", async () => {
		await identify((await objectFor("organization", "org::5")).stub, { plan: "pro" });
		const other = (await objectFor("project", "org::5")).stub;
		await other.identify(project, "project", "org::5", JSON.stringify({ plan: "free" }), NOW);
		const described = await other.describe();
		expect(JSON.parse(described.group?.properties ?? "{}")).toEqual({ plan: "free" });
	});

	it("keeps no storage for a group nothing has identified", async () => {
		const { stub, pool } = await objectFor("organization", "unseen");
		expect(await stub.describe()).toEqual({ group: null, pending: null });
		expect(await tablesOf(pool)).toEqual([]);
	});

	it("sends the group once for a burst of writes, on one alarm", async () => {
		const { stub, pool } = await objectFor("organization", "org::5");
		const sends = await withStream(pool);
		await identify(stub, { plan: "pro" });
		const alarm = await alarmOf(pool);
		expect(alarm).not.toBeNull();
		await identify(stub, { seats: 12 });
		// A second write leaves the alarm where it was, rather than pushing delivery back.
		expect(await alarmOf(pool)).toBe(alarm);
		expect(sends).toEqual([]);

		expect(await runDurableObjectAlarm(pool)).toBe(true);
		const sent = sends.flat();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			project_id: project,
			group_type: "organization",
			group_key: "org::5",
			version: 2,
			created_at: new Date(NOW).toISOString(),
		});
		expect(JSON.parse(sent[0]?.properties ?? "{}")).toEqual({ plan: "pro", seats: 12 });
		expect(await alarmOf(pool)).toBeNull();
	});

	it("keeps the version and tries again when the stream refuses", async () => {
		const { stub, pool } = await objectFor("organization", "org::5");
		await withStream(pool, true);
		await identify(stub, { plan: "pro" });
		expect(await runDurableObjectAlarm(pool)).toBe(true);
		expect((await stub.describe()).pending?.version).toBe(1);
		expect(await alarmOf(pool)).not.toBeNull();

		// And sends it once the stream takes it.
		const sends = await withStream(pool);
		expect(await runDurableObjectAlarm(pool)).toBe(true);
		expect(sends.flat()).toHaveLength(1);
		expect((await stub.describe()).pending).toBeNull();
	});

	it("holds no alarm at all where there is no stream to deliver to", async () => {
		const { stub, pool } = await objectFor("organization", "org::5");
		await identify(stub, { plan: "pro" });
		expect(await alarmOf(pool)).toBeNull();
		expect((await stub.describe()).pending?.version).toBe(1);
	});

	it("sends a write that lands while it is sending in the send after", async () => {
		const { id, stub, pool } = await objectFor("organization", "org::5");
		await identify(stub, { plan: "pro" });
		const sent = await runInDurableObject(pool, async (object) => {
			const instance = object as unknown as GroupDO;
			const versions: number[] = [];
			await instance.deliver({
				send: async (records) => {
					versions.push(...records.map((r) => r.version));
					// Another request's write, while this one waits on the stream.
					if (versions.length === 1)
						await instance.identify(id, project, "organization", "org::5", '{"seats":3}', NOW);
				},
			});
			return versions;
		});
		expect(sent).toEqual([1, 2]);
		expect((await stub.describe()).pending).toBeNull();
	});

	it("refuses to run under anything but a pool's name", async () => {
		const unnamed = env.GROUP.get(env.GROUP.newUniqueId());
		const id = await groupIdFor("organization", "org::5");
		expect(await refusal(() => unnamed.describe(id))).toContain("must be addressed as a pool");
	});
});

describe("a pool", () => {
	/** Group keys whose cells share one pool, found by trying. */
	async function neighbours(count: number): Promise<Array<{ key: string; id: string }>> {
		const bySlot = new Map<number, Array<{ key: string; id: string }>>();
		for (let n = 0; ; n++) {
			const key = `neighbour-${n}`;
			const id = await groupIdFor("company", key);
			const slot = bySlot.get(slotOf(id)) ?? [];
			slot.push({ key, id });
			bySlot.set(slotOf(id), slot);
			if (slot.length === count) return slot;
		}
	}

	const set = (who: string) => JSON.stringify({ who });

	it("keeps its cells apart", async () => {
		const [a, b] = (await neighbours(2)) as [
			{ key: string; id: string },
			{ key: string; id: string },
		];
		const cellA = groupCell(env.GROUP, project, a.id);
		const cellB = groupCell(env.GROUP, project, b.id);
		await cellA.identify(project, "company", a.key, set("a"), NOW);
		await cellB.identify(project, "company", b.key, set("b"), NOW + 1);
		expect((await cellA.describe()).group).toMatchObject({
			group_key: a.key,
			properties: set("a"),
			created_at: NOW,
		});
		expect((await cellB.describe()).group).toMatchObject({
			group_key: b.key,
			properties: set("b"),
			created_at: NOW + 1,
		});
	});

	it("refuses a cell of another pool, of another project, or of another group", async () => {
		const { id, pool } = await objectFor("company", "acme");
		// Another pool's cell, written here, would never be found.
		if (poolSlots() > 1) {
			let other = id;
			for (let n = 0; slotOf(other) === slotOf(id); n++)
				other = await groupIdFor("company", `elsewhere-${n}`);
			expect(await refusal(() => pool.describe(other))).toContain("holds no cell");
		}
		expect(
			await refusal(() => pool.identify(id, "another-project", "company", "acme", set("x"), NOW)),
		).toContain(`is project ${project}'s, not another-project's`);
		expect(
			await refusal(() => pool.identify(id, project, "company", "acme-2", set("x"), NOW)),
		).toContain("is not group company acme-2");
		expect(await refusal(() => pool.describe("not-a-group-id"))).toContain("holds no cell");
		expect(await tablesOf(pool)).toEqual([]);
	});

	it("delivers thirty groups' versions in one send, on one alarm", async () => {
		const groups = await neighbours(30);
		const pool = env.GROUP.getByName(poolName(project, (groups[0] as { id: string }).id));
		const sends = await withStream(pool);
		const layer = new GroupLayer({ objects: (p, id) => groupCell(env.GROUP, p, id) });
		for (const [n, { key }] of groups.entries())
			await layer.identify(project, "company", key, { n }, NOW + n);
		expect(layer.touches).toBe(30);

		expect(await runDurableObjectAlarm(pool)).toBe(true);
		expect(sends).toHaveLength(1);
		expect(sends[0]?.map((row) => row.group_key).sort()).toEqual(groups.map((g) => g.key).sort());
		expect(await alarmOf(pool)).toBeNull();
	});

	it("sends many groups' large properties in sends of 4 MB at most", async () => {
		// Each as much as a group holds, half a megabyte: ten are past one send.
		const groups = await neighbours(10);
		const pool = env.GROUP.getByName(poolName(project, (groups[0] as { id: string }).id));
		const sends = await withStream(pool);
		for (const { key, id } of groups)
			await groupCell(env.GROUP, project, id).identify(
				project,
				"company",
				key,
				JSON.stringify({ notes: "x".repeat(500_000) }),
				NOW,
			);
		expect(await runDurableObjectAlarm(pool)).toBe(true);
		expect(sends.map((rows) => rows.length)).toEqual([7, 3]);
		for (const rows of sends) expect(JSON.stringify(rows).length).toBeLessThan(4_000_000);
	});
});

describe("groupProperties", () => {
	it("gives flags a group's properties as they are now, and nothing for a group never identified", async () => {
		const { stub } = await objectFor("organization", "org::5");
		await identify(stub, { plan: "pro", seats: 12 });
		await identify(stub, { seats: 14 });
		expect(await groupProperties(env.GROUP, project, "organization", "org::5")).toEqual({
			plan: "pro",
			seats: 14,
		});
		expect(await groupProperties(env.GROUP, project, "organization", "org::6")).toBeNull();
		// As another project's, the same group is none.
		expect(await groupProperties(env.GROUP, `${project}b`, "organization", "org::5")).toBeNull();
	});
});

describe("groupIdFor", () => {
	it("keeps a key that contains a separator from naming another group", async () => {
		expect(await groupIdFor("company", "a:b")).not.toBe(await groupIdFor("company:a", "b"));
		expect(await groupIdFor("company", '","b')).not.toBe(await groupIdFor('company","', "b"));
	});

	it("is 128 bits of SHA-256, the same in every runtime", async () => {
		expect(await groupIdFor("company", "acme")).toMatch(/^[0-9a-f]{32}$/);
		expect(await groupIdFor("company", "\ud800")).not.toBe(await groupIdFor("company", "\udc00"));
	});
});
