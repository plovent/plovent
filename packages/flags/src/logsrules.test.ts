/**
 * Logs' rules as the flags object keeps them (`logsrules.ts`), on its
 * SQLite (here `node:sqlite`) and in memory alike: PostHog's order, lowest
 * priority first and then the oldest; a rule made without one after the
 * rest, after one at 0 too; a change one version more; a reorder naming
 * every rule once; and the document intake reads, the enabled rules and the
 * settings it applies.
 */

import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { objectDatabase } from "../../destinations/src/sql.fixture.ts";
import {
	type LogsRuleFields,
	type LogsRulesBackend,
	type LogsRulesCall,
	MemoryLogsRules,
	runLogsRules,
	sqlLogsRules,
} from "./logsrules.ts";

/** A Durable Object's SQL on `node:sqlite`: a read's rows, a write's count. */
function nodeSql(): SqlStorage {
	const db = objectDatabase();
	return {
		exec(query: string, ...bindings: unknown[]) {
			const values = bindings as SQLInputValue[];
			if (/^\s*SELECT\b/i.test(query)) {
				const rows = db.prepare(query).all(...values);
				return { toArray: () => rows, rowsWritten: 0 };
			}
			if (bindings.length === 0) {
				db.exec(query);
				return { toArray: () => [], rowsWritten: 0 };
			}
			const { changes } = db.prepare(query).run(...values);
			return { toArray: () => [], rowsWritten: Number(changes) };
		},
	} as unknown as SqlStorage;
}

const fields = (overrides: Partial<LogsRuleFields> = {}): LogsRuleFields => ({
	name: "rule",
	enabled: false,
	priority: null,
	rule_type: "path_drop",
	scope_service: null,
	scope_path_pattern: null,
	config: { patterns: ["/healthz"] },
	...overrides,
});

const backends: [string, () => LogsRulesBackend][] = [
	[
		"SQLite",
		() => {
			let ids = 0;
			return sqlLogsRules(
				nodeSql(),
				() => ({ logs_retention_days: 30, logs_pii_scrub: true }),
				() => `id-${++ids}`,
			);
		},
	],
	[
		"memory",
		() => {
			let ids = 0;
			return new MemoryLogsRules().backend(
				() => ({ logs_retention_days: 30, logs_pii_scrub: true }),
				() => `id-${++ids}`,
			);
		},
	],
];

describe.each(backends)("logs' rules, kept in %s", (_name, make) => {
	const store = () => {
		const backend = make();
		return <C extends LogsRulesCall>(call: C) => runLogsRules(backend, call);
	};

	it("put a rule made without a priority after the rest, after one at 0 too", () => {
		const call = store();
		const first = call({ op: "create", kind: "sampling", fields: fields(), by: "admin", now: 1 });
		const second = call({ op: "create", kind: "sampling", fields: fields(), by: "admin", now: 2 });
		expect([first.priority, second.priority]).toEqual([0, 1]);
		expect(first).toMatchObject({ version: 1, created_by: "admin", created_at: 1, updated_at: 1 });
	});

	it("are listed lowest priority first, then the oldest", () => {
		const call = store();
		const made = (name: string, priority: number | null, now: number) =>
			call({ op: "create", kind: "sampling", fields: fields({ name, priority }), by: "a", now });
		made("late-0", 0, 5);
		made("early-5", 5, 1);
		made("early-0", 0, 2);
		expect(call({ op: "list", kind: "sampling" }).map((rule) => rule.name)).toEqual([
			"early-0",
			"late-0",
			"early-5",
		]);
		// Each kind its own.
		expect(call({ op: "list", kind: "retention" })).toEqual([]);
	});

	it("change one version more, keeping what was not sent", () => {
		const call = store();
		const rule = call({
			op: "create",
			kind: "retention",
			fields: fields({ rule_type: null }),
			by: "a",
			now: 1,
		});
		const changed = call({
			op: "update",
			kind: "retention",
			id: rule.id,
			change: { enabled: true },
			now: 9,
		});
		expect(changed).toMatchObject({
			enabled: true,
			version: 2,
			updated_at: 9,
			created_at: 1,
			name: "rule",
		});
		expect(call({ op: "update", kind: "sampling", id: rule.id, change: {}, now: 9 })).toBeNull();
		expect(call({ op: "get", kind: "retention", id: rule.id })?.version).toBe(2);
	});

	it("reorder only by every rule, each once", () => {
		const call = store();
		const a = call({
			op: "create",
			kind: "sampling",
			fields: fields({ name: "a" }),
			by: "x",
			now: 1,
		});
		const b = call({
			op: "create",
			kind: "sampling",
			fields: fields({ name: "b" }),
			by: "x",
			now: 2,
		});
		expect(call({ op: "reorder", kind: "sampling", ids: [b.id], now: 3 })).toBeNull();
		expect(call({ op: "reorder", kind: "sampling", ids: [b.id, b.id], now: 3 })).toBeNull();
		expect(
			call({ op: "reorder", kind: "sampling", ids: [b.id, a.id, "other"], now: 3 }),
		).toBeNull();
		const ordered = call({ op: "reorder", kind: "sampling", ids: [b.id, a.id], now: 3 });
		expect(ordered?.map((rule) => [rule.name, rule.priority, rule.version])).toEqual([
			["b", 0, 2],
			["a", 1, 2],
		]);
		expect(call({ op: "list", kind: "sampling" }).map((rule) => rule.name)).toEqual(["b", "a"]);
	});

	it("delete, saying whether there was one", () => {
		const call = store();
		const rule = call({ op: "create", kind: "sampling", fields: fields(), by: "x", now: 1 });
		expect(call({ op: "delete", kind: "retention", id: rule.id })).toBe(false);
		expect(call({ op: "delete", kind: "sampling", id: rule.id })).toBe(true);
		expect(call({ op: "delete", kind: "sampling", id: rule.id })).toBe(false);
		expect(call({ op: "list", kind: "sampling" })).toEqual([]);
	});

	it("give intake the enabled rules, in order, and the settings it applies", () => {
		const call = store();
		call({ op: "create", kind: "sampling", fields: fields({ name: "off" }), by: "x", now: 1 });
		const on = call({
			op: "create",
			kind: "sampling",
			fields: fields({ name: "on", enabled: true, scope_service: "api" }),
			by: "x",
			now: 2,
		});
		const kept = call({
			op: "create",
			kind: "retention",
			fields: fields({
				enabled: true,
				rule_type: null,
				config: { retention_days: 30, filters: [] },
			}),
			by: "x",
			now: 3,
		});
		expect(call({ op: "document" })).toEqual({
			retention_days: 30,
			pii_scrub: true,
			sampling: [
				{
					id: on.id,
					rule_type: "path_drop",
					scope_service: "api",
					scope_path_pattern: null,
					config: { patterns: ["/healthz"] },
					version: 1,
				},
			],
			retention: [{ id: kept.id, config: { retention_days: 30, filters: [] }, version: 1 }],
		});
	});
});
