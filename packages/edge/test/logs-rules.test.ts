/**
 * Logs' rules at intake (API.md §5.23), through the router: the project's
 * document read with its token, the PII scrub, drop and sampling rules,
 * a rate limit across requests, and every record kept stamped with its
 * days; a request its rules empty answered `{}`, nothing sent; and one
 * whose rules cannot be read refused 503, for the exporter to send again,
 * where PostHog's consumer retries a message whose team it cannot read.
 */

import { MemoryLogSink, StaticTenantResolver } from "@plovent/adapters";
import { type IngestDeps, systemClock } from "@plovent/ingest";
import { type LogsDocument, MemoryLogsLimiter } from "@plovent/logs/portable";
import { describe, expect, it } from "vitest";
import { handleRequest, type LogsRulesPort } from "../src/router.ts";

const TOKEN = "phc_logs_rules_test";
const ORIGIN = "https://ingest.example.test/posthog";

function document(overrides: Partial<LogsDocument> = {}): LogsDocument {
	return {
		retention_days: null,
		pii_scrub: false,
		sampling: [],
		retention: [],
		read_at: 0,
		...overrides,
	};
}

/** An export of these records, each `[severity, body, attributes]`, from the `api` service. */
function exported(records: [string, string, Record<string, string>?][]): string {
	const nanos = `${Date.now()}000000`;
	return JSON.stringify({
		resourceLogs: [
			{
				resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
				scopeLogs: [
					{
						logRecords: records.map(([severity, body, attributes = {}]) => ({
							timeUnixNano: nanos,
							severityText: severity,
							body: { stringValue: body },
							attributes: Object.entries(attributes).map(([key, value]) => ({
								key,
								value: { stringValue: value },
							})),
						})),
					},
				],
			},
		],
	});
}

function edge(logsRules?: LogsRulesPort) {
	const sink = new MemoryLogSink();
	const send = async (body: string) => {
		const answer = await handleRequest(
			new Request(`${ORIGIN}/i/v1/logs?token=${TOKEN}`, { method: "POST", body }),
			{
				deps: {
					tenants: new StaticTenantResolver(TOKEN, "p1"),
					logs: sink,
					clock: systemClock,
				} as unknown as IngestDeps,
				...(logsRules ? { logsRules } : {}),
			},
		);
		return { status: answer.status, body: (await answer.json()) as unknown };
	};
	return { sink, send };
}

describe("logs' rules at intake", () => {
	it("keep every record, stamped with the deployment's days, where there are none", async () => {
		const { sink, send } = edge();
		expect(
			await send(
				exported([
					["INFO", "a"],
					["ERROR", "b"],
				]),
			),
		).toEqual({ status: 200, body: {} });
		expect(sink.rows.map((row) => [row.body, row.retention_days])).toEqual([
			["a", 14],
			["b", 14],
		]);
	});

	it("drop what a project's rules drop, never sending it, and scrub what it keeps", async () => {
		const asked: string[] = [];
		const { sink, send } = edge({
			document: async (project) => {
				asked.push(project);
				return document({
					pii_scrub: true,
					retention_days: 30,
					sampling: [
						{
							id: "drop-health",
							rule_type: "path_drop",
							scope_service: "api",
							scope_path_pattern: null,
							config: { patterns: ["^/healthz$"] },
							version: 1,
						},
					],
				});
			},
			retention: { days: 14, cap: 30 },
		});
		const answer = await send(
			exported([
				["INFO", "probe", { "http.route": "/healthz" }],
				["ERROR", "failed for ann@example.com", { "http.route": "/checkout" }],
			]),
		);
		expect(answer).toEqual({ status: 200, body: {} });
		expect(asked).toEqual(["p1"]);
		expect(sink.rows).toHaveLength(1);
		expect(sink.rows[0]).toMatchObject({
			body: "failed for {{REDACTED}}",
			severity_text: "error",
			retention_days: 30,
		});
	});

	it("answer `{}` and send nothing where the rules drop every record", async () => {
		const { sink, send } = edge({
			document: async () =>
				document({
					sampling: [
						{
							id: "drop-all-info",
							rule_type: "severity_sampling",
							scope_service: null,
							scope_path_pattern: null,
							config: { actions: { INFO: { type: "drop" } } },
							version: 1,
						},
					],
				}),
			retention: { days: 14, cap: 30 },
		});
		expect(
			await send(
				exported([
					["INFO", "a"],
					["INFO", "b"],
				]),
			),
		).toEqual({ status: 200, body: {} });
		expect(sink.rows).toHaveLength(0);
	});

	it("limit a rate across requests, with the project's buckets", async () => {
		const limiter = new MemoryLogsLimiter();
		const { sink, send } = edge({
			document: async () =>
				document({
					sampling: [
						{
							id: "cap",
							rule_type: "rate_limit",
							scope_service: null,
							scope_path_pattern: null,
							config: { logs_per_second: 1, burst_logs: 2 },
							version: 1,
						},
					],
				}),
			limiter: () => limiter,
			retention: { days: 14, cap: 30 },
		});
		await send(
			exported([
				["INFO", "a"],
				["INFO", "b"],
				["INFO", "c"],
			]),
		);
		await send(exported([["INFO", "d"]]));
		expect(sink.rows.map((row) => row.body)).toEqual(["a", "b"]);
	});

	it("refuse a request 503 where the rules cannot be read, keeping nothing", async () => {
		const { sink, send } = edge({
			document: async () => {
				throw new Error("flags object down");
			},
			retention: { days: 14, cap: 30 },
		});
		expect(await send(exported([["INFO", "a"]]))).toEqual({
			status: 503,
			body: { error: "Temporarily unavailable" },
		});
		expect(sink.rows).toHaveLength(0);
	});
});
