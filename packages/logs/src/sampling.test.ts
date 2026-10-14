/**
 * Drop and sampling rules, held to PostHog's tests of its ingest worker's at
 * `019dfc5109`:
 *
 * - `nodejs/src/logs/sampling/evaluate.test.ts`, every case; its trace ids
 *   sixteen bytes, as intake keeps them, and its `filter_group`s this API's
 *   `filters`.
 * - `nodejs/src/logs/sampling/logs-sampling.service.test.ts`, every case,
 *   the limiter faked where it fakes Redis; the batch's header its body's
 *   bytes.
 *
 * And plovent's own: a record with no trace id sampled by its uuid.
 */

import { NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	classifySamplingRecord,
	compileRuleSet,
	evaluateLogRecord,
	hash01,
	type RateLimiter,
	type RateLimitRequest,
	SAMPLING_DECISION_DROP,
	SAMPLING_DECISION_SAMPLE_KEPT,
	type SampledRecord,
	type SamplingRuleRow,
	sampleRecords,
	severityOrdinalFromRecord,
} from "./sampling.ts";

/** A trace id: these bytes first, the rest zeros. */
const traceId = (hex: string) => hex.toUpperCase().padEnd(32, "0");

describe("evaluateLogRecord", () => {
	const baseRecord = (): SampledRecord => ({
		uuid: "0192d0a8-0000-7000-8000-000000000001",
		trace_id: traceId("abcd0123"),
		span_id: NO_SPAN_ID,
		body: "x",
		severity_text: "info",
		severity_number: 9,
		service_name: "api",
		resource_attributes: {},
		instrumentation_scope: "",
		event_name: "",
		attributes: { "http.route": "/healthz" },
	});

	it("same trace_id yields deterministic sample decision", () => {
		const rules = compileRuleSet([
			{
				id: "1",
				rule_type: "severity_sampling",
				scope_service: null,
				scope_path_pattern: null,
				config: {
					actions: {
						DEBUG: { type: "drop" },
						INFO: { type: "sample", rate: 0.5 },
						WARN: { type: "keep" },
						ERROR: { type: "keep" },
					},
				},
			},
		]);
		const a = evaluateLogRecord(rules, baseRecord()).decision;
		const b = evaluateLogRecord(rules, baseRecord()).decision;
		expect(a).toEqual(b);
	});

	it("path_drop matches pattern", () => {
		const rules = compileRuleSet([
			{
				id: "p",
				rule_type: "path_drop",
				scope_service: null,
				scope_path_pattern: null,
				config: { patterns: ["/healthz"] },
			},
		]);
		expect(evaluateLogRecord(rules, baseRecord()).decision).toBe(SAMPLING_DECISION_DROP);
		const rec2 = baseRecord();
		rec2.attributes = { "http.route": "/api" };
		expect(evaluateLogRecord(rules, rec2).decision).not.toBe(SAMPLING_DECISION_DROP);
	});

	it("path_drop with match_attribute_key matches only that attribute", () => {
		const rules = compileRuleSet([
			{
				id: "p",
				rule_type: "path_drop",
				scope_service: null,
				scope_path_pattern: null,
				config: { patterns: ["^beta$"], match_attribute_key: "ph.probe.suite" },
			},
		]);
		const rec = baseRecord();
		rec.attributes = { "http.route": "/beta", "ph.probe.suite": "gamma" };
		expect(evaluateLogRecord(rules, rec).decision).not.toBe(SAMPLING_DECISION_DROP);
		const rec2 = baseRecord();
		rec2.attributes = { "http.route": "/other", "ph.probe.suite": "beta" };
		expect(evaluateLogRecord(rules, rec2).decision).toBe(SAMPLING_DECISION_DROP);
	});

	it("severity ordinal maps info", () => {
		expect(severityOrdinalFromRecord(baseRecord())).toBe(1);
	});

	it("sample rate ~50% over many distinct traces", () => {
		const rules = compileRuleSet([
			{
				id: "s",
				rule_type: "severity_sampling",
				scope_service: null,
				scope_path_pattern: null,
				config: {
					actions: {
						DEBUG: { type: "keep" },
						INFO: { type: "sample", rate: 0.5 },
						WARN: { type: "keep" },
						ERROR: { type: "keep" },
					},
				},
			},
		]);
		let kept = 0;
		const n = 20_000;
		for (let i = 0; i < n; i++) {
			const rec = baseRecord();
			rec.trace_id = traceId(i.toString(16).padStart(8, "0"));
			if (evaluateLogRecord(rules, rec).decision === SAMPLING_DECISION_SAMPLE_KEPT) kept++;
		}
		const ratio = kept / n;
		expect(ratio).toBeGreaterThan(0.4);
		expect(ratio).toBeLessThan(0.6);
	});

	it("compiled rules evaluate within a loose throughput bound (regression guard)", () => {
		const rules = compileRuleSet([
			{
				id: "perf",
				rule_type: "severity_sampling",
				scope_service: null,
				scope_path_pattern: null,
				config: {
					actions: {
						DEBUG: { type: "drop" },
						INFO: { type: "sample", rate: 0.25 },
						WARN: { type: "keep" },
						ERROR: { type: "keep" },
					},
				},
			},
		]);
		const rec = baseRecord();
		const t0 = Date.now();
		for (let i = 0; i < 40_000; i++) {
			rec.trace_id = traceId(i.toString(16).padStart(8, "0"));
			evaluateLogRecord(rules, rec);
		}
		expect(Date.now() - t0).toBeLessThan(10_000);
	});

	it("compileRuleSet converts kb_per_second to bytes using decimal KB", () => {
		const rs = compileRuleSet([
			{
				id: "rl-kb",
				rule_type: "rate_limit",
				scope_service: null,
				scope_path_pattern: null,
				config: { kb_per_second: 1, burst_kb: 2 },
			},
		]);
		// The form, the chart's threshold and the validator all count a KB as 1,000 bytes.
		expect(rs.rules[0]?.rateLimit).toEqual({
			refillPerSecond: 1000,
			poolMax: 2000,
			costUnit: "bytes",
		});
	});

	it("path_drop with non-array patterns config matches nothing", () => {
		const rules = compileRuleSet([
			{
				id: "p-bad",
				rule_type: "path_drop",
				scope_service: null,
				scope_path_pattern: null,
				config: { patterns: "abc" },
			},
		]);
		// A string is not a list: each of its characters would match nearly every path.
		const rec = baseRecord();
		rec.attributes = { "http.route": "/api/cart" };
		expect(evaluateLogRecord(rules, rec).decision).not.toBe(SAMPLING_DECISION_DROP);
	});

	it("compileRuleSet marks hasRateLimitRules for valid rate_limit config", () => {
		const rs = compileRuleSet([
			{
				id: "rl",
				rule_type: "rate_limit",
				scope_service: "api",
				scope_path_pattern: null,
				config: { logs_per_second: 100, burst_logs: 300 },
			},
		]);
		expect(rs.hasRateLimitRules).toBe(true);
		expect(rs.rules[0]?.rateLimit).toEqual({
			refillPerSecond: 100,
			poolMax: 300,
			costUnit: "records",
		});
	});

	it("classifySamplingRecord defers to rate_limit when first matching rule", () => {
		const rules = compileRuleSet([
			{
				id: "rl",
				rule_type: "rate_limit",
				scope_service: "api",
				scope_path_pattern: null,
				config: { logs_per_second: 10 },
			},
		]);
		expect(classifySamplingRecord(rules, baseRecord())).toEqual({
			kind: "rate_limit",
			ruleId: "rl",
		});
	});

	it("classifySamplingRecord skips rate_limit when service scope does not match", () => {
		const rules = compileRuleSet([
			{
				id: "rl",
				rule_type: "rate_limit",
				scope_service: "other",
				scope_path_pattern: null,
				config: { logs_per_second: 10 },
			},
		]);
		expect(classifySamplingRecord(rules, baseRecord()).kind).toBe("resolved");
	});

	describe("rate_limit with config.filters", () => {
		const service = (value: string) => ({
			type: "log_resource_attribute",
			key: "service.name",
			operator: "exact",
			value,
		});

		it("classifySamplingRecord returns rate_limit when filters match", () => {
			const rules = compileRuleSet([
				{
					id: "rl-fg",
					rule_type: "rate_limit",
					scope_service: null,
					scope_path_pattern: null,
					config: { logs_per_second: 10, filters: [{ all: [service("api")] }] },
				},
			]);
			expect(classifySamplingRecord(rules, baseRecord())).toEqual({
				kind: "rate_limit",
				ruleId: "rl-fg",
			});
		});

		it("classifySamplingRecord skips rate_limit when filters do not match", () => {
			const rules = compileRuleSet([
				{
					id: "rl-fg",
					rule_type: "rate_limit",
					scope_service: null,
					scope_path_pattern: null,
					config: { logs_per_second: 10, filters: [{ all: [service("api")] }] },
				},
			]);
			const rec = baseRecord();
			rec.service_name = "other";
			// Scoped by nothing else, the rule would otherwise limit every record.
			expect(classifySamplingRecord(rules, rec).kind).toBe("resolved");
		});

		it("classifySamplingRecord still requires scope_service AND filters when both set", () => {
			const rules = compileRuleSet([
				{
					id: "rl-both",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: {
						logs_per_second: 10,
						filters: [{ all: [{ type: "log", key: "severity_level", value: "error" }] }],
					},
				},
			]);
			const apiInfo = baseRecord();
			apiInfo.severity_text = "info";
			expect(classifySamplingRecord(rules, apiInfo).kind).toBe("resolved");
			const apiError = baseRecord();
			apiError.severity_text = "error";
			expect(classifySamplingRecord(rules, apiError)).toEqual({
				kind: "rate_limit",
				ruleId: "rl-both",
			});
		});
	});

	it("path_drop match runs before rate_limit in rule order", () => {
		const rules = compileRuleSet([
			{
				id: "pd",
				rule_type: "path_drop",
				scope_service: null,
				scope_path_pattern: null,
				config: { patterns: ["/healthz"] },
			},
			{
				id: "rl",
				rule_type: "rate_limit",
				scope_service: "api",
				scope_path_pattern: null,
				config: { logs_per_second: 10 },
			},
		]);
		expect(classifySamplingRecord(rules, baseRecord())).toEqual({
			kind: "resolved",
			decision: SAMPLING_DECISION_DROP,
			ruleId: "pd",
		});
	});

	describe("path_drop with config.filters", () => {
		it("drops when filters match alone (no patterns)", () => {
			const rules = compileRuleSet([
				{
					id: "fg",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						patterns: [],
						filters: [{ all: [{ type: "log", key: "service_name", value: "api" }] }],
					},
				},
			]);
			expect(evaluateLogRecord(rules, baseRecord()).decision).toBe(SAMPLING_DECISION_DROP);
			const nonMatching = baseRecord();
			nonMatching.service_name = "other";
			expect(evaluateLogRecord(rules, nonMatching).decision).not.toBe(SAMPLING_DECISION_DROP);
		});

		it("drops when EITHER patterns OR filters match (transition OR semantics)", () => {
			const rules = compileRuleSet([
				{
					id: "both",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						patterns: ["/healthz"],
						filters: [{ all: [{ type: "log", key: "severity_level", value: "fatal" }] }],
					},
				},
			]);
			const patternsOnly = baseRecord();
			patternsOnly.attributes = { "http.route": "/healthz" };
			expect(evaluateLogRecord(rules, patternsOnly).decision).toBe(SAMPLING_DECISION_DROP);
			const filterOnly = baseRecord();
			filterOnly.attributes = { "http.route": "/api" };
			filterOnly.severity_text = "fatal";
			expect(evaluateLogRecord(rules, filterOnly).decision).toBe(SAMPLING_DECISION_DROP);
			const neither = baseRecord();
			neither.attributes = { "http.route": "/api" };
			expect(evaluateLogRecord(rules, neither).decision).not.toBe(SAMPLING_DECISION_DROP);
		});

		it("empty filters do not drop (conservative)", () => {
			const rules = compileRuleSet([
				{
					id: "empty",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: { patterns: [], filters: [{ all: [] }] },
				},
			]);
			expect(evaluateLogRecord(rules, baseRecord()).decision).not.toBe(SAMPLING_DECISION_DROP);
		});

		it("filters with too many sibling nodes are dropped at compile time (legacy row above breadth cap)", () => {
			const tooMany = Array.from({ length: 300 }, (_, i) => ({
				type: "log",
				key: "service_name",
				value: `svc-${i}`,
			}));
			const rules = compileRuleSet([
				{
					id: "oversize",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: { patterns: [], filters: [{ all: tooMany }] },
				},
			]);
			const rec = baseRecord();
			rec.service_name = "svc-1";
			// Its filters left out, and no patterns: the rule drops nothing.
			expect(evaluateLogRecord(rules, rec).decision).not.toBe(SAMPLING_DECISION_DROP);
		});

		it("filters with one leaf carrying too many values are dropped at compile time", () => {
			const hugeLeaf = {
				type: "log",
				key: "service_name",
				value: Array.from({ length: 300 }, (_, i) => `svc-${i}`),
			};
			const rules = compileRuleSet([
				{
					id: "oversize-values",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: { patterns: [], filters: [{ all: [hugeLeaf] }] },
				},
			]);
			const rec = baseRecord();
			rec.service_name = "svc-1";
			expect(evaluateLogRecord(rules, rec).decision).not.toBe(SAMPLING_DECISION_DROP);
		});

		it("classifySamplingRecord drops via filters match", () => {
			const rules = compileRuleSet([
				{
					id: "fg",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						patterns: [],
						filters: [
							{
								all: [
									{ type: "log", key: "severity_level", operator: "in", value: ["error", "fatal"] },
								],
							},
						],
					},
				},
			]);
			const rec = baseRecord();
			rec.severity_text = "error";
			expect(classifySamplingRecord(rules, rec)).toEqual({
				kind: "resolved",
				decision: SAMPLING_DECISION_DROP,
				ruleId: "fg",
			});
		});
	});

	describe("deterministic drops outrank rate_limit regardless of priority", () => {
		// A bucket is shared: charging it for a record dropped anyway starves the rest for nothing.
		const rateLimitFirst: SamplingRuleRow = {
			id: "rl-first",
			rule_type: "rate_limit",
			scope_service: "api",
			scope_path_pattern: null,
			config: { logs_per_second: 10 },
		};

		it.each([
			{
				label: "path_drop wins when rate_limit appears earlier in rule order",
				extraRule: {
					id: "pd-second",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: { patterns: ["/healthz"] },
				},
				patchRecord: (_rec: SampledRecord) => {},
				expected: { kind: "resolved", decision: SAMPLING_DECISION_DROP, ruleId: "pd-second" },
			},
			{
				label: "severity_sampling drop wins when rate_limit appears earlier in rule order",
				extraRule: {
					id: "ss-second",
					rule_type: "severity_sampling",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						actions: {
							DEBUG: { type: "keep" },
							INFO: { type: "drop" },
							WARN: { type: "keep" },
							ERROR: { type: "keep" },
						},
					},
				},
				patchRecord: (rec: SampledRecord) => {
					rec.severity_text = "info";
				},
				expected: { kind: "resolved", decision: SAMPLING_DECISION_DROP, ruleId: "ss-second" },
			},
		])("$label", ({ extraRule, patchRecord, expected }) => {
			const rules = compileRuleSet([rateLimitFirst, extraRule]);
			const rec = baseRecord();
			patchRecord(rec);
			expect(classifySamplingRecord(rules, rec)).toEqual(expected);
		});

		it("severity_sampling drop wins when rate_limit appears earlier in rule order", () => {
			const rules = compileRuleSet([
				rateLimitFirst,
				{
					id: "ss-second",
					rule_type: "severity_sampling",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						actions: {
							DEBUG: { type: "keep" },
							INFO: { type: "drop" },
							WARN: { type: "keep" },
							ERROR: { type: "keep" },
						},
					},
				},
			]);
			const rec = baseRecord();
			rec.severity_text = "info";
			expect(classifySamplingRecord(rules, rec)).toEqual({
				kind: "resolved",
				decision: SAMPLING_DECISION_DROP,
				ruleId: "ss-second",
			});
		});

		it("severity_sampling keep wins over later rate_limit (record is preserved, bucket not charged)", () => {
			const rules = compileRuleSet([
				rateLimitFirst,
				{
					id: "ss-second",
					rule_type: "severity_sampling",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						actions: {
							DEBUG: { type: "keep" },
							INFO: { type: "keep" },
							WARN: { type: "keep" },
							ERROR: { type: "keep" },
						},
					},
				},
			]);
			expect(classifySamplingRecord(rules, baseRecord())).toEqual({
				kind: "resolved",
				decision: "keep",
				ruleId: "ss-second",
			});
		});

		it("rate_limit still wins when no deterministic rule resolves the record", () => {
			const rules = compileRuleSet([
				rateLimitFirst,
				{
					id: "pd-noop",
					rule_type: "path_drop",
					scope_service: null,
					scope_path_pattern: null,
					config: { patterns: ["/never-matches"] },
				},
			]);
			expect(classifySamplingRecord(rules, baseRecord())).toEqual({
				kind: "rate_limit",
				ruleId: "rl-first",
			});
		});

		it("first matching rate_limit rule wins when multiple rate_limit rules apply and no deterministic rule resolves", () => {
			const rules = compileRuleSet([
				{ ...rateLimitFirst, id: "rl-a" },
				{ ...rateLimitFirst, id: "rl-b", config: { logs_per_second: 100 } },
			]);
			expect(classifySamplingRecord(rules, baseRecord())).toEqual({
				kind: "rate_limit",
				ruleId: "rl-a",
			});
		});

		it("alwaysKeep on a later rule still pre-empts an earlier rate_limit match", () => {
			const rules = compileRuleSet([
				rateLimitFirst,
				{
					id: "keep-errors",
					rule_type: "severity_sampling",
					scope_service: null,
					scope_path_pattern: null,
					config: {
						actions: {
							DEBUG: { type: "drop" },
							INFO: { type: "drop" },
							WARN: { type: "keep" },
							ERROR: { type: "keep" },
						},
						always_keep: { status_gte: 500 },
					},
				},
			]);
			const rec = baseRecord();
			rec.attributes = { "http.status_code": "503" };
			expect(classifySamplingRecord(rules, rec)).toEqual({
				kind: "resolved",
				decision: "keep",
				ruleId: "keep-errors",
			});
		});
	});
});

describe("sampleRecords", () => {
	const baseLog = (uuid: string, serviceName: string, bytes?: number): SampledRecord => ({
		uuid,
		trace_id: NO_TRACE_ID,
		span_id: NO_SPAN_ID,
		body: "x",
		severity_text: "info",
		severity_number: 9,
		service_name: serviceName,
		resource_attributes: {},
		instrumentation_scope: "",
		event_name: "",
		attributes: {},
		...(bytes === undefined ? {} : { bytes_uncompressed: bytes }),
	});

	/** A limiter whose buckets each held these tokens; what it was asked, kept. */
	const limiter = (tokensBefore: number) => {
		const asked: RateLimitRequest[] = [];
		const port: RateLimiter = {
			take: async (requests) => {
				asked.push(...requests);
				return requests.map(() => tokensBefore);
			},
		};
		return { port, asked };
	};

	const sample = async (
		records: SampledRecord[],
		rows: SamplingRuleRow[],
		port: RateLimiter | null,
		bodyBytes = 0,
	) => {
		const { kept, stats } = await sampleRecords(records, compileRuleSet(rows), port, bodyBytes);
		return { ...stats, kept, allDropped: kept.length === 0 };
	};

	it("batches rate_limit lines and drops when tokensBefore is below pending count", async () => {
		const result = await sample(
			[baseLog("a", "api", 100), baseLog("b", "api", 100), baseLog("c", "api", 100)],
			[
				{
					id: "rl-1",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { logs_per_second: 100, burst_logs: 1000 },
				},
			],
			limiter(2).port,
		);
		expect(result.recordsDropped).toBe(1);
		expect(result.recordsDroppedByRuleId.get("rl-1")).toBe(1);
		// Each record is 100 bytes; the one dropped, 100.
		expect(result.bytesDropped).toBe(100);
		expect(result.bytesDroppedByRuleId.get("rl-1")).toBe(100);
		expect(result.allDropped).toBe(false);
		expect(result.kept).toHaveLength(2);
	});

	it("attributes per-row bytes to the dropping rule and contributes 0 for null bytes_uncompressed", async () => {
		// 250 bytes, 750, and none; a token: the first kept, the others dropped.
		const result = await sample(
			[baseLog("a", "api", 250), baseLog("b", "api", 750), baseLog("c", "api")],
			[
				{
					id: "rl-1",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { logs_per_second: 100, burst_logs: 1000 },
				},
			],
			limiter(1).port,
		);
		expect(result.recordsDropped).toBe(2);
		// Only a record with a size adds to the bytes dropped.
		expect(result.bytesDropped).toBe(750);
		expect(result.bytesDroppedByRuleId.get("rl-1")).toBe(750);
	});

	it("KB-mode admits records while accumulated bytes fit the budget", async () => {
		// 300, 400 and 500 bytes against 1,024: the first two fit, the third does not.
		const result = await sample(
			[
				baseLog("a", "api", 300),
				baseLog("b", "api", 400),
				{ ...baseLog("c", "api", 500), attributes: { k: "vv" }, event_name: "evt" },
			],
			[
				{
					id: "rl-kb",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { kb_per_second: 1, burst_kb: 2 },
				},
			],
			limiter(1024).port,
		);
		expect(result.recordsDropped).toBe(1);
		expect(result.recordsDroppedByRuleId.get("rl-kb")).toBe(1);
		expect(result.bytesDropped).toBe(500);
		expect(result.bytesDroppedByRuleId.get("rl-kb")).toBe(500);
		// Content: a body of `x` each; the dropped record's `x`, `k`, `vv` and `evt`.
		expect(result.contentBytesTotal).toBe(9);
		expect(result.contentBytesDropped).toBe(7);
		expect(result.kept).toHaveLength(2);
	});

	it("KB-mode treats null bytes_uncompressed as zero-cost (in-flight producer rollout)", async () => {
		// 200, none and 1,000 against 1,024: 200, 200, then 1,200, dropped.
		const result = await sample(
			[baseLog("a", "api", 200), baseLog("b", "api"), baseLog("c", "api", 1000)],
			[
				{
					id: "rl-kb",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { kb_per_second: 1, burst_kb: 2 },
				},
			],
			limiter(1024).port,
		);
		expect(result.recordsDropped).toBe(1);
		expect(result.bytesDropped).toBe(1000);
		expect(result.bytesDroppedByRuleId.get("rl-kb")).toBe(1000);
		expect(result.contentBytesTotal).toBe(3);
		expect(result.contentBytesDropped).toBe(1);
		expect(result.kept).toHaveLength(2);
	});

	it("KB-mode meters each row against its pro-rata share of the batch header, not per-row bytes_uncompressed", async () => {
		// Content 2, 4 and 6 bytes of a 24-byte body: shares of 4, 8 and 12 against 12, the third dropped.
		const { port, asked } = limiter(12);
		const result = await sample(
			[
				{ ...baseLog("a", "api", 900), body: "aa" },
				{ ...baseLog("b", "api", 900), body: "bbbb" },
				{ ...baseLog("c", "api", 900), body: "cccccc" },
			],
			[
				{
					id: "rl-kb",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { kb_per_second: 1, burst_kb: 2 },
				},
			],
			port,
			24,
		);
		// Charged the body's bytes, not the records' sizes added up.
		expect(asked[0]?.cost).toBe(24);
		expect(result.recordsDropped).toBe(1);
		expect(result.recordsDroppedByRuleId.get("rl-kb")).toBe(1);
		// The bytes dropped are still the record's own.
		expect(result.bytesDropped).toBe(900);
		expect(result.kept).toHaveLength(2);
	});

	it("fail-open keeps all rate_limit lines when the limiter cannot be reached", async () => {
		const unreachable: RateLimiter = {
			take: async () => {
				throw new Error("no limiter");
			},
		};
		const result = await sample(
			[baseLog("a", "api"), baseLog("b", "api")],
			[
				{
					id: "rl-1",
					rule_type: "rate_limit",
					scope_service: "api",
					scope_path_pattern: null,
					config: { logs_per_second: 10 },
				},
			],
			unreachable,
		);
		expect(result.recordsDropped).toBe(0);
		expect(result.recordsDroppedByRuleId.size).toBe(0);
		expect(result.bytesDropped).toBe(0);
		expect(result.bytesDroppedByRuleId.size).toBe(0);
		expect(result.kept).toHaveLength(2);
	});
});

describe("a record with no trace id", () => {
	const traceless = (uuid: string): Pick<SampledRecord, "trace_id" | "uuid"> => ({
		uuid,
		trace_id: NO_TRACE_ID,
	});

	it("samples by its uuid, where PostHog's zero bytes decide every one alike", () => {
		const hashes = new Set(
			Array.from({ length: 50 }, (_, i) =>
				hash01(traceless(`0192d0a8-0000-7000-8000-${String(i).padStart(12, "0")}`)),
			),
		);
		expect(hashes.size).toBe(50);
		const one = traceless("0192d0a8-0000-7000-8000-000000000007");
		expect(hash01(one)).toBe(hash01({ ...one }));
		// A record with a trace id goes with its trace, whatever its uuid.
		const traced = { trace_id: traceId("ab"), uuid: "0192d0a8-0000-7000-8000-000000000001" };
		expect(hash01(traced)).toBe(
			hash01({ ...traced, uuid: "0192d0a8-0000-7000-8000-000000000002" }),
		);
	});
});
