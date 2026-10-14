/**
 * Logs' drop, sampling and retention rules, kept in the project's flags
 * object beside its settings (API.md §5.23), as PostHog keeps them in its
 * `LogsExclusionRule` and `LogsRetentionRule` models
 * (`products/logs/backend/models.py` at `019dfc5109`): each with its name,
 * whether it is on, its order, its type and scope (drop and sampling rules),
 * its `config`, and a version one more with each change. The API checks a
 * rule before it is kept (`@plovent/api`'s `logs-rules.ts`); intake reads the
 * enabled ones, in order, as one document with the settings it applies
 * (`logsDocument`, `@plovent/logs`).
 *
 * Order is `priority`, the lowest first, then the oldest, as PostHog's
 * workers read them. A rule made without a priority comes after the rest.
 */

/** Drop and sampling rules, or retention rules. */
export type LogsRuleKind = "sampling" | "retention";

export const LOGS_RULE_KINDS: readonly LogsRuleKind[] = ["sampling", "retention"];

export interface StoredLogsRule {
	id: string;
	kind: LogsRuleKind;
	name: string;
	enabled: boolean;
	priority: number;
	/** A drop or sampling rule's: `severity_sampling`, `path_drop` or `rate_limit`; null for retention. */
	rule_type: string | null;
	scope_service: string | null;
	scope_path_pattern: string | null;
	config: Record<string, unknown>;
	version: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
	created_at: number;
	updated_at: number;
}

/** What a rule is made from: checked already. A null priority puts it after the rest. */
export interface LogsRuleFields {
	name: string;
	enabled: boolean;
	priority: number | null;
	rule_type: string | null;
	scope_service: string | null;
	scope_path_pattern: string | null;
	config: Record<string, unknown>;
}

/** What a change sends, checked already; the rest is kept. */
export type LogsRuleChange = Partial<Omit<LogsRuleFields, "priority">> & { priority?: number };

/** What intake reads of a project's logs rules and settings. */
export interface LogsDocumentRead {
	/** The project's `logs_retention_days`; null for the deployment's. */
	retention_days: number | null;
	pii_scrub: boolean;
	/** The enabled drop and sampling rules, in order. */
	sampling: {
		id: string;
		rule_type: string;
		scope_service: string | null;
		scope_path_pattern: string | null;
		config: Record<string, unknown>;
		version: number;
	}[];
	/** The enabled retention rules, in order. */
	retention: { id: string; config: Record<string, unknown>; version: number }[];
}

const TABLES: Record<LogsRuleKind, string> = {
	sampling: "logs_sampling_rules",
	retention: "logs_retention_rules",
};

/** The two tables: each rule as a document, with what orders them beside it. */
export const LOGS_RULES_SCHEMA = `
CREATE TABLE IF NOT EXISTS logs_sampling_rules (
	id TEXT PRIMARY KEY,
	priority INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs_retention_rules (
	id TEXT PRIMARY KEY,
	priority INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
`;

/** Lowest priority first, then the oldest, then by id. */
export function inOrder(a: StoredLogsRule, b: StoredLogsRule): number {
	return (
		a.priority - b.priority ||
		a.created_at - b.created_at ||
		(a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
	);
}

/** A rule made now, as kept: after every other unless its priority says. */
export function madeRule(
	kind: LogsRuleKind,
	fields: LogsRuleFields,
	existing: readonly StoredLogsRule[],
	id: string,
	by: string,
	now: number,
): StoredLogsRule {
	// After a rule at 0 too: PostHog's drop rules take `max or -1`, and so take 0 again.
	const last = existing.reduce((most, rule) => Math.max(most, rule.priority), -1);
	return {
		id,
		kind,
		name: fields.name,
		enabled: fields.enabled,
		priority: fields.priority ?? last + 1,
		rule_type: fields.rule_type,
		scope_service: fields.scope_service,
		scope_path_pattern: fields.scope_path_pattern,
		config: fields.config,
		version: 1,
		created_by: by,
		created_at: now,
		updated_at: now,
	};
}

/** A rule changed: what was sent replaces its own, the version one more. */
export function changedRule(
	rule: StoredLogsRule,
	change: LogsRuleChange,
	now: number,
): StoredLogsRule {
	return {
		...rule,
		...(change.name === undefined ? {} : { name: change.name }),
		...(change.enabled === undefined ? {} : { enabled: change.enabled }),
		...(change.priority === undefined ? {} : { priority: change.priority }),
		...(change.rule_type === undefined ? {} : { rule_type: change.rule_type }),
		...(change.scope_service === undefined ? {} : { scope_service: change.scope_service }),
		...(change.scope_path_pattern === undefined
			? {}
			: { scope_path_pattern: change.scope_path_pattern }),
		...(change.config === undefined ? {} : { config: change.config }),
		version: rule.version + 1,
		updated_at: now,
	};
}

/** Whether `ids` names each rule once, and no other. */
function namesEach(rules: readonly StoredLogsRule[], ids: readonly string[]): boolean {
	const own = new Set(rules.map((rule) => rule.id));
	return (
		ids.length === own.size && new Set(ids).size === ids.length && ids.every((id) => own.has(id))
	);
}

/** The rules reordered as `ids` lists them, priorities 0 on, each version one more. */
export function reordered(
	rules: readonly StoredLogsRule[],
	ids: readonly string[],
	now: number,
): StoredLogsRule[] | null {
	if (!namesEach(rules, ids)) return null;
	const byId = new Map(rules.map((rule) => [rule.id, rule]));
	return ids.map((id, index) => {
		const rule = byId.get(id) as StoredLogsRule;
		return { ...rule, priority: index, version: rule.version + 1, updated_at: now };
	});
}

/** What intake reads, from the rules of each kind in order and the project's settings. */
export function documentOf(
	sampling: readonly StoredLogsRule[],
	retention: readonly StoredLogsRule[],
	settings: Readonly<Record<string, unknown>>,
): LogsDocumentRead {
	const days = settings.logs_retention_days;
	return {
		retention_days: typeof days === "number" ? days : null,
		pii_scrub: settings.logs_pii_scrub === true,
		sampling: sampling
			.filter((rule) => rule.enabled)
			.map((rule) => ({
				id: rule.id,
				rule_type: rule.rule_type ?? "",
				scope_service: rule.scope_service,
				scope_path_pattern: rule.scope_path_pattern,
				config: rule.config,
				version: rule.version,
			})),
		retention: retention
			.filter((rule) => rule.enabled)
			.map((rule) => ({ id: rule.id, config: rule.config, version: rule.version })),
	};
}

/** Where a project's rules are kept: its flags object's SQLite, or memory for tests. */
export interface LogsRulesBackend {
	/** The rules of a kind, in order. */
	rules(kind: LogsRuleKind): StoredLogsRule[];
	/** Keeps rules, new or changed, together. */
	put(rules: readonly StoredLogsRule[]): void;
	/** Deletes a rule: whether there was one. */
	delete(kind: LogsRuleKind, id: string): boolean;
	/** The project's settings, as kept. */
	settings(): Readonly<Record<string, unknown>>;
	/** A new rule's id. */
	id(now: number): string;
}

/** Each call the store answers, and its answer. */
interface LogsRulesOps {
	list: { call: { kind: LogsRuleKind }; answer: StoredLogsRule[] };
	get: { call: { kind: LogsRuleKind; id: string }; answer: StoredLogsRule | null };
	create: {
		call: { kind: LogsRuleKind; fields: LogsRuleFields; by: string; now: number };
		answer: StoredLogsRule;
	};
	update: {
		call: { kind: LogsRuleKind; id: string; change: LogsRuleChange; now: number };
		answer: StoredLogsRule | null;
	};
	delete: { call: { kind: LogsRuleKind; id: string }; answer: boolean };
	reorder: {
		call: { kind: LogsRuleKind; ids: string[]; now: number };
		answer: StoredLogsRule[] | null;
	};
	document: { call: Record<never, never>; answer: LogsDocumentRead };
}

/** A call to the store's logs rules: list, get, create, update, delete, reorder, or intake's document. */
export type LogsRulesCall = {
	[K in keyof LogsRulesOps]: { op: K } & LogsRulesOps[K]["call"];
}[keyof LogsRulesOps];

export type LogsRulesAnswer<C extends LogsRulesCall> = LogsRulesOps[C["op"]]["answer"];

/** A call answered, against a backend: whole, or not at all. */
export function runLogsRules<C extends LogsRulesCall>(
	backend: LogsRulesBackend,
	call: C,
): LogsRulesAnswer<C> {
	return answer(backend, call) as LogsRulesAnswer<C>;
}

function answer(backend: LogsRulesBackend, call: LogsRulesCall): unknown {
	switch (call.op) {
		case "list":
			return backend.rules(call.kind);
		case "get":
			return backend.rules(call.kind).find((rule) => rule.id === call.id) ?? null;
		case "create": {
			const rule = madeRule(
				call.kind,
				call.fields,
				backend.rules(call.kind),
				backend.id(call.now),
				call.by,
				call.now,
			);
			backend.put([rule]);
			return rule;
		}
		case "update": {
			const rule = backend.rules(call.kind).find((one) => one.id === call.id);
			if (!rule) return null;
			const changed = changedRule(rule, call.change, call.now);
			backend.put([changed]);
			return changed;
		}
		case "delete":
			return backend.delete(call.kind, call.id);
		case "reorder": {
			const rules = reordered(backend.rules(call.kind), call.ids, call.now);
			if (rules === null) return null;
			backend.put(rules);
			return rules;
		}
		case "document":
			return documentOf(backend.rules("sampling"), backend.rules("retention"), backend.settings());
	}
}

/** The tables made, once a store. */
const made = new WeakSet<SqlStorage>();

function ready(sql: SqlStorage): SqlStorage {
	if (!made.has(sql)) {
		sql.exec(LOGS_RULES_SCHEMA);
		made.add(sql);
	}
	return sql;
}

/** The flags object's SQLite as the rules' backend; `settings` its settings as kept. */
export function sqlLogsRules(
	sql: SqlStorage,
	settings: () => Readonly<Record<string, unknown>>,
	id: (now: number) => string,
): LogsRulesBackend {
	return {
		rules: (kind) =>
			ready(sql)
				.exec<{ doc: string }>(`SELECT doc FROM ${TABLES[kind]} ORDER BY priority, created_at, id`)
				.toArray()
				.map((row) => JSON.parse(row.doc) as StoredLogsRule),
		put: (rules) => {
			for (const rule of rules) {
				ready(sql).exec(
					`INSERT INTO ${TABLES[rule.kind]} (id, priority, created_at, doc) VALUES (?, ?, ?, ?)
					 ON CONFLICT (id) DO UPDATE SET priority = excluded.priority, doc = excluded.doc`,
					rule.id,
					rule.priority,
					rule.created_at,
					JSON.stringify(rule),
				);
			}
		},
		delete: (kind, ruleId) =>
			ready(sql).exec(`DELETE FROM ${TABLES[kind]} WHERE id = ?`, ruleId).rowsWritten > 0,
		settings,
		id,
	};
}

/** The rules in memory, for tests that do not need workerd. */
export class MemoryLogsRules {
	private readonly kept: Record<LogsRuleKind, StoredLogsRule[]> = { sampling: [], retention: [] };

	/** As a backend, with the store's settings and its ids. */
	backend(
		settings: () => Readonly<Record<string, unknown>>,
		id: (now: number) => string,
	): LogsRulesBackend {
		return {
			rules: (kind) => structuredClone([...this.kept[kind]].sort(inOrder)),
			put: (rules) => {
				for (const rule of rules) {
					const list = this.kept[rule.kind];
					const at = list.findIndex((one) => one.id === rule.id);
					if (at >= 0) list[at] = structuredClone(rule);
					else list.push(structuredClone(rule));
				}
			},
			delete: (kind, ruleId) => {
				const before = this.kept[kind].length;
				this.kept[kind] = this.kept[kind].filter((rule) => rule.id !== ruleId);
				return this.kept[kind].length < before;
			},
			settings,
			id,
		};
	}
}
