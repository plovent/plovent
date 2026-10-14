/**
 * Retention, held to PostHog's tests of its ingest worker's at `019dfc5109`:
 *
 * - `nodejs/src/logs/retention/evaluate-retention.test.ts`, every case.
 * - `nodejs/src/logs/retention/retention-stage.test.ts`: the stamp.
 * - `nodejs/src/logs/retention/retention-rules-cache.test.ts`'s three of
 *   reading rules, here the project's document: compiled, a failed read
 *   served by the last copy, and one with no copy, which PostHog's cache
 *   answers with no rules and this read refuses, as the document carries
 *   the project's PII setting too (`document.ts`). Not its metrics, nor its
 *   spans' rules.
 *
 * And plovent's own: PostHog's tiers and words under the deployment's cap,
 * the 24-hour rule, the cap on every stamp, and the document's copies.
 */

import { NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	compileLogsDocument,
	forgetLogsDocument,
	LOGS_DOCUMENT_TTL_MS,
	type LogsDocument,
	logsDocumentOf,
} from "./document.ts";
import type { FilterGroup } from "./filters.ts";
import {
	compileRetentionRuleSet,
	evaluateRetentionDays,
	isValidRetentionDays,
	MAX_ENABLED_RETENTION_RULES,
	retentionDaysError,
	retentionUpdateThrottleError,
	safeEvaluateRetentionDays,
	type StampedRecord,
	stampRetention,
} from "./retention.ts";
import { runPipelineStages } from "./stages.ts";

const record = (overrides: Partial<StampedRecord> = {}): StampedRecord => ({
	trace_id: NO_TRACE_ID,
	span_id: NO_SPAN_ID,
	body: "x",
	severity_text: "info",
	service_name: "api",
	resource_attributes: {},
	instrumentation_scope: "",
	event_name: "",
	attributes: {},
	...overrides,
});

const serviceRule = (id: string, service: string, retentionDays: number) => ({
	id,
	config: {
		retention_days: retentionDays,
		filters: [
			{
				all: [
					{
						type: "log_resource_attribute",
						key: "service.name",
						operator: "exact",
						value: service,
					},
				],
			},
		],
	},
});

describe("logs retention rules", () => {
	it("returns the first matching rule in priority order", () => {
		// In their order already: a later rule that also holds must not win.
		const ruleSet = compileRetentionRuleSet([
			serviceRule("a", "api", 90),
			serviceRule("b", "api", 30),
		]);
		expect(evaluateRetentionDays(ruleSet, record({ service_name: "api" }))).toBe(90);
	});

	it("returns null when no rule matches so the caller applies the team default", () => {
		const ruleSet = compileRetentionRuleSet([serviceRule("a", "billing", 90)]);
		expect(evaluateRetentionDays(ruleSet, record({ service_name: "api" }))).toBeNull();
	});

	it("drops rows whose retention_days is not an allowed tier", () => {
		const ruleSet = compileRetentionRuleSet([
			serviceRule("a", "api", 45),
			serviceRule("b", "api", 2610),
			serviceRule("c", "api", 360),
		]);
		expect(ruleSet.rules.map((r) => r.id)).toEqual(["c"]);
		expect(evaluateRetentionDays(ruleSet, record({ service_name: "api" }))).toBe(360);
	});

	it("ignores a rule with a missing filter_group (matches nothing)", () => {
		const ruleSet = compileRetentionRuleSet([{ id: "a", config: { retention_days: 30 } }]);
		expect(evaluateRetentionDays(ruleSet, record({ service_name: "api" }))).toBeNull();
	});

	it("caps compiled rules at MAX_ENABLED_RETENTION_RULES to bound per-record work", () => {
		const rows = Array.from({ length: MAX_ENABLED_RETENTION_RULES + 50 }, (_, i) =>
			serviceRule(`r${i}`, `svc${i}`, 30),
		);
		expect(compileRetentionRuleSet(rows).rules).toHaveLength(MAX_ENABLED_RETENTION_RULES);
	});

	it("fails open to null when evaluation throws", () => {
		// A group with no filter in it at all, but a hole: matching it throws.
		const poisoned = {
			rules: [
				{
					id: "a",
					retentionDays: 30,
					filterGroup: { type: "AND", values: [null] } as unknown as FilterGroup,
				},
			],
		};
		expect(() => evaluateRetentionDays(poisoned, record())).toThrow();
		expect(safeEvaluateRetentionDays(poisoned, record())).toBeNull();
	});
});

describe("the retention stage", () => {
	it("stamps the matched rule value and the team default on non-matching records", async () => {
		const ruleSet = compileRetentionRuleSet([serviceRule("a", "api", 30)]);
		let matched = 0;
		const { kept } = await runPipelineStages(
			[record({ service_name: "api" }), record({ service_name: "billing" })],
			[
				{
					kind: "mutate",
					name: "retention",
					run: (records) => void (matched = stampRetention(records, ruleSet, 14, 30).matched),
				},
			],
		);
		// `api` takes the 30-day rule; `billing`, matching none, the project's.
		expect(kept.map((r) => r.retention_days)).toEqual([30, 14]);
		// One record a rule matched, one the default stamped.
		expect(matched).toBe(1);
	});

	it("stamps nothing past the deployment's cap, a rule's days or the default's", () => {
		const ruleSet = compileRetentionRuleSet([serviceRule("a", "api", 90)]);
		const records = [record({ service_name: "api" }), record({ service_name: "billing" })];
		stampRetention(records, ruleSet, 60, 30);
		expect(records.map((r) => r.retention_days)).toEqual([30, 30]);
	});
});

describe("tiers", () => {
	it("are 14, or whole 30-day months to 2,580", () => {
		for (const days of [14, 30, 60, 90, 360, 2580])
			expect(isValidRetentionDays(days), `${days}`).toBe(true);
		for (const days of [0, 7, 15, 45, 2610, -30, 30.5])
			expect(isValidRetentionDays(days), `${days}`).toBe(false);
	});

	it("are refused past the cap in PostHog's words: its base tiers to a month, its custom ones past", () => {
		expect(retentionDaysError(14, 30)).toBeNull();
		expect(retentionDaysError(30, 30)).toBeNull();
		for (const days of [7, 15, 20, 45, 90, 100]) {
			expect(retentionDaysError(days, 30)).toBe("retention_days must be one of [14, 30]");
		}
		expect(retentionDaysError(90, 90)).toBeNull();
		expect(retentionDaysError(60, 90)).toBeNull();
		expect(retentionDaysError(120, 90)).toBe(
			"retention_days must be 14 or a multiple of 30 days, up to 90",
		);
		expect(retentionDaysError(45, 3000)).toBe(
			"retention_days must be 14 or a multiple of 30 days, up to 2580",
		);
		expect(retentionDaysError(2580, 3000)).toBeNull();
		expect(retentionDaysError(30, 20, "logs_retention_days")).toBe(
			"logs_retention_days must be one of [14]",
		);
	});

	it("change once a day", () => {
		const now = Date.parse("2025-01-01T12:00:00Z");
		expect(retentionUpdateThrottleError(null, now)).toBeNull();
		expect(retentionUpdateThrottleError("2025-01-01T00:00:00Z", now)).toBe(
			"You can only update retention settings once per 24 hours. Please wait 12 more hour(s).",
		);
		expect(retentionUpdateThrottleError("2024-12-31T12:00:00Z", now)).toBeNull();
	});
});

describe("the document intake reads", () => {
	const read = (overrides: Partial<Omit<LogsDocument, "read_at">> = {}) => ({
		retention_days: null,
		pii_scrub: false,
		sampling: [],
		retention: [{ id: "r1", config: { retention_days: 30 }, version: 1 }],
		...overrides,
	});

	it("compiles rules fetched from the project's object", async () => {
		const document = await logsDocumentOf({ logsDocument: async () => read() }, "compiles", 0);
		expect(compileLogsDocument(document).retention.rules).toEqual([
			{ id: "r1", filterGroup: null, retentionDays: 30 },
		]);
	});

	it("refuses when the read throws and nothing is kept, the PII setting unknown", async () => {
		await expect(
			logsDocumentOf(
				{
					logsDocument: async () => {
						throw new Error("object down");
					},
				},
				"down",
				0,
			),
		).rejects.toThrow("object down");
	});

	it("serves the last-known rules when a later refresh throws", async () => {
		await logsDocumentOf({ logsDocument: async () => read() }, "stale", 0);
		const stale = await logsDocumentOf(
			{
				logsDocument: async () => {
					throw new Error("object down");
				},
			},
			"stale",
			60_000,
		);
		expect(compileLogsDocument(stale).retention.rules).toEqual([
			{ id: "r1", filterGroup: null, retentionDays: 30 },
		]);
	});

	it("is kept 30 seconds in the isolate, and forgotten where it changed", async () => {
		let reads = 0;
		const source = {
			logsDocument: async () => {
				reads++;
				return read({ pii_scrub: reads > 1 });
			},
		};
		expect((await logsDocumentOf(source, "kept", 1000)).pii_scrub).toBe(false);
		expect((await logsDocumentOf(source, "kept", 1000 + LOGS_DOCUMENT_TTL_MS - 1)).pii_scrub).toBe(
			false,
		);
		expect(reads).toBe(1);
		expect((await logsDocumentOf(source, "kept", 1000 + LOGS_DOCUMENT_TTL_MS)).pii_scrub).toBe(
			true,
		);
		expect(reads).toBe(2);
		await forgetLogsDocument("kept");
		await logsDocumentOf(source, "kept", 1000 + LOGS_DOCUMENT_TTL_MS);
		expect(reads).toBe(3);
	});

	it("compiles a copy's rules once", async () => {
		const document = await logsDocumentOf({ logsDocument: async () => read() }, "once", 0);
		expect(compileLogsDocument(document)).toBe(compileLogsDocument(document));
	});
});
