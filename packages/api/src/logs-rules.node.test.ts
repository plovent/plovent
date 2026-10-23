/**
 * Logs' drop, sampling and retention rules, and the logs settings, through
 * the API (API.md §5.23), held to PostHog's tests at `019dfc5109`:
 *
 * - `products/logs/backend/test/test_sampling_rules_api.py`, every case,
 *   its `filter_group`s this API's `filters`, and its malformed shapes this
 *   shape's.
 * - `products/logs/backend/test/test_retention_rules_api.py`, but for
 *   `suggest_name` (an LLM, not built): its flag and paid feature the
 *   deployment's cap, `LOGS_MAX_RETENTION_DAYS`, which refuses 400 where
 *   PostHog refuses an organisation without the feature 403.
 * - `posthog/api/test/test_team.py`'s cases of `logs_settings`' retention:
 *   tiers, the cap for the flag and feature, and the 24-hour rule. Not its
 *   JSON attribute key (JSON parsing is not built).
 *
 * And Plovent's own: what is refused here where PostHog takes and ignores
 * it, and the settings' answer.
 */

import { type LogsRuleFields, MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";

type Json = Record<string, unknown>;

/** A project, its env changeable between calls as a deployment's vars are between deploys. */
function project(vars: Partial<ApiEnv> = {}) {
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", ...vars };
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	let now = Date.parse("2025-01-01T00:00:00Z");
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			{ tokens, flags, now: () => now },
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return {
			status: response.status,
			body: (text === "" ? null : JSON.parse(text)) as Json,
			text,
		};
	};
	return {
		call,
		flags,
		env,
		travel: (to: string) => {
			now = Date.parse(to);
		},
	};
}

describe("TestLogsSamplingRulesAPI", () => {
	const base = "/v0/logs/sampling_rules";
	const payload = (overrides: Json = {}): Json => ({
		name: "Drop healthz",
		rule_type: "path_drop",
		config: { patterns: ["/healthz"] },
		scope_attribute_filters: [],
		...overrides,
	});

	it("test_create_defaults_disabled_and_priority", async () => {
		const { call } = project();
		const response = await call("POST", base, payload());
		expect(response.status, response.text).toBe(201);
		expect(response.body.enabled).toBe(false);
		expect(response.body.priority).toBe(0);
		expect(response.body.version).toBe(1);
	});

	it("test_list_scoped_to_team", async () => {
		const { call } = project();
		await call("POST", base, payload({ name: "r1" }));
		// Another project's object, and its rule.
		const other = project();
		await other.call("POST", base, payload({ name: "other" }));
		const response = await call("GET", base);
		expect(response.status).toBe(200);
		const results = response.body.sampling_rules as Json[];
		expect(results).toHaveLength(1);
		expect(results[0]?.name).toBe("r1");
	});

	it("test_reorder", async () => {
		const { call } = project();
		const a = (await call("POST", base, payload({ name: "a" }))).body;
		const b = (await call("POST", base, payload({ name: "b" }))).body;
		const r = await call("POST", `${base}/reorder`, { ordered_ids: [b.id, a.id] });
		expect(r.status, r.text).toBe(200);
		const ordered = r.body.sampling_rules as Json[];
		expect(ordered[0]?.id).toBe(b.id);
		expect(ordered[0]?.priority).toBe(0);
		expect(ordered[1]?.id).toBe(a.id);
		expect(ordered[1]?.priority).toBe(1);
	});

	it("test_create_rate_limit_without_scope_service", async () => {
		// A rate limit needs no service: its filters scope it.
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({
				name: "Cap api",
				rule_type: "rate_limit",
				scope_service: null,
				config: { logs_per_second: 100 },
			}),
		);
		expect(response.status, response.text).toBe(201);
		expect(response.body.scope_service).toBeNull();
	});

	it("test_create_rate_limit_success", async () => {
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({
				name: "Cap api",
				rule_type: "rate_limit",
				scope_service: "payment-api",
				config: { logs_per_second: 5000, burst_logs: 15000 },
			}),
		);
		expect(response.status, response.text).toBe(201);
		expect(response.body.rule_type).toBe("rate_limit");
		expect(response.body.scope_service).toBe("payment-api");
		expect((response.body.config as Json).logs_per_second).toBe(5000);
		expect((response.body.config as Json).burst_logs).toBe(15000);
	});

	it("test_create_rate_limit_kb_success", async () => {
		// KB mode: a record's cost its share of the request's bytes, as billing measures them.
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({
				name: "Cap api by bytes",
				rule_type: "rate_limit",
				scope_service: "payment-api",
				config: { kb_per_second: 500, burst_kb: 1500 },
			}),
		);
		expect(response.status, response.text).toBe(201);
		expect((response.body.config as Json).kb_per_second).toBe(500);
		expect((response.body.config as Json).burst_kb).toBe(1500);
	});

	// Close to the inverse of the successes above: each accepted shape's refusals.
	const INVALID_RATE_LIMIT_CONFIGS: [string, Json][] = [
		["both_modes_set", { logs_per_second: 100, kb_per_second: 100 }],
		["neither_mode_set", {}],
		["kb_per_second_below_min", { kb_per_second: 0 }],
		["kb_per_second_above_max", { kb_per_second: 1_000_001 }],
		["burst_kb_below_kb_per_second", { kb_per_second: 500, burst_kb: 100 }],
		["burst_kb_above_max", { kb_per_second: 1, burst_kb: 10_000_001 }],
	];

	it.each(INVALID_RATE_LIMIT_CONFIGS)(
		"test_create_rate_limit_rejects_invalid_config %s",
		async (_label, invalidConfig) => {
			const { call } = project();
			const response = await call(
				"POST",
				base,
				payload({ rule_type: "rate_limit", scope_service: "payment-api", config: invalidConfig }),
			);
			expect(response.status, response.text).toBe(400);
		},
	);

	it("test_create_path_drop_with_valid_filter_group", async () => {
		const filters = [
			{
				all: [
					{ key: "service.name", operator: "exact", value: "api", type: "log_resource_attribute" },
				],
			},
		];
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({ name: "Drop api logs", config: { patterns: [], filters } }),
		);
		expect(response.status, response.text).toBe(201);
		expect((response.body.config as Json).filters).toEqual(filters);
	});

	// Shapes this API's filters refuse, PostHog's group among them, so none reaches intake.
	const MALFORMED_FILTER_GROUPS: [string, unknown][] = [
		["filters_is_posthogs_group", { type: "AND", values: [] }],
		["filters_is_string", "not a group"],
		["filter_without_type", [{ key: "x" }]],
		["invalid_logical_operator", [{ xor: [] }]],
		["values_is_not_list", [{ any: "oops" }]],
		["inner_group_is_list", [[{ key: "x" }]]],
	];

	it.each(MALFORMED_FILTER_GROUPS)(
		"test_create_path_drop_rejects_malformed_filter_group %s",
		async (_label, malformed) => {
			const { call } = project();
			const response = await call(
				"POST",
				base,
				payload({ config: { patterns: [], filters: malformed } }),
			);
			expect(response.status, response.text).toBe(400);
			// Said of the filters; the words are this API's.
			expect(response.text).toContain("filters");
		},
	);

	it.each(MALFORMED_FILTER_GROUPS)(
		"test_patch_path_drop_rejects_malformed_filter_group %s",
		async (_label, malformed) => {
			const { call } = project();
			const create = await call("POST", base, payload());
			expect(create.status, create.text).toBe(201);
			const response = await call("PATCH", `${base}/${create.body.id}`, {
				config: { patterns: [], filters: malformed },
			});
			expect(response.status, response.text).toBe(400);
		},
	);

	// Well formed, but a group holding no filter holds of nothing: the rule would never apply.
	const leaf = {
		key: "service.name",
		operator: "exact",
		value: "api",
		type: "log_resource_attribute",
	};
	const VACUOUS_FILTER_GROUPS: [string, unknown][] = [
		["outer_empty", []],
		["inner_empty", [{ all: [] }]],
		["empty_group_beside_leaf", [{ all: [leaf, { any: [] }] }]],
	];

	it.each(
		VACUOUS_FILTER_GROUPS.flatMap(([shape, vacuous]) =>
			(
				[
					["path_drop", { patterns: [] }],
					["rate_limit", { kb_per_second: 100 }],
				] as const
			).map(([ruleType, config]) => [`${ruleType}_${shape}`, ruleType, config, vacuous] as const),
		),
	)("test_create_rejects_vacuous_filter_group %s", async (_label, ruleType, config, vacuous) => {
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({ rule_type: ruleType, config: { ...config, filters: vacuous } }),
		);
		expect(response.status, response.text).toBe(400);
		expect(response.text).toContain("at least one filter");
	});

	it("test_patch_unrelated_fields_succeeds_when_stored_filter_group_is_vacuous", async () => {
		// Kept before the check, with an empty group: a change of something else still goes through.
		const { call, flags } = project();
		const fields: LogsRuleFields = {
			name: "legacy empty group",
			enabled: true,
			priority: 0,
			rule_type: "rate_limit",
			scope_service: null,
			scope_path_pattern: null,
			config: { kb_per_second: 100, filters: [] },
		};
		const rule = await flags.logsRules({
			op: "create",
			kind: "sampling",
			fields,
			by: "admin",
			now: 0,
		});
		const response = await call("PATCH", `${base}/${rule.id}`, { enabled: false });
		expect(response.status, response.text).toBe(200);
		expect(response.body.enabled).toBe(false);
	});

	it("test_create_path_drop_rejects_filter_group_nested_too_deeply", async () => {
		// Twenty groups around a leaf, past the cap of 16.
		let node: unknown = leaf;
		for (let i = 0; i < 20; i++) node = { all: [node] };
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({ config: { patterns: [], filters: [node] } }),
		);
		expect(response.status, response.text).toBe(400);
		expect(response.text).toContain("nested too deeply");
	});

	it("test_create_path_drop_rejects_filter_group_with_too_many_nodes", async () => {
		// Shallow, but 300 leaves to match on every record: past the 256 nodes allowed.
		const leaves = Array.from({ length: 300 }, (_, i) => ({ ...leaf, value: `svc-${i}` }));
		const { call } = project();
		const response = await call(
			"POST",
			base,
			payload({ config: { patterns: [], filters: [{ all: leaves }] } }),
		);
		expect(response.status, response.text).toBe(400);
		expect(response.text).toContain("too many nodes");
	});
});

describe("what a drop or sampling rule refuses where PostHog takes and ignores it", () => {
	const base = "/v0/logs/sampling_rules";
	const severity = (actions: Json, extra: Json = {}) => ({
		name: "Sample info",
		rule_type: "severity_sampling",
		config: { actions, ...extra },
	});

	const refused = async (body: Json, attr: string, words?: string) => {
		const { call } = project();
		const response = await call("POST", base, body);
		expect(response.status, response.text).toBe(400);
		expect(response.body.attr).toBe(attr);
		if (words) expect(response.body.detail).toContain(words);
	};

	it("a non-empty scope_attribute_filters, which PostHog's workers never read", async () => {
		await refused(
			{
				name: "x",
				rule_type: "path_drop",
				config: { patterns: ["/x"] },
				scope_attribute_filters: [{ key: "http.route", op: "eq", value: "/api" }],
			},
			"scope_attribute_filters",
			"never read",
		);
	});

	it("filters on a severity_sampling rule, which decides every record it scopes", async () => {
		await refused(
			severity(
				{ INFO: { type: "drop" } },
				{ filters: [{ type: "log", key: "service_name", value: "api" }] },
			),
			"config.filters",
			"does not read `filters`",
		);
	});

	it("a severity_sampling config PostHog's compiler would coerce", async () => {
		await refused(severity({ VERBOSE: { type: "drop" } }), "config.actions.VERBOSE");
		await refused(severity({ INFO: { type: "discard" } }), "config.actions.INFO.type");
		await refused(severity({ INFO: { type: "sample" } }), "config.actions.INFO.rate");
		await refused(severity({ INFO: { type: "sample", rate: 1.5 } }), "config.actions.INFO.rate");
		await refused(severity({ INFO: { type: "drop", rate: 0.5 } }), "config.actions.INFO.rate");
		await refused(
			severity({}, { always_keep: { attribute_predicates: [{ key: "k", op: "eq" }] } }),
			"config.always_keep.attribute_predicates[0].value",
		);
		await refused(
			severity({}, { always_keep: { status_gte: "500" } }),
			"config.always_keep.status_gte",
		);
	});

	it("a pattern RE2 cannot compile, which would never match", async () => {
		await refused(
			{ name: "x", rule_type: "path_drop", config: { patterns: ["(?=lookahead)"] } },
			"config.patterns[0]",
			"RE2",
		);
		await refused(
			{ name: "x", rule_type: "path_drop", scope_path_pattern: "[unclosed", config: {} },
			"scope_path_pattern",
		);
		await refused(
			{
				name: "x",
				rule_type: "path_drop",
				config: { filters: [{ type: "log", key: "message", operator: "regex", value: "a(?!b)" }] },
			},
			"config.filters",
			"RE2",
		);
	});

	it("PostHog's `filter_group`, naming this API's `filters`", async () => {
		await refused(
			{ name: "x", rule_type: "path_drop", config: { filter_group: { type: "AND", values: [] } } },
			"config.filter_group",
			"`filters`",
		);
	});

	it("a `log` filter on no column of a record", async () => {
		await refused(
			{
				name: "x",
				rule_type: "path_drop",
				config: { filters: [{ type: "log", key: "http.route", value: "/x" }] },
			},
			"config.filters",
			"`message`",
		);
	});

	it("a 101st enabled rule of a kind", async () => {
		const { call } = project();
		for (let i = 0; i < 100; i++) {
			const made = await call("POST", base, {
				name: `r${i}`,
				rule_type: "path_drop",
				enabled: true,
				config: {},
			});
			expect(made.status, made.text).toBe(201);
		}
		const disabled = await call("POST", base, { name: "off", rule_type: "path_drop", config: {} });
		expect(disabled.status).toBe(201);
		const over = await call("POST", base, {
			name: "over",
			rule_type: "path_drop",
			enabled: true,
			config: {},
		});
		expect(over.status).toBe(400);
		expect(over.body.attr).toBe("enabled");
		const enabling = await call("PATCH", `${base}/${disabled.body.id}`, { enabled: true });
		expect(enabling.status).toBe(400);
	});

	it("takes null filters as none, as PostHog takes a null `filter_group`", async () => {
		const { call } = project();
		const made = await call("POST", base, {
			name: "Cap everything",
			rule_type: "rate_limit",
			config: { logs_per_second: 10, filters: null },
		});
		expect(made.status, made.text).toBe(201);
	});

	it("puts a rule made without a priority after one at 0, where PostHog's would take 0 again", async () => {
		const { call } = project();
		await call("POST", base, { name: "first", rule_type: "path_drop", config: {} });
		const second = await call("POST", base, { name: "second", rule_type: "path_drop", config: {} });
		expect(second.body.priority).toBe(1);
	});
});

describe("TestLogsRetentionRulesAPI", () => {
	const base = "/v0/logs/retention_rules";
	// PostHog's: one group holding none, which holds of nothing.
	const VALID_FILTER_GROUP = [{ all: [] }];
	const payload = (overrides: Json = {}): Json => ({
		name: "Keep api logs longer",
		config: { retention_days: 14, filters: VALID_FILTER_GROUP },
		...overrides,
	});

	it("test_create_defaults_disabled_and_priority", async () => {
		const { call } = project();
		const response = await call("POST", base, payload());
		expect(response.status, response.text).toBe(201);
		expect(response.body.enabled).toBe(false);
		expect(response.body.priority).toBe(0);
		expect(response.body.version).toBe(1);
		expect((response.body.config as Json).retention_days).toBe(14);
	});

	it("test_paid_tier_requires_org_entitlement", async () => {
		// The deployment's cap stands for the organisation's feature.
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 14 });
		const denied = await call(
			"POST",
			base,
			payload({ config: { retention_days: 30, filters: VALID_FILTER_GROUP } }),
		);
		expect(denied.status, denied.text).toBe(400);
		expect(((await call("GET", base)).body.retention_rules as Json[]).length).toBe(0);
		env.LOGS_MAX_RETENTION_DAYS = 30;
		const allowed = await call(
			"POST",
			base,
			payload({ config: { retention_days: 30, filters: VALID_FILTER_GROUP } }),
		);
		expect(allowed.status, allowed.text).toBe(201);
		expect((allowed.body.config as Json).retention_days).toBe(30);
	});

	it("test_custom_tier_requires_flag_and_entitlement", async () => {
		// A cap of a month is PostHog's flag off; past it, the custom tiers to the cap.
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		const flagOff = await call(
			"POST",
			base,
			payload({ config: { retention_days: 90, filters: VALID_FILTER_GROUP } }),
		);
		expect(flagOff.status, flagOff.text).toBe(400);
		env.LOGS_MAX_RETENTION_DAYS = 90;
		const allowed = await call(
			"POST",
			base,
			payload({ config: { retention_days: 90, filters: VALID_FILTER_GROUP } }),
		);
		expect(allowed.status, allowed.text).toBe(201);
		expect((allowed.body.config as Json).retention_days).toBe(90);
		// Past the cap, where PostHog's organisation lacks the feature: 400 here, 403 there.
		const denied = await call(
			"POST",
			base,
			payload({ config: { retention_days: 360, filters: VALID_FILTER_GROUP } }),
		);
		expect(denied.status, denied.text).toBe(400);
	});

	it("test_partial_update_keeps_stored_custom_period_when_flag_and_feature_are_gone", async () => {
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 90 });
		const rule = (
			await call(
				"POST",
				base,
				payload({ config: { retention_days: 90, filters: VALID_FILTER_GROUP } }),
			)
		).body;
		env.LOGS_MAX_RETENTION_DAYS = 30;
		const enabled = await call("PATCH", `${base}/${rule.id}`, { enabled: true });
		expect(enabled.status, enabled.text).toBe(200);
		expect(enabled.body.enabled).toBe(true);
		expect((enabled.body.config as Json).retention_days).toBe(90);
		// A changed period is still checked.
		const changed = await call("PATCH", `${base}/${rule.id}`, {
			config: { retention_days: 180, filters: VALID_FILTER_GROUP },
		});
		expect(changed.status, changed.text).toBe(400);
	});

	it("test_list_scoped_to_team", async () => {
		const { call } = project();
		await call("POST", base, payload({ name: "mine" }));
		const other = project();
		await other.call("POST", base, payload({ name: "other" }));
		const response = await call("GET", base);
		expect(response.status).toBe(200);
		const results = response.body.retention_rules as Json[];
		expect(results).toHaveLength(1);
		expect(results[0]?.name).toBe("mine");
	});

	it("test_reorder", async () => {
		const { call } = project();
		const a = (await call("POST", base, payload({ name: "a" }))).body;
		const b = (await call("POST", base, payload({ name: "b" }))).body;
		const r = await call("POST", `${base}/reorder`, { ordered_ids: [b.id, a.id] });
		expect(r.status, r.text).toBe(200);
		const ordered = r.body.retention_rules as Json[];
		expect(ordered[0]?.id === b.id && ordered[0]?.priority === 0).toBe(true);
		expect(ordered[1]?.id === a.id && ordered[1]?.priority === 1).toBe(true);
	});

	it("test_append_priority_when_existing_max_is_zero", async () => {
		const { call } = project();
		const first = (await call("POST", base, payload({ name: "first" }))).body;
		expect(first.priority).toBe(0);
		const second = (await call("POST", base, payload({ name: "second" }))).body;
		// After a rule at 0, the next at 1, not at 0 again.
		expect(second.priority).toBe(1);
	});

	it("test_update_with_null_priority_does_not_error", async () => {
		const { call } = project();
		const rule = (await call("POST", base, payload({ name: "r" }))).body;
		const response = await call("PATCH", `${base}/${rule.id}`, { name: "renamed", priority: null });
		// A null priority keeps the one kept.
		expect(response.status, response.text).toBe(200);
		expect(response.body.priority).toBe(0);
	});

	it.each<[string, Json | unknown[]]>([
		["non_tier_value", { retention_days: 45, filters: VALID_FILTER_GROUP }],
		["above_maximum", { retention_days: 2610, filters: VALID_FILTER_GROUP }],
		["boolean_masquerading_as_int", { retention_days: true, filters: VALID_FILTER_GROUP }],
		["missing_retention_days", { filters: VALID_FILTER_GROUP }],
		["missing_filter_group", { retention_days: 14 }],
		["malformed_filter_group", { retention_days: 14, filters: ["not", "an", "object"] }],
		[
			"oversized_leaf_value",
			{
				retention_days: 14,
				filters: [
					{
						all: [
							{
								key: "service.name",
								type: "log_resource_attribute",
								operator: "exact",
								value: "x".repeat(2000),
							},
						],
					},
				],
			},
		],
	])("test_invalid_config_rejected %s", async (_name, config) => {
		const { call } = project();
		const response = await call("POST", base, payload({ config }));
		expect(response.status, response.text).toBe(400);
		expect(((await call("GET", base)).body.retention_rules as Json[]).length).toBe(0);
	});
});

describe("TestTeamAPI logs_settings", () => {
	const settings = "/v0/project/settings";

	it("test_logs_settings_retention_24_hour_restriction", async () => {
		const { call, travel } = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		// Set first: a project with no logs settings yet is not stamped.
		travel("2025-01-01T00:00:00Z");
		let response = await call("PATCH", settings, { logs_retention_days: 30 });
		expect(response.status, response.text).toBe(200);
		expect(response.body.logs_retention_updated_at).toBeNull();
		// Changed: stamped.
		response = await call("PATCH", settings, { logs_retention_days: 14 });
		expect(response.status, response.text).toBe(200);
		expect(response.body.logs_retention_updated_at).not.toBeNull();
		// Within the day: refused.
		travel("2025-01-01T12:00:00Z");
		response = await call("PATCH", settings, { logs_retention_days: 30 });
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("24 hours");
		// After it: changed.
		travel("2025-01-02T00:00:01Z");
		response = await call("PATCH", settings, { logs_retention_days: 30 });
		expect(response.status, response.text).toBe(200);
	});

	it("test_logs_settings_retention_invalid_values_rejected", async () => {
		const { call } = project();
		for (const invalidDays of [7, 15, 20, 45, 90, 100]) {
			const response = await call("PATCH", settings, { logs_retention_days: invalidDays });
			expect(response.status, `Expected 400 for retention_days=${invalidDays}`).toBe(400);
			expect(response.body.detail).toContain("retention_days must be one of");
		}
	});

	it("test_logs_settings_retention_must_be_an_integer", async () => {
		const { call } = project();
		for (const invalid of ["30", true, 30.5]) {
			const response = await call("PATCH", settings, { logs_retention_days: invalid });
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("logs_retention_days");
		}
	});

	it("test_logs_settings_custom_retention_requires_flag", async () => {
		const flagOff = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		const response = await flagOff.call("PATCH", settings, { logs_retention_days: 90 });
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("retention_days must be one of");
		for (const validDays of [90, 360, 2580]) {
			// A project each, rather than PostHog's settings reset between, past the 24-hour rule.
			const { call } = project({ LOGS_MAX_RETENTION_DAYS: 2580 });
			const set = await call("PATCH", settings, { logs_retention_days: validDays });
			expect(set.status, set.text).toBe(200);
			expect(set.body.logs_retention_days).toBe(validDays);
		}
		const { call } = project({ LOGS_MAX_RETENTION_DAYS: 2580 });
		for (const invalidDays of [45, 2610, 0, -30]) {
			const refused = await call("PATCH", settings, { logs_retention_days: invalidDays });
			expect(refused.status, `Expected 400 for retention_days=${invalidDays}`).toBe(400);
			expect(refused.body.detail).toContain("multiple of 30");
		}
	});

	it("test_logs_settings_unchanged_custom_retention_kept_when_flag_off", async () => {
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 90 });
		expect((await call("PATCH", settings, { logs_retention_days: 90 })).status).toBe(200);
		env.LOGS_MAX_RETENTION_DAYS = 30;
		// A change of something else, the period sent back as kept.
		const response = await call("PATCH", settings, {
			logs_retention_days: 90,
			logs_pii_scrub: true,
		});
		expect(response.status, response.text).toBe(200);
		expect(response.body.logs_retention_days).toBe(90);
		expect(response.body.logs_pii_scrub).toBe(true);
	});

	it("test_logs_settings_custom_retention_requires_paid_feature", async () => {
		// The cap stands for the feature too: refused 400 here, where PostHog's is 403.
		const { call } = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		const response = await call("PATCH", settings, { logs_retention_days: 90 });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("logs_retention_days");
	});

	it("test_logs_settings_retention_requires_matching_feature", async () => {
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 14 });
		expect((await call("PATCH", settings, { logs_retention_days: 30 })).status).toBe(400);
		env.LOGS_MAX_RETENTION_DAYS = 30;
		expect((await call("PATCH", settings, { logs_retention_days: 30 })).status).toBe(200);
	});

	it("test_logs_settings_retention_downgrade_allowed_after_feature_removed", async () => {
		const { call, env } = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		expect((await call("PATCH", settings, { logs_retention_days: 30 })).status).toBe(200);
		env.LOGS_MAX_RETENTION_DAYS = 14;
		expect((await call("PATCH", settings, { logs_retention_days: 14 })).status).toBe(200);
	});

	it("test_logs_settings_non_retention_changes_not_restricted", async () => {
		const { call, travel } = project({ LOGS_MAX_RETENTION_DAYS: 30 });
		travel("2025-01-01T00:00:00Z");
		expect((await call("PATCH", settings, { logs_retention_days: 30 })).status).toBe(200);
		expect((await call("PATCH", settings, { logs_retention_days: 14 })).status).toBe(200);
		// Other settings within the day: changed.
		travel("2025-01-01T12:00:00Z");
		const other = await call("PATCH", settings, { logs_retention_days: 14, logs_pii_scrub: true });
		expect(other.status, other.text).toBe(200);
		// The period after it: changed.
		travel("2025-01-02T00:00:01Z");
		expect((await call("PATCH", settings, { logs_retention_days: 30 })).status).toBe(200);
	});
});

describe("the logs settings, as this API answers them", () => {
	const settings = "/v0/project/settings";

	it("are the deployment's, unstamped and unscrubbed, until set", async () => {
		const { call } = project();
		const got = await call("GET", settings);
		expect(got.body).toMatchObject({
			logs_retention_days: null,
			logs_retention_updated_at: null,
			logs_pii_scrub: false,
		});
	});

	it("take null back to the deployment's days, unstamped, and refuse the stamp sent", async () => {
		const { call } = project();
		expect((await call("PATCH", settings, { logs_pii_scrub: true })).status).toBe(200);
		expect(
			(await call("PATCH", settings, { logs_retention_days: 30 })).body.logs_retention_updated_at,
		).not.toBeNull();
		const reset = await call("PATCH", settings, { logs_retention_days: null });
		expect(reset.status, reset.text).toBe(200);
		expect(reset.body.logs_retention_days).toBeNull();
		const sent = await call("PATCH", settings, {
			logs_retention_updated_at: "2025-01-01T00:00:00Z",
		});
		expect(sent.status).toBe(400);
		expect(sent.body.code).toBe("unknown_field");
	});
});
