/**
 * Intake's stages, held to PostHog's tests at `019dfc5109`:
 *
 * - `nodejs/src/logs/pipeline/log-processing-pipeline.test.ts`, every case.
 * - `nodejs/src/logs/log-record-avro.test.ts`'s cases of the PII scrub's
 *   place: nothing changed with it off, a body and attributes scrubbed with
 *   it on, no body parsed for it, and each of several records. Not its
 *   JSON parsing, Avro or buffer modes.
 * - `nodejs/src/logs/logs-ingestion-consumer.test.ts`'s accounting: a
 *   record a rule drops counted to the rule, and the redactions counted.
 *
 * And plovent's own: rules reading the scrubbed record, every record kept
 * stamped with its days, and a rate limit across requests.
 */

import type { LogRow } from "@plovent/schema";
import { NO_SPAN_ID, NO_TRACE_ID } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import type { LogsDocument } from "./document.ts";
import { MemoryLogsLimiter } from "./limiter-core.ts";
import { PII_REDACTED } from "./pii.ts";
import { EMPTY_DROP_STATS } from "./sampling.ts";
import {
	DEFAULT_DEPLOYMENT_RETENTION,
	type PipelineStage,
	processLogRows,
	runPipelineStages,
} from "./stages.ts";

describe("runPipelineStages", () => {
	interface Rec {
		uuid: string;
		body: string;
	}
	const rec = (uuid: string): Rec => ({ uuid, body: uuid });

	const dropFirst = (name: "sampling" | "transformations"): PipelineStage<Rec> => ({
		kind: "filter",
		name,
		run: (records) => ({
			kept: records.slice(1),
			stats: { ...EMPTY_DROP_STATS(), recordsDropped: 1, droppedBy: name },
		}),
	});

	it("runs a mutate stage over every record before a later filter drops any", async () => {
		const seen: string[] = [];
		const stages: PipelineStage<Rec>[] = [
			{
				kind: "mutate",
				name: "stamp",
				run: (records) => records.forEach((r) => seen.push(r.uuid)),
			},
			dropFirst("sampling"),
		];
		const { kept, stats } = await runPipelineStages([rec("a"), rec("b"), rec("c")], stages);
		expect(seen).toEqual(["a", "b", "c"]);
		expect(kept.map((r) => r.uuid)).toEqual(["b", "c"]);
		expect(stats.recordsDropped).toBe(1);
		expect(stats.droppedBy).toBe("sampling");
	});

	it("attributes an emptied message to the last filter that dropped, not the first", async () => {
		const { kept, stats } = await runPipelineStages(
			[rec("a"), rec("b")],
			[dropFirst("sampling"), dropFirst("transformations")],
		);
		expect(kept).toHaveLength(0);
		expect(stats.recordsDropped).toBe(2);
		expect(stats.droppedBy).toBe("transformations");
	});

	it("stops running stages once every record is dropped", async () => {
		let laterRan = false;
		const dropAll: PipelineStage<Rec> = {
			kind: "filter",
			name: "sampling",
			run: (records) => ({
				kept: [],
				stats: { ...EMPTY_DROP_STATS(), recordsDropped: records.length, droppedBy: "sampling" },
			}),
		};
		const later: PipelineStage<Rec> = {
			kind: "mutate",
			name: "later",
			run: () => void (laterRan = true),
		};
		const { kept, stats } = await runPipelineStages([rec("a")], [dropAll, later]);
		expect(kept).toHaveLength(0);
		expect(stats.droppedBy).toBe("sampling");
		expect(laterRan).toBe(false);
	});
});

/** A record as intake makes it, as a test says. */
const row = (overrides: Partial<LogRow> = {}): LogRow => ({
	project_id: "test",
	uuid: "0192d0a8-0000-7000-8000-000000000001",
	trace_id: NO_TRACE_ID,
	span_id: NO_SPAN_ID,
	trace_flags: 0,
	timestamp: 1_700_000_000_000_000,
	observed_timestamp: 1_700_000_000_000_000,
	body: "x",
	severity_text: "info",
	severity_number: 9,
	service_name: "test-service",
	resource_attributes: { "service.name": "test-service" },
	resource_fingerprint: "1",
	instrumentation_scope: "",
	event_name: "",
	attributes: {},
	bytes_uncompressed: 100,
	...overrides,
});

const documentOf = (overrides: Partial<LogsDocument> = {}): LogsDocument => ({
	retention_days: null,
	pii_scrub: false,
	sampling: [],
	retention: [],
	read_at: 0,
	...overrides,
});

const intake = (document: LogsDocument | null, overrides = {}) => ({
	document,
	limiter: null,
	retention: DEFAULT_DEPLOYMENT_RETENTION,
	bodyBytes: 0,
	...overrides,
});

describe("the PII scrub's place", () => {
	it("returns records unchanged when PII scrub is disabled", async () => {
		const body = JSON.stringify({ level: "info", message: "test" });
		const { kept, piiReplacements } = await processLogRows(
			[row({ body })],
			intake(documentOf({ pii_scrub: false })),
		);
		expect(kept[0]?.body).toBe(body);
		expect(piiReplacements).toBe(0);
	});

	it("scrubs only when PII scrub is on, without JSON parsing", async () => {
		const { kept, piiReplacements } = await processLogRows(
			[row({ body: JSON.stringify({ level: "info", message: "user@example.com" }) })],
			intake(documentOf({ pii_scrub: true })),
		);
		expect(piiReplacements).toBeGreaterThanOrEqual(1);
		expect(kept[0]?.attributes).toEqual({});
		const body = JSON.parse(kept[0]?.body ?? "{}") as { message?: string };
		expect(body.message).not.toContain("example.com");
		expect(body.message).toContain("{{REDACTED}}");
	});

	it("scrubs log attributes when PII scrub is on", async () => {
		const { kept, piiReplacements } = await processLogRows(
			[row({ body: "plain", attributes: { note: "only-attr@example.com" } })],
			intake(documentOf({ pii_scrub: true })),
		);
		expect(piiReplacements).toBe(1);
		expect(kept[0]?.body).toBe("plain");
		expect(kept[0]?.attributes).toEqual({ note: PII_REDACTED });
	});

	it("derives no attributes from a JSON body when only PII scrub is on", async () => {
		const { kept } = await processLogRows(
			[row({ body: JSON.stringify({ level: "info", message: "only@pii.test" }) })],
			intake(documentOf({ pii_scrub: true })),
		);
		expect(kept[0]?.attributes).toEqual({});
	});

	it("processes multiple records, in order", async () => {
		const { kept } = await processLogRows(
			[
				row({ uuid: "a", body: JSON.stringify({ level: "info", message: "test1 a@b.co" }) }),
				row({ uuid: "b", body: JSON.stringify({ level: "error", message: "test2 c@d.co" }) }),
			],
			intake(documentOf({ pii_scrub: true })),
		);
		expect(kept.map((one) => one.uuid)).toEqual(["a", "b"]);
		expect(kept.map((one) => (JSON.parse(one.body) as { message: string }).message)).toEqual([
			`test1 ${PII_REDACTED}`,
			`test2 ${PII_REDACTED}`,
		]);
	});
});

describe("what intake counts", () => {
	const ruleId = "00000000-0000-0000-0000-0000000000aa";
	const dropInfo = documentOf({
		sampling: [
			{
				id: ruleId,
				rule_type: "severity_sampling",
				scope_service: "test-service",
				scope_path_pattern: null,
				config: { actions: { INFO: { type: "drop" } } },
				version: 1,
			},
		],
	});

	it("counts a record head sampling drops to its rule", async () => {
		const { kept, stats } = await processLogRows(
			[row({ severity_text: "info" })],
			intake(dropInfo),
		);
		expect(kept).toHaveLength(0);
		expect(stats.recordsDroppedByRuleId.get(ruleId)).toBe(1);
		expect(stats.droppedBy).toBe("sampling");
	});

	it("keeps what the rule does not decide, the request's bytes those of the kept alone", async () => {
		const { kept, stats } = await processLogRows(
			[
				row({ uuid: "info", severity_text: "info" }),
				row({ uuid: "error", severity_text: "error", severity_number: 17 }),
			],
			intake(dropInfo),
		);
		expect(kept.map((one) => one.uuid)).toEqual(["error"]);
		expect(stats.bytesDropped).toBe(100);
	});

	it("counts redactions where PII scrub is on and the body has pattern matches", async () => {
		const { piiReplacements } = await processLogRows(
			[row({ body: "email me at foo@bar.com" })],
			intake(documentOf({ pii_scrub: true })),
		);
		expect(piiReplacements).toBe(1);
	});
});

describe("intake, all together", () => {
	it("runs the rules on what the scrub left: a rule naming a secret finds it redacted", async () => {
		const dropByEmail = {
			id: "by-email",
			rule_type: "path_drop",
			scope_service: null,
			scope_path_pattern: null,
			config: {
				filters: [{ type: "log", key: "message", operator: "icontains", value: "@example.com" }],
			},
			version: 1,
		};
		const records = () => [row({ body: "signed in as ann@example.com" })];
		expect(
			(await processLogRows(records(), intake(documentOf({ sampling: [dropByEmail] })))).kept,
		).toHaveLength(0);
		const scrubbed = await processLogRows(
			records(),
			intake(documentOf({ pii_scrub: true, sampling: [dropByEmail] })),
		);
		expect(scrubbed.kept.map((one) => one.body)).toEqual([`signed in as ${PII_REDACTED}`]);
	});

	it("stamps every record kept: its rule's days, else the project's, else the deployment's, none past the cap", async () => {
		const longer = {
			id: "billing",
			config: {
				retention_days: 30,
				filters: [{ type: "log", key: "service_name", value: "billing" }],
			},
			version: 1,
		};
		const records = () => [
			row({ uuid: "api", service_name: "api" }),
			row({ uuid: "billing", service_name: "billing" }),
		];
		const days = async (document: LogsDocument | null, retention = DEFAULT_DEPLOYMENT_RETENTION) =>
			(await processLogRows(records(), intake(document, { retention }))).kept.map(
				(one) => one.retention_days,
			);
		expect(await days(null)).toEqual([14, 14]);
		expect(await days(null, { days: 7, cap: 30 })).toEqual([7, 7]);
		expect(await days(documentOf({ retention: [longer] }))).toEqual([14, 30]);
		expect(await days(documentOf({ retention_days: 30 }))).toEqual([30, 30]);
		expect(
			await days(documentOf({ retention_days: 90, retention: [longer] }), { days: 14, cap: 60 }),
		).toEqual([60, 30]);
		expect(await days(documentOf({ retention: [longer] }), { days: 14, cap: 20 })).toEqual([
			14, 20,
		]);
	});

	it("limits a rate across requests, one call to the limiter a request", async () => {
		let now = Date.parse("2026-10-04T12:00:00Z");
		const limiter = new MemoryLogsLimiter(() => now);
		let calls = 0;
		const counted = {
			take: async (requests: Parameters<MemoryLogsLimiter["take"]>[0]) => {
				calls++;
				return limiter.take(requests);
			},
		};
		const capped = documentOf({
			sampling: [
				{
					id: "cap",
					rule_type: "rate_limit",
					scope_service: null,
					scope_path_pattern: null,
					config: { logs_per_second: 2, burst_logs: 3 },
					version: 1,
				},
			],
		});
		const request = async (n: number) =>
			(
				await processLogRows(
					Array.from({ length: n }, (_, i) => row({ uuid: String(i) })),
					intake(capped, { limiter: counted }),
				)
			).kept.length;
		expect(await request(5)).toBe(3);
		expect(calls).toBe(1);
		expect(await request(2)).toBe(0);
		now += 1000;
		expect(await request(5)).toBe(2);
		now += 60_000;
		// A quiet minute accrues more than the burst, which one request may spend.
		expect(await request(200)).toBe(120);
	});
});
