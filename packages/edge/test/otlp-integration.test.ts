/**
 * End-to-end: what the OpenTelemetry exporters in `@posthog/ai`, posthog-python
 * and the OTLP protobuf exporter really sent, through the worker, into the
 * sink — with the real PersonDO behind it.
 */

import { exports } from "cloudflare:workers";
import { personIdFor } from "@plovent/ingest";
import { beforeEach, describe, expect, it } from "vitest";
import {
	bodyOf,
	genaiProtoGzip,
	pythonProto,
	type RecordedExport,
	vercelJson,
} from "./otlp-fixtures.ts";
import { sink, TEST_TOKEN } from "./worker.ts";

function exportToWorker(recorded: RecordedExport): Promise<Response> {
	return exports.default.fetch(
		new Request("https://ingest.example.test/posthog/i/v0/ai/otel", {
			method: "POST",
			body: bodyOf(recorded),
			headers: {
				"content-type": recorded.contentType,
				...(recorded.contentEncoding ? { "content-encoding": recorded.contentEncoding } : {}),
				authorization: `Bearer ${TEST_TOKEN}`,
				"user-agent": recorded.userAgent,
			},
		}),
	);
}

const propertiesOf = (event: { properties: string } | undefined) =>
	JSON.parse(event?.properties ?? "{}") as Record<string, unknown>;

beforeEach(() => {
	sink.events.length = 0;
});

describe("an OpenTelemetry exporter pointed at Plovent", () => {
	it("lands @posthog/ai's Vercel AI SDK spans as a trace and its generation", async () => {
		const response = await exportToWorker(vercelJson);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({});
		const byName = Object.fromEntries(sink.events.map((e) => [e.event, e]));
		expect(Object.keys(byName).sort()).toEqual(["$ai_generation", "$ai_trace"]);

		const generation = byName.$ai_generation;
		expect(generation?.distinct_id).toBe("user-42");
		expect(generation?.person_id).toBe(await personIdFor("proj_test", "user-42"));
		expect(generation?.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/);
		expect(propertiesOf(generation)).toMatchObject({
			$ai_model: "gpt-4o-mini-2024-07-18",
			$ai_input_tokens: 21,
			$ai_output_tokens: 8,
			$ai_stop_reason: "stop",
			$ai_lib: "opentelemetry/vercel-ai",
			$ai_ingestion_source: "otel",
			$geoip_disable: true,
		});
		expect(propertiesOf(byName.$ai_trace)).toMatchObject({ $ai_span_name: "capital-lookup" });
	});

	it("lands posthog-python's spans, with the resource's user as their person", async () => {
		const response = await exportToWorker(pythonProto);

		expect(response.status).toBe(200);
		expect(sink.events.map((e) => e.event)).toEqual(["$ai_generation", "$ai_span", "$ai_trace"]);
		const personId = await personIdFor("proj_test", "py-user-1");
		expect(sink.events.every((e) => e.person_id === personId && e.person_mode === "full")).toBe(
			true,
		);
	});

	it("decompresses a gzipped protobuf export and leaves out its HTTP span", async () => {
		const response = await exportToWorker(genaiProtoGzip);

		expect(response.status).toBe(200);
		expect(sink.events.map((e) => e.event).sort()).toEqual([
			"$ai_generation",
			"$ai_generation",
			"$ai_trace",
		]);
		const failed = sink.events.find((e) => propertiesOf(e).$ai_is_error === true);
		expect(propertiesOf(failed)).toMatchObject({ $ai_http_status: 429 });
	});

	it("writes a re-sent export under the same event ids", async () => {
		await exportToWorker(pythonProto);
		const first = sink.events.map((e) => e.event_id);
		sink.events.length = 0;
		await exportToWorker(pythonProto);
		expect(sink.events.map((e) => e.event_id)).toEqual(first);
	});
});
