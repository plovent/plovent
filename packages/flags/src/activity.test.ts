// The activity record (`activity.ts`), held to one set of cases twice: in
// memory, as `MemoryFlagStore` keeps it, and in a Durable Object's SQLite,
// on `node:sqlite` with workerd's limits, as `FlagsDO` keeps it.

import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { objectDatabase } from "../../destinations/src/sql.fixture.ts";
import {
	ACTIVITY_SCHEMA,
	type ActivityAnswer,
	type ActivityCall,
	type ActivityDraft,
	type ActivityEntry,
	activityCall,
	changesOf,
	experimentExposure,
	flagExposure,
	MemoryActivity,
	recordActivity,
	reversibility,
	sharesOf,
} from "./activity.ts";

/** A Durable Object's SQL on `node:sqlite`: rows for a read or a `RETURNING`, a count for a write. */
function nodeSql(): SqlStorage {
	const db = objectDatabase();
	return {
		exec(query: string, ...bindings: unknown[]) {
			const values = bindings as SQLInputValue[];
			if (bindings.length === 0 && !/^\s*SELECT\b/i.test(query)) {
				db.exec(query);
				return { toArray: () => [], one: () => undefined, rowsWritten: 0 };
			}
			if (/^\s*SELECT\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
				const rows = db.prepare(query).all(...values);
				return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
			}
			const { changes } = db.prepare(query).run(...values);
			return { toArray: () => [], one: () => undefined, rowsWritten: Number(changes) };
		},
	} as unknown as SqlStorage;
}

interface Backend {
	record(draft: ActivityDraft): ActivityEntry;
	call<C extends ActivityCall>(call: C): ActivityAnswer<C>;
}

function sqlBackend(budget?: number): Backend {
	const sql = nodeSql();
	sql.exec(ACTIVITY_SCHEMA);
	return {
		record: (draft) => recordActivity(sql, draft, budget),
		call: (call) => activityCall(sql, call),
	};
}

function memoryBackend(budget?: number): Backend {
	const memory = new MemoryActivity(budget);
	return { record: (draft) => memory.record(draft), call: (call) => memory.call(call) };
}

const backends: [string, (budget?: number) => Backend][] = [
	["SQLite", sqlBackend],
	["memory", memoryBackend],
];

const flag = (rollout: number, active = true, version = 1) => ({
	id: 7,
	key: "checkout",
	name: "Checkout",
	active,
	deleted: false,
	version,
	filters: {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				id: "rule-a",
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				rollout_percentage: rollout,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "s",
				value: true,
			},
		],
	},
});

const PERSON = {
	principal: { id: "tok_person", label: "Ana's laptop" },
	template: "editor",
	limited: false,
	via: "api",
} as const;
const AGENT = {
	principal: { id: "oauth:u1", label: "OAuth, claude.ai" },
	template: "agent",
	limited: true,
	via: "mcp",
	tool: "set_flag_rollout",
	client: "claude 1.0",
} as const;

const draft = (
	at: number,
	before: ReturnType<typeof flag> | null,
	after: ReturnType<typeof flag> | null,
	overrides: Partial<ActivityDraft> = {},
): ActivityDraft => ({
	at,
	scope: "FeatureFlag",
	item_id: "7",
	item_key: "checkout",
	activity: before === null ? "created" : "updated",
	note: PERSON,
	before,
	after,
	before_version: before?.version ?? null,
	after_version: after?.version ?? null,
	experiment_id: null,
	...overrides,
});

describe("what a change did to who sees the flag", () => {
	it("is more where a rule reaches more of its people, or the flag is turned on", () => {
		expect(flagExposure(flag(1), flag(5))).toBe("increase");
		expect(flagExposure(flag(25, false), flag(25, true))).toBe("increase");
		expect(flagExposure(null, flag(10))).toBe("increase");
		expect(flagExposure(null, flag(0))).toBe("none");
	});

	it("tells rules with no id yet apart by their place, as a flag about to be made sends them", () => {
		const [made] = flag(100).filters.rules;
		const { id: _id, ...rule } = made as NonNullable<typeof made>;
		const unmade = {
			active: true,
			filters: { ...flag(0).filters, rules: [rule, { ...rule, rollout_percentage: 1 }] },
		};
		// Each its own share: the last rule's does not stand in for the first's.
		expect([...sharesOf(unmade).values()]).toEqual([100, 1]);
		expect(flagExposure(null, unmade)).toBe("increase");
	});

	it("is fewer where a rule reaches fewer, or the flag is turned off or deleted", () => {
		expect(flagExposure(flag(25), flag(5))).toBe("decrease");
		expect(flagExposure(flag(25), flag(25, false))).toBe("decrease");
		expect(flagExposure(flag(25), { ...flag(25), deleted: true })).toBe("decrease");
	});

	it("is neither where who a rule targets changes, or a rollout changes while the flag is off", () => {
		expect(flagExposure(flag(25, false), flag(50, false))).toBe("none");
		const renamed = { ...flag(25), name: "Checkout v2" };
		expect(flagExposure(flag(25), renamed)).toBe("none");
	});

	it("is an experiment's flag's where its change wrote it, else what the action does", () => {
		expect(experimentExposure("launched", undefined, undefined)).toBe("increase");
		expect(experimentExposure("paused", undefined, undefined)).toBe("decrease");
		expect(experimentExposure("ended", undefined, undefined)).toBe("none");
		expect(experimentExposure("updated", flag(1), flag(5))).toBe("increase");
	});

	it("says what putting a change back cannot undo", () => {
		expect(reversibility("FeatureFlag", "rolled_out", "increase")).toEqual({
			reversible: true,
			irreversible: "Who was served the flag while the change held stays served.",
		});
		expect(reversibility("FeatureFlag", "deleted", "decrease").reversible).toBe(false);
		expect(reversibility("Experiment", "ended", "none").reversible).toBe(false);
		expect(reversibility("Experiment", "launched", "increase").reversible).toBe("partly");
		expect(reversibility("Experiment", "paused", "decrease")).toEqual({
			reversible: true,
			irreversible: "Who was served the flag while the change held stays served.",
		});
	});

	it("lists PostHog's changes, field by field, from the two snapshots", () => {
		expect(changesOf(flag(1), flag(5, true, 2))).toEqual([
			{
				field: "filters",
				before: flag(1).filters,
				after: flag(5).filters,
			},
		]);
		expect(changesOf(flag(1), { ...flag(1), active: false })).toEqual([
			{ field: "active", before: true, after: false },
		]);
	});
});

describe.each(backends)("the record, %s", (_name, open) => {
	it("names each principal once, with the label of its newest entry (API.md §5.51)", () => {
		const record = open();
		expect(record.call({ op: "principals" })).toEqual([]);
		record.record(draft(1_000, null, flag(1)));
		record.record(draft(2_000, flag(1), flag(5, true, 2), { note: AGENT }));
		record.record(
			draft(3_000, flag(5, true, 2), flag(10, true, 3), {
				note: { ...PERSON, principal: { id: "tok_person", label: "Ana's desktop" } },
			}),
		);
		const named = record.call({ op: "principals" });
		expect([...named].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			{ id: "oauth:u1", label: "OAuth, claude.ai", seen_at: 2_000 },
			{ id: "tok_person", label: "Ana's desktop", seen_at: 3_000 },
		]);
	});

	it("keeps a change whole: who, how, why, and the object before and after", () => {
		const record = open();
		const made = record.record(
			draft(1_000, flag(1), flag(5, true, 2), {
				activity: "rolled_out",
				note: {
					...AGENT,
					reason: "x".repeat(600),
					links: { change: "https://github.com/o/r/pull/9" },
				},
			}),
		);
		expect(made).toMatchObject({
			id: 1,
			scope: "FeatureFlag",
			activity: "rolled_out",
			limited: true,
			via: "mcp",
			tool: "set_flag_rollout",
			client: "claude 1.0",
			exposure: "increase",
			before_version: 1,
			after_version: 2,
			reverts: null,
			reverted_by: null,
			reversible: true,
		});
		expect(made.reason).toHaveLength(500);
		expect(made).not.toHaveProperty("before");
		const whole = record.call({ op: "get", id: 1 }) as ActivityEntry;
		expect(whole.before).toEqual(flag(1));
		expect(whole.after).toEqual(flag(5, true, 2));
		expect(whole.links).toEqual({ change: "https://github.com/o/r/pull/9" });
		expect(record.call({ op: "get", id: 2 })).toBeNull();
	});

	it("lists newest first, filtered, a page at a time", () => {
		const record = open();
		record.record(draft(1_000, null, flag(0)));
		record.record(draft(2_000, flag(0), flag(1, true, 2), { note: AGENT, activity: "rolled_out" }));
		record.record(
			draft(3_000, flag(1, true, 2), flag(5, true, 3), { note: AGENT, activity: "rolled_out" }),
		);
		const first = record.call({ op: "list", query: { limit: 2 } });
		expect(first.entries.map((entry) => entry.id)).toEqual([3, 2]);
		expect(first.next).toBe(2);
		const rest = record.call({ op: "list", query: { limit: 2, before_id: 2 } });
		expect(rest.entries.map((entry) => entry.id)).toEqual([1]);
		expect(rest.next).toBeNull();
		expect(record.call({ op: "list", query: { limit: 10, limited: true } }).entries).toHaveLength(
			2,
		);
		expect(
			record.call({ op: "list", query: { limit: 10, principal: "tok_person" } }).entries,
		).toHaveLength(1);
		expect(
			record.call({ op: "list", query: { limit: 10, since: 2_000, until: 3_000 } }).entries,
		).toHaveLength(1);
		expect(
			record
				.call({ op: "newer", scope: "FeatureFlag", item_id: "7", after_id: 1 })
				.map((e) => e.id),
		).toEqual([3, 2]);
	});

	it("counts what the policy reads: an item's last increase, agents' increases an hour, makes a day", () => {
		const record = open();
		record.record(draft(0, null, flag(0), { note: AGENT }));
		record.record(
			draft(60_000, flag(0), flag(1, true, 2), { note: AGENT, activity: "rolled_out" }),
		);
		record.record(
			draft(120_000, flag(1, true, 2), flag(0, true, 3), { note: AGENT, activity: "rolled_out" }),
		);
		expect(record.call({ op: "stats", scope: "FeatureFlag", item_id: "7", now: 180_000 })).toEqual({
			last_increase_at: 60_000,
			increases_last_hour: 1,
			creates_last_day: 1,
		});
		// An hour on, the increase is past the window; a day on, the make is.
		expect(
			record.call({ op: "stats", scope: "FeatureFlag", item_id: "7", now: 3_700_000 }),
		).toMatchObject({
			increases_last_hour: 0,
			creates_last_day: 1,
		});
		expect(
			record.call({ op: "stats", scope: "FeatureFlag", item_id: "7", now: 90_000_000 })
				.creates_last_day,
		).toBe(0);
	});

	it("knows what an agent made, and what a person opened to agents", () => {
		const record = open();
		expect(record.call({ op: "access", scope: "FeatureFlag", item_id: "7" })).toEqual({
			owner: "full",
			access: "none",
		});
		record.record(draft(0, null, flag(0), { note: AGENT }));
		expect(record.call({ op: "access", scope: "FeatureFlag", item_id: "7" })).toEqual({
			owner: "limited",
			access: "none",
		});
		expect(
			record.call({ op: "set_access", scope: "FeatureFlag", item_id: "8", access: "rollout" }),
		).toEqual({
			owner: "full",
			access: "rollout",
		});
	});

	it("marks the change a revert puts back, and links what is made for it", () => {
		const record = open();
		record.record(draft(0, flag(1), flag(5, true, 2), { activity: "rolled_out" }));
		record.record(
			draft(1_000, flag(5, true, 2), flag(1, true, 3), {
				activity: "reverted",
				note: { ...PERSON, reverts: 1 },
			}),
		);
		expect(record.call({ op: "get", id: 1 })?.reverted_by).toBe(2);
		expect(record.call({ op: "get", id: 2 })?.reverts).toBe(1);
		expect(record.call({ op: "link", id: 2, links: { annotation: "41" } })?.links).toEqual({
			annotation: "41",
		});
		expect(record.call({ op: "link", id: 9, links: { annotation: "41" } })).toBeNull();
	});

	it("keeps what it can within its budget: the oldest entries go first", () => {
		const record = open(20_000);
		for (let i = 0; i < 40; i++) {
			record.record(draft(i, flag(i % 50, true, i + 1), flag((i + 1) % 50, true, i + 2)));
		}
		const kept = record
			.call({ op: "list", query: { limit: 100 } })
			.entries.map((entry) => entry.id);
		expect(kept.length).toBeLessThan(40);
		expect(kept[0]).toBe(40);
		// What is kept is the newest, unbroken.
		expect(kept).toEqual([...kept].sort((a, b) => b - a));
		expect(kept.at(-1)).toBe(40 - kept.length + 1);
	});
});
