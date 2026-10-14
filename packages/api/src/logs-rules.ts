/**
 * Logs' drop, sampling and retention rules, and the project's logs
 * settings (API.md §5.23), as PostHog's logs API keeps them
 * (`products/logs/backend/presentation/views/sampling_api.py`,
 * `retention_api.py` and `filter_group_validation.py`, and
 * `posthog/api/team.py`'s `validate_logs_settings` with
 * `posthog/models/team/logs_retention.py`, at `019dfc5109`): each refused
 * in PostHog's words, its `filter_group` this API's `filters`, and its team
 * this project. Kept in the project's flags object; intake reads them
 * (`@plovent/logs`).
 *
 * Refused here where PostHog takes and ignores them: a non-empty
 * `scope_attribute_filters`, `filters` on a `severity_sampling` rule, a
 * `config` its compiler would coerce or leave out (an unknown level, type
 * or key, a rate outside 0 to 1, a pattern RE2 cannot compile), and a 101st
 * enabled rule of a kind.
 */

import {
	type FlagStore,
	type LogsRuleChange,
	type LogsRuleFields,
	type LogsRuleKind,
	type StoredLogsRule,
} from "@plovent/flags";
import {
	asGroup,
	daysOf,
	DEFAULT_MAX_RETENTION_DAYS,
	type FilterGroup,
	filterGroupHasEmptyGroup,
	filterGroupHasOversizedValue,
	filterGroupNodeCount,
	filterGroupValueCount,
	type FilterLeaf,
	filtersDepth,
	forgetLogsDocument,
	LOG_COLUMNS,
	MAX_BURST_KB,
	MAX_BURST_LOGS,
	MAX_FILTER_DEPTH,
	MAX_FILTER_NODES,
	MAX_FILTER_VALUE_LENGTH,
	MAX_FILTER_VALUES,
	MAX_KB_PER_SECOND,
	MAX_LOGS_PER_SECOND,
	patternProblem,
	retentionDaysError,
	retentionUpdateThrottleError,
} from "@plovent/logs/portable";
import * as v from "valibot";
import { invalid, json, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import {
	LogRuleFilters,
	LogsRetentionRuleChange,
	LogsRetentionRuleRequest,
	LogsRuleReorder,
	LogsSamplingRuleChange,
	LogsSamplingRuleRequest,
} from "./schema.ts";
import { uuidOf } from "./surveys.ts";
import { iso } from "./time.ts";

/** What a handler here reads of the request. */
export interface LogsRulesAsked {
	id: string;
	env: { PROJECT_ID?: string; LOGS_MAX_RETENTION_DAYS?: string | number };
	options: { flags?: FlagStore; flagsCache?: Cache };
	caller: { id: string };
	now: () => number;
}

/** Enabled rules of a kind a project keeps: what intake matches every record against. */
export const MAX_ENABLED_LOGS_RULES = 100;

const NOUN: Record<LogsRuleKind, string> = {
	sampling: "sampling rule",
	retention: "retention rule",
};

const LISTED: Record<LogsRuleKind, string> = {
	sampling: "sampling_rules",
	retention: "retention_rules",
};

/** The deployment's cap on how long log records are kept: `LOGS_MAX_RETENTION_DAYS`, 30 unless set. */
export function maxRetentionDaysOf(env: LogsRulesAsked["env"]): number {
	return daysOf(env.LOGS_MAX_RETENTION_DAYS, DEFAULT_MAX_RETENTION_DAYS);
}

function storeOf(a: Pick<LogsRulesAsked, "options">): FlagStore {
	if (!a.options.flags) {
		throw notConfigured(
			"logs' rules live in the FLAGS Durable Object, which this deployment has not bound",
		);
	}
	return a.options.flags;
}

const noRule = (kind: LogsRuleKind, id: string) =>
	notFound(`there is no ${NOUN[kind]} with the id ${id}`);

function ruleIdOf(kind: LogsRuleKind, raw: string): string {
	const id = uuidOf(raw);
	if (!id) throw noRule(kind, raw);
	return id;
}

/** A rule as PostHog's serializers give it, its maker a token. */
export function logsRuleJson(rule: StoredLogsRule) {
	const kept = {
		version: rule.version,
		created_by: rule.created_by,
		created_at: iso(rule.created_at),
		updated_at: iso(rule.updated_at),
	};
	const named = { id: rule.id, name: rule.name, enabled: rule.enabled, priority: rule.priority };
	return rule.kind === "sampling"
		? {
				...named,
				rule_type: rule.rule_type,
				scope_service: rule.scope_service,
				scope_path_pattern: rule.scope_path_pattern,
				scope_attribute_filters: [],
				config: rule.config,
				...kept,
			}
		: { ...named, config: rule.config, ...kept };
}

const projectOf = (env: LogsRulesAsked["env"]) => env.PROJECT_ID ?? "default";

/** Intake's copies of the rules dropped where this change was made: elsewhere within 30 seconds. */
async function forget(a: LogsRulesAsked): Promise<void> {
	await forgetLogsDocument(projectOf(a.env), a.options.flagsCache);
}

// ---------------------------------------------------------------------------
// Filters.

const FiltersAt = v.object({ config: v.object({ filters: LogRuleFilters }) });

function isGroup(node: FilterLeaf | FilterGroup): node is FilterGroup {
	return Array.isArray((node as FilterGroup).values);
}

/**
 * A rule's `filters`, checked as PostHog checks a rule's `filter_group`:
 * their depth before anything recurses, their shape, then the nodes, values
 * and a value's length; with `vacuous`, a group holding no filter. And here
 * besides: a `log` filter's column, and each `regex` RE2's.
 */
function checkFilters(filters: unknown, vacuous: boolean): void {
	const attr = "config.filters";
	if (filtersDepth(filters) > MAX_FILTER_DEPTH) {
		throw invalid(
			"invalid_value",
			`filters are nested too deeply (max depth ${MAX_FILTER_DEPTH}).`,
			attr,
		);
	}
	const parsed = v.safeParse(FiltersAt, { config: { filters } });
	if (!parsed.success) throw problemOf(parsed.issues, "a rule's filters");
	const group = asGroup(filters) as FilterGroup;
	if (filterGroupNodeCount(group) > MAX_FILTER_NODES) {
		throw invalid(
			"invalid_value",
			`filters have too many nodes (max ${MAX_FILTER_NODES} groups + leaves).`,
			attr,
		);
	}
	if (filterGroupValueCount(group) > MAX_FILTER_VALUES) {
		throw invalid(
			"invalid_value",
			`filters have too many filter values (max ${MAX_FILTER_VALUES} across all filters).`,
			attr,
		);
	}
	if (filterGroupHasOversizedValue(group)) {
		throw invalid(
			"invalid_value",
			`filters contain a value longer than ${MAX_FILTER_VALUE_LENGTH} characters.`,
			attr,
		);
	}
	if (vacuous && filterGroupHasEmptyGroup(group)) {
		throw invalid(
			"invalid_value",
			"Every group in filters must contain at least one filter — an empty group never matches, so the rule would never apply. For rate_limit rules, omit filters entirely to cap all matching logs.",
			attr,
		);
	}
	const leaves = (node: FilterLeaf | FilterGroup): FilterLeaf[] =>
		isGroup(node) ? node.values.flatMap(leaves) : [node];
	for (const leaf of leaves(group)) {
		if (leaf.type === "log" && !Object.hasOwn(LOG_COLUMNS, leaf.key)) {
			throw invalid(
				"invalid_value",
				"a `log` filter reads a record's `message`, `severity_level`, `service_name`, `trace_id`, `span_id`, `event_name` or `instrumentation_scope`",
				attr,
			);
		}
		if (leaf.operator !== "regex" && leaf.operator !== "not_regex") continue;
		for (const value of [leaf.value].flat()) {
			if (value === undefined || value === null) continue;
			const problem = patternProblem(String(value), "is");
			if (problem) {
				throw invalid(
					"invalid_value",
					`\`${String(value)}\` is not a pattern RE2 compiles, so it would never match: ${problem}`,
					attr,
				);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// A drop or sampling rule's config, by its type.

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Python's `isinstance(x, int)` of a JSON value, a bool not one. */
const isInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value);

const CONFIG_KEYS: Record<string, readonly string[]> = {
	path_drop: ["patterns", "match_attribute_key", "filters", "always_keep"],
	rate_limit: [
		"logs_per_second",
		"burst_logs",
		"kb_per_second",
		"burst_kb",
		"filters",
		"always_keep",
	],
	severity_sampling: ["actions", "always_keep"],
	retention: ["retention_days", "filters"],
};

/** A key a type's config does not take: PostHog's `filter_group` named for what it is here. */
function unknownKeys(config: Record<string, unknown>, type: string, what: string): void {
	for (const key of Object.keys(config)) {
		if ((CONFIG_KEYS[type] as readonly string[]).includes(key)) continue;
		if (key === "filter_group") {
			throw invalid(
				"unknown_field",
				"this API's rules take `filters`, the shape a `logs` question's take (§5.23), not PostHog's `filter_group`",
				"config.filter_group",
			);
		}
		if (key === "filters" && type === "severity_sampling") {
			throw invalid(
				"invalid_value",
				"a severity_sampling rule does not read `filters`: it decides every record its service and path scope it, as PostHog's does; scope it with `scope_service` and `scope_path_pattern`",
				"config.filters",
			);
		}
		throw invalid(
			"unknown_field",
			`${what}'s \`config\` does not take \`${key}\``,
			`config.${key}`,
		);
	}
}

function pattern(value: string, attr: string): void {
	const problem = patternProblem(value);
	if (problem) {
		throw invalid(
			"invalid_value",
			`\`${value}\` is not a pattern RE2 compiles, so it would never match: ${problem}`,
			attr,
		);
	}
}

/** PostHog's `_validate_rate_limit_config`, in its words. */
function checkRateLimit(config: Record<string, unknown>): void {
	const hasLines = "logs_per_second" in config;
	const hasKb = "kb_per_second" in config;
	if (hasLines && hasKb) {
		throw invalid(
			"invalid_value",
			"Set either `logs_per_second` or `kb_per_second` on a rate_limit rule, not both.",
			"config",
		);
	}
	if (!hasLines && !hasKb) {
		throw invalid(
			"invalid_value",
			"rate_limit rules require either `logs_per_second` or `kb_per_second`.",
			"config",
		);
	}
	const [rate, burst, most, mostBurst, rateWords, rangeWords, burstUnit] = hasKb
		? ([
				"kb_per_second",
				"burst_kb",
				MAX_KB_PER_SECOND,
				MAX_BURST_KB,
				"Must be an integer (kilobytes per second sustained).",
				`Must be between 1 KB/s and ${MAX_KB_PER_SECOND} KB/s (1 GB/s) inclusive.`,
				"KB",
			] as const)
		: ([
				"logs_per_second",
				"burst_logs",
				MAX_LOGS_PER_SECOND,
				MAX_BURST_LOGS,
				"Must be an integer (logs per second sustained).",
				`Must be between 1 and ${MAX_LOGS_PER_SECOND} logs/sec inclusive.`,
				"logs",
			] as const);
	const perSecond = config[rate];
	if (!isInt(perSecond)) throw invalid("invalid_value", rateWords, `config.${rate}`);
	if (perSecond < 1 || perSecond > most)
		throw invalid("invalid_value", rangeWords, `config.${rate}`);
	const burstValue = config[burst];
	if (burstValue === undefined || burstValue === null) return;
	if (!isInt(burstValue)) {
		throw invalid("invalid_value", "Must be an integer when provided.", `config.${burst}`);
	}
	if (burstValue < perSecond) {
		throw invalid("invalid_value", `Must be greater than or equal to ${rate}.`, `config.${burst}`);
	}
	if (burstValue > mostBurst) {
		throw invalid("invalid_value", `Must be at most ${mostBurst} ${burstUnit}.`, `config.${burst}`);
	}
}

const LEVELS = new Set(["DEBUG", "INFO", "WARN", "ERROR"]);

/** A severity_sampling rule's `actions`, refused where PostHog's compiler would take something else. */
function checkActions(actions: unknown): void {
	if (actions === undefined) return;
	if (!isObject(actions)) {
		throw invalid(
			"invalid_value",
			"`actions` is an object of `DEBUG`, `INFO`, `WARN` and `ERROR`, each an action",
			"config.actions",
		);
	}
	for (const [level, action] of Object.entries(actions)) {
		const at = `config.actions.${level}`;
		if (!LEVELS.has(level)) {
			throw invalid(
				"unknown_field",
				`\`${level}\` is no level a rule samples: \`DEBUG\` (trace and debug), \`INFO\`, \`WARN\` or \`ERROR\` (error and fatal)`,
				at,
			);
		}
		if (!isObject(action)) {
			throw invalid(
				"invalid_value",
				'an action is `{"type": "keep"}`, `{"type": "drop"}` or `{"type": "sample", "rate": …}`',
				at,
			);
		}
		const { type, rate, ...rest } = action;
		const extra = Object.keys(rest)[0];
		if (extra !== undefined) {
			throw invalid("unknown_field", `an action does not take \`${extra}\``, `${at}.${extra}`);
		}
		if (type === "keep" || type === "drop") {
			if (rate !== undefined) {
				throw invalid("unknown_field", `a \`${type}\` action takes no \`rate\``, `${at}.rate`);
			}
			continue;
		}
		if (type !== "sample") {
			throw invalid(
				"invalid_value",
				"an action's `type` is `keep`, `drop` or `sample`",
				`${at}.type`,
			);
		}
		if (typeof rate !== "number" || !(rate >= 0 && rate <= 1)) {
			throw invalid(
				"invalid_value",
				"a `sample` action keeps a `rate` of its records, from 0 to 1",
				`${at}.rate`,
			);
		}
	}
}

/** `always_keep`, on any rule: refused where PostHog's compiler would leave a part out. */
function checkAlwaysKeep(alwaysKeep: unknown): void {
	if (alwaysKeep === undefined) return;
	const at = "config.always_keep";
	if (!isObject(alwaysKeep)) {
		throw invalid(
			"invalid_value",
			"`always_keep` is an object: `status_gte`, `latency_ms_gt` and `attribute_predicates`",
			at,
		);
	}
	for (const [key, value] of Object.entries(alwaysKeep)) {
		if (key === "status_gte" || key === "latency_ms_gt") {
			if (typeof value !== "number" || !Number.isFinite(value)) {
				throw invalid("invalid_value", `\`${key}\` is a number`, `${at}.${key}`);
			}
			continue;
		}
		if (key !== "attribute_predicates") {
			throw invalid("unknown_field", `\`always_keep\` does not take \`${key}\``, `${at}.${key}`);
		}
		if (!Array.isArray(value)) {
			throw invalid(
				"invalid_value",
				"`attribute_predicates` is a list of `{key, op, value}`",
				`${at}.attribute_predicates`,
			);
		}
		for (const [i, predicate] of value.entries()) {
			const here = `${at}.attribute_predicates[${i}]`;
			if (!isObject(predicate)) {
				throw invalid("invalid_value", "a predicate is `{key, op, value}`", here);
			}
			const { key: name, op, value: compared, ...rest } = predicate;
			const extra = Object.keys(rest)[0];
			if (extra !== undefined) {
				throw invalid(
					"unknown_field",
					`a predicate does not take \`${extra}\``,
					`${here}.${extra}`,
				);
			}
			if (typeof name !== "string" || name === "") {
				throw invalid("invalid_value", "a predicate's `key` names an attribute", `${here}.key`);
			}
			if (op !== "exists" && op !== "eq" && op !== "ne") {
				throw invalid(
					"invalid_value",
					"a predicate's `op` is `exists`, `eq` or `ne`",
					`${here}.op`,
				);
			}
			if (op === "exists" ? compared !== undefined : typeof compared !== "string") {
				throw invalid(
					"invalid_value",
					op === "exists"
						? "`exists` compares no value"
						: `\`${op}\` compares an attribute with a \`value\`, text`,
					`${here}.value`,
				);
			}
		}
	}
}

/**
 * A drop or sampling rule's config for its type, in PostHog's words where
 * its serializer checks, and refused here where its compiler would coerce.
 * Groups with no filter are refused only where the config is sent: a change
 * of something else to a rule kept with one is taken, as PostHog's is.
 */
function checkSamplingConfig(type: string, config: unknown, sent: boolean): void {
	if (!isObject(config)) {
		throw invalid("invalid_value", `${type} rules require config to be a JSON object.`, "config");
	}
	unknownKeys(config, type, `a ${type} rule`);
	if (type === "path_drop") {
		const patterns = config.patterns;
		if (patterns !== undefined && patterns !== null) {
			if (!Array.isArray(patterns)) {
				throw invalid("invalid_value", "patterns must be a list of strings.", "config.patterns");
			}
			for (const [i, p] of patterns.entries()) {
				if (typeof p !== "string") {
					throw invalid("invalid_value", "Each pattern must be a string.", `config.patterns[${i}]`);
				}
				pattern(p, `config.patterns[${i}]`);
			}
		}
		const mak = config.match_attribute_key;
		if (mak !== undefined && mak !== null && mak !== "" && typeof mak !== "string") {
			throw invalid(
				"invalid_value",
				"Must be a string when provided.",
				"config.match_attribute_key",
			);
		}
	}
	// None, as PostHog's `filter_group` takes null: a rate limit then limits every record it scopes.
	const filtered = config.filters !== undefined && config.filters !== null;
	if ((type === "path_drop" || type === "rate_limit") && filtered) {
		checkFilters(config.filters, sent);
	}
	if (type === "rate_limit") checkRateLimit(config);
	if (type === "severity_sampling") checkActions(config.actions);
	checkAlwaysKeep(config.always_keep);
}

// ---------------------------------------------------------------------------
// A retention rule's config.

/**
 * A retention rule's config, as PostHog's serializer checks it: its days an
 * integer, a tier under the deployment's cap where they changed, and its
 * filters required, of PostHog's shape and size.
 */
function checkRetentionConfig(
	config: unknown,
	stored: Record<string, unknown> | null,
	cap: number,
): void {
	if (!isObject(config)) throw invalid("invalid_value", "config must be a JSON object.", "config");
	unknownKeys(config, "retention", "a retention rule");
	const days = config.retention_days;
	if (!isInt(days)) throw invalid("invalid_value", "Must be an integer.", "config.retention_days");
	// Only a changed period is checked: a rule kept at days past a lowered cap is still enabled.
	if (days !== stored?.retention_days) {
		const error = retentionDaysError(days, cap);
		if (error) throw invalid("invalid_value", error, "config.retention_days");
	}
	if (config.filters === undefined || config.filters === null) {
		throw invalid("invalid_value", "A retention rule requires filters.", "config.filters");
	}
	checkFilters(config.filters, false);
}

// ---------------------------------------------------------------------------
// Handlers.

/** The enabled rules of a kind under the cap, once `adding` more are. */
async function underEnabledCap(
	store: FlagStore,
	kind: LogsRuleKind,
	adding: number,
): Promise<void> {
	if (adding === 0) return;
	const enabled = (await store.logsRules({ op: "list", kind })).filter((rule) => rule.enabled);
	if (enabled.length + adding > MAX_ENABLED_LOGS_RULES) {
		throw invalid(
			"limit_exceeded",
			`A project has at most ${MAX_ENABLED_LOGS_RULES} enabled ${NOUN[kind]}s: intake matches every record against each.`,
			"enabled",
		);
	}
}

export async function listLogsRules(a: LogsRulesAsked, kind: LogsRuleKind): Promise<Response> {
	const rules = await storeOf(a).logsRules({ op: "list", kind });
	return json({ [LISTED[kind]]: rules.map(logsRuleJson) });
}

export async function logsRule(a: LogsRulesAsked, kind: LogsRuleKind): Promise<Response> {
	const id = ruleIdOf(kind, a.id);
	const rule = await storeOf(a).logsRules({ op: "get", kind, id });
	if (!rule) throw noRule(kind, a.id);
	return json(logsRuleJson(rule));
}

export async function createLogsRule(
	a: LogsRulesAsked,
	kind: LogsRuleKind,
	body: unknown,
): Promise<Response> {
	const store = storeOf(a);
	let fields: LogsRuleFields;
	if (kind === "sampling") {
		const parsed = v.safeParse(LogsSamplingRuleRequest, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a sampling rule");
		const sent = parsed.output;
		refuseAttributeFilters(sent.scope_attribute_filters);
		if (sent.scope_path_pattern) pattern(sent.scope_path_pattern, "scope_path_pattern");
		checkSamplingConfig(sent.rule_type, sent.config, true);
		fields = {
			name: sent.name,
			enabled: sent.enabled ?? false,
			priority: sent.priority ?? null,
			rule_type: sent.rule_type,
			scope_service: sent.scope_service ?? null,
			scope_path_pattern: sent.scope_path_pattern ?? null,
			config: sent.config,
		};
	} else {
		const parsed = v.safeParse(LogsRetentionRuleRequest, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a retention rule");
		const sent = parsed.output;
		checkRetentionConfig(sent.config, null, maxRetentionDaysOf(a.env));
		fields = {
			name: sent.name,
			enabled: sent.enabled ?? false,
			priority: sent.priority ?? null,
			rule_type: null,
			scope_service: null,
			scope_path_pattern: null,
			config: sent.config,
		};
	}
	await underEnabledCap(store, kind, fields.enabled ? 1 : 0);
	const rule = await store.logsRules({ op: "create", kind, fields, by: a.caller.id, now: a.now() });
	await forget(a);
	return json(logsRuleJson(rule), 201);
}

/** PostHog's `scope_attribute_filters`, stored and never read: refused unless empty. */
function refuseAttributeFilters(filters: unknown[] | undefined): void {
	if (filters === undefined || filters.length === 0) return;
	throw invalid(
		"invalid_value",
		"PostHog keeps `scope_attribute_filters` and its workers never read them, so a rule would apply where they say it does not: scope a rule with `filters` in its config",
		"scope_attribute_filters",
	);
}

export async function updateLogsRule(
	a: LogsRulesAsked,
	kind: LogsRuleKind,
	body: unknown,
): Promise<Response> {
	const id = ruleIdOf(kind, a.id);
	const store = storeOf(a);
	const rule = await store.logsRules({ op: "get", kind, id });
	if (!rule) throw noRule(kind, a.id);
	let change: LogsRuleChange;
	if (kind === "sampling") {
		const parsed = v.safeParse(LogsSamplingRuleChange, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a sampling rule");
		const sent = parsed.output;
		refuseAttributeFilters(sent.scope_attribute_filters);
		if (sent.scope_path_pattern) pattern(sent.scope_path_pattern, "scope_path_pattern");
		// The config kept, or sent, for the type kept, or sent: its groups checked only where sent.
		checkSamplingConfig(
			sent.rule_type ?? rule.rule_type ?? "",
			sent.config ?? rule.config,
			sent.config !== undefined,
		);
		change = {
			...(sent.name === undefined ? {} : { name: sent.name }),
			...(sent.enabled === undefined ? {} : { enabled: sent.enabled }),
			...(sent.priority === undefined || sent.priority === null ? {} : { priority: sent.priority }),
			...(sent.rule_type === undefined ? {} : { rule_type: sent.rule_type }),
			...(sent.scope_service === undefined ? {} : { scope_service: sent.scope_service }),
			...(sent.scope_path_pattern === undefined
				? {}
				: { scope_path_pattern: sent.scope_path_pattern }),
			...(sent.config === undefined ? {} : { config: sent.config }),
		};
	} else {
		const parsed = v.safeParse(LogsRetentionRuleChange, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a retention rule");
		const sent = parsed.output;
		checkRetentionConfig(sent.config ?? rule.config, rule.config, maxRetentionDaysOf(a.env));
		change = {
			...(sent.name === undefined ? {} : { name: sent.name }),
			...(sent.enabled === undefined ? {} : { enabled: sent.enabled }),
			// A null priority keeps the one kept, as PostHog's retention rules do.
			...(sent.priority === undefined || sent.priority === null ? {} : { priority: sent.priority }),
			...(sent.config === undefined ? {} : { config: sent.config }),
		};
	}
	await underEnabledCap(store, kind, change.enabled === true && !rule.enabled ? 1 : 0);
	const changed = await store.logsRules({ op: "update", kind, id, change, now: a.now() });
	if (!changed) throw noRule(kind, a.id);
	await forget(a);
	return json(logsRuleJson(changed));
}

export async function deleteLogsRule(a: LogsRulesAsked, kind: LogsRuleKind): Promise<Response> {
	const id = ruleIdOf(kind, a.id);
	if (!(await storeOf(a).logsRules({ op: "delete", kind, id }))) throw noRule(kind, a.id);
	await forget(a);
	return new Response(null, { status: 204 });
}

export async function reorderLogsRules(
	a: LogsRulesAsked,
	kind: LogsRuleKind,
	body: unknown,
): Promise<Response> {
	const parsed = v.safeParse(LogsRuleReorder, body);
	if (!parsed.success) throw problemOf(parsed.issues, "an order of rules");
	const ids = parsed.output.ordered_ids.map((raw, i) => {
		const id = uuidOf(raw);
		if (!id) throw invalid("invalid_value", "Must be a valid UUID.", `ordered_ids[${i}]`);
		return id;
	});
	const rules = await storeOf(a).logsRules({ op: "reorder", kind, ids, now: a.now() });
	if (!rules) {
		throw invalid(
			"invalid_value",
			`ordered_ids must list every ${NOUN[kind]} for this project exactly once.`,
			"ordered_ids",
		);
	}
	await forget(a);
	return json({ [LISTED[kind]]: rules.map(logsRuleJson) });
}

// ---------------------------------------------------------------------------
// The project's logs settings.

/** PostHog's `logs_settings`, as this API's settings name them. */
const LOGS_SETTINGS = ["logs_capture_console_logs", "logs_retention_days", "logs_pii_scrub"];

/**
 * A change to the logs settings, checked as PostHog's team serializer
 * checks its `logs_settings`: the period, where it changed, a tier under
 * the deployment's cap; and, where the project has logs settings of its
 * own already, changed at most once a day, the change stamped. What to keep
 * with it: `logs_retention_updated_at`, where stamped.
 */
export function logsSettingsChange(
	change: { logs_retention_days?: number | null; logs_pii_scrub?: boolean },
	stored: Readonly<Record<string, unknown>>,
	now: number,
	cap: number,
): Record<string, unknown> {
	const next = change.logs_retention_days;
	if (next === undefined || next === null) return {};
	const old = typeof stored.logs_retention_days === "number" ? stored.logs_retention_days : null;
	if (next === old) return {};
	const error = retentionDaysError(next, cap, "logs_retention_days");
	if (error) throw invalid("invalid_value", error, "logs_retention_days");
	if (!LOGS_SETTINGS.some((key) => Object.hasOwn(stored, key))) return {};
	const last = stored.logs_retention_updated_at;
	const throttle = retentionUpdateThrottleError(typeof last === "string" ? last : null, now);
	if (throttle) throw invalid("invalid_value", throttle, "logs_retention_days");
	return { logs_retention_updated_at: iso(now) };
}

/** Whether a change touches what intake reads: its copies are dropped then. */
export function changesLogsIntake(change: Readonly<Record<string, unknown>>): boolean {
	return change.logs_retention_days !== undefined || change.logs_pii_scrub !== undefined;
}

/** Intake's copies of a project's settings dropped, after they changed here. */
export async function forgetLogsSettings(
	a: Pick<LogsRulesAsked, "env" | "options">,
): Promise<void> {
	await forgetLogsDocument(projectOf(a.env), a.options.flagsCache);
}
