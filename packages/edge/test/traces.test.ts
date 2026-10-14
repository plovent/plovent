/**
 * The traces intake through the router (API.md §5.38): an export taken where
 * the deployment keeps spans, and refused as PostHog's intake refused it
 * where it does not, so SDKs drop the batch rather than retry it.
 */

import { MemoryTraceSink, StaticTenantResolver } from "@plovent/adapters";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_traces_test";
const ORIGIN = "https://ingest.example.test/posthog";
const NOW = Date.parse("2026-10-04T12:00:00Z");

const exported = JSON.stringify({
	resourceSpans: [
		{
			resource: { attributes: [{ key: "service.name", value: { stringValue: "checkout" } }] },
			scopeSpans: [
				{
					scope: { name: "posthog-js", version: "1.300.0" },
					spans: [
						{
							traceId: "5B8EFFF798038103D269B633813FC60C",
							spanId: "EEE19B7EC3C1B174",
							name: "GET /cart",
							kind: 2,
							startTimeUnixNano: String(BigInt(NOW - 50) * 1_000_000n),
							endTimeUnixNano: String(BigInt(NOW) * 1_000_000n),
							attributes: [{ key: "posthogDistinctId", value: { stringValue: "user-42" } }],
							status: { code: 2, message: "boom" },
						},
					],
				},
			],
		},
	],
});

function edge(sink?: MemoryTraceSink) {
	return (path: string, init: RequestInit) =>
		handleRequest(new Request(`${ORIGIN}${path}`, init), {
			deps: {
				tenants: new StaticTenantResolver(TOKEN, "p1"),
				clock: { now: () => NOW },
				...(sink ? { traces: sink } : {}),
			} as unknown as IngestDeps,
		});
}

describe("the traces intake", () => {
	it("keeps a Worker's export, at OTLP's own path and PostHog's", async () => {
		for (const path of ["/v1/traces", "/i/v1/traces"]) {
			const sink = new MemoryTraceSink();
			const answer = await edge(sink)(path, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
				body: exported,
			});
			expect(answer.status, path).toBe(200);
			expect(await answer.json()).toEqual({});
			expect(sink.rows).toHaveLength(1);
			expect(sink.rows[0]).toMatchObject({
				project_id: "p1",
				trace_id: "5B8EFFF798038103D269B633813FC60C",
				span_id: "EEE19B7EC3C1B174",
				name: "GET /cart",
				service_name: "checkout",
				instrumentation_scope: "posthog-js@1.300.0",
				status_code: 2,
				distinct_id: "user-42",
				duration_nanos: 50_000_000,
			});
		}
	});

	it("refuses what it cannot take, as the logs intake does", async () => {
		const send = edge(new MemoryTraceSink());
		const post = (headers: Record<string, string>, body: string) =>
			send("/v1/traces", { method: "POST", headers, body });
		expect((await post({ authorization: "Bearer phc_nobody" }, exported)).status).toBe(401);
		expect((await post({ authorization: `Bearer ${TOKEN}` }, "{not json")).status).toBe(400);
		expect((await send("/v1/traces", { method: "GET" })).status).toBe(405);
	});

	it("answers that traces are not served where the deployment keeps none", async () => {
		const answer = await edge()("/i/v1/traces", {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, origin: "https://example.com" },
			body: exported,
		});
		expect(answer.status).toBe(404);
		expect(answer.headers.get("access-control-allow-origin")).toBe("https://example.com");
		expect(await answer.json()).toEqual({ error: "traces are not served here" });
	});
});
