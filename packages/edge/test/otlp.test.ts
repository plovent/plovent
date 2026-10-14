/**
 * `/i/v0/ai/otel` through the router, with the pipeline's dependencies staged:
 * a project over quota, a sink that fails part way, a span too big to store.
 * The cases named after PostHog's tests are ported from them (MIT, (c) PostHog
 * Inc.), commit 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * rust/capture/tests/integration_otel_endpoint.rs.
 */

import type { IngestDeps, PersonOutcome, PersonRef, Tenant } from "@plovent/ingest";
import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index.ts";
import {
	bodyOf,
	genaiProtoGzip,
	pythonProto,
	type RecordedExport,
	vercelJson,
} from "./otlp-fixtures.ts";

const TOKEN = "phc_fixture_token";

interface Staged {
	tenant?: Partial<Tenant>;
	/** Events the sink takes before failing, from the first. */
	delivered?: number;
	/** Events the sink calls too big to store, by event name. */
	tooBig?: string;
}

function deps(staged: Staged = {}) {
	const emitted: Event[] = [];
	const processed: string[] = [];
	const looked: string[] = [];
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) =>
				token === TOKEN ? { project_id: "p", enabled: true, quota: null, ...staged.tenant } : null,
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps): Promise<PersonOutcome> => {
				processed.push(distinctId);
				return {
					results: steps.map(() => ({
						person_id: `person_${distinctId}`,
						properties: {},
						created_at: 0,
					})),
					cached: false,
				};
			},
			lookup: async (_project, distinctId): Promise<PersonRef | null> => {
				looked.push(distinctId);
				return null;
			},
		},
		sink: {
			emit: async (events) => {
				const tooBig = new Set(
					events.filter((e) => e.event === staged.tooBig).map((e) => e.event_id),
				);
				const sendable = events.filter((e) => !tooBig.has(e.event_id));
				if (staged.delivered !== undefined) {
					emitted.push(...sendable.slice(0, staged.delivered));
					throw Object.assign(new Error("stream down"), { delivered: staged.delivered });
				}
				emitted.push(...sendable);
				return { too_big: tooBig };
			},
		},
		meter: { record: () => {} },
		clock: { now: () => Date.now() },
	};
	return { deps, emitted, processed, looked };
}

function post(recorded: RecordedExport, init: { path?: string; token?: string } = {}): Request {
	return new Request(`https://ingest.example.test/posthog${init.path ?? "/i/v0/ai/otel"}`, {
		method: "POST",
		body: bodyOf(recorded),
		headers: {
			"content-type": recorded.contentType,
			...(recorded.contentEncoding ? { "content-encoding": recorded.contentEncoding } : {}),
			authorization: `Bearer ${init.token ?? TOKEN}`,
		},
	});
}

describe("/i/v0/ai/otel", () => {
	it("stores each AI span as an event and answers {}", async () => {
		const staged = deps();
		const response = await handleRequest(post(pythonProto), { deps: staged.deps });

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.text()).toBe("{}");
		expect(staged.emitted.map((e) => e.event)).toEqual(["$ai_generation", "$ai_span", "$ai_trace"]);
		expect(staged.emitted.every((e) => e.distinct_id === "py-user-1")).toBe(true);
	});

	it("answers at the trailing-slash path too", async () => {
		const response = await handleRequest(post(vercelJson, { path: "/i/v0/ai/otel/" }), {
			deps: deps().deps,
		});
		expect(response.status).toBe(200);
	});

	it("answers preflight, and refuses methods other than POST", async () => {
		const options = { deps: deps().deps };
		const preflight = await handleRequest(
			new Request("https://ingest.example.test/posthog/i/v0/ai/otel", {
				method: "OPTIONS",
				headers: {
					origin: "https://app.example",
					"access-control-request-headers": "authorization",
				},
			}),
			options,
		);
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-headers")).toBe("authorization");

		const get = await handleRequest(
			new Request("https://ingest.example.test/posthog/i/v0/ai/otel"),
			options,
		);
		expect(get.status).toBe(405);
	});

	it("test_quota_limit_exceeded_returns_400_with_no_events", async () => {
		const staged = deps({ tenant: { quota: { events_remaining: 0, over_limit: true } } });
		const response = await handleRequest(post(genaiProtoGzip), { deps: staged.deps });

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "quota exceeded" });
		expect(staged.emitted).toEqual([]);
	});

	it("asks the exporter to retry, with a 503, when the sink takes only part of the export", async () => {
		const staged = deps({ delivered: 1 });
		const response = await handleRequest(post(pythonProto), { deps: staged.deps });

		expect(response.status).toBe(503);
		expect(staged.emitted).toHaveLength(1);
	});

	it("writes a retried export under the same event ids, so event_id deduplicates it", async () => {
		const first = deps({ delivered: 1 });
		await handleRequest(post(pythonProto), { deps: first.deps });
		const retry = deps();
		await handleRequest(post(pythonProto), { deps: retry.deps });

		const landed = first.emitted[0]?.event_id;
		expect(landed).toBeDefined();
		expect(retry.emitted.map((e) => e.event_id)).toContain(landed);
	});

	it("oversized_spans_are_shed_and_warn_while_the_export_succeeds", async () => {
		const staged = deps({ tooBig: "$ai_trace" });
		const response = await handleRequest(post(pythonProto), { deps: staged.deps });

		expect(response.status).toBe(200);
		expect(staged.emitted.map((e) => e.event)).toEqual(["$ai_generation", "$ai_span"]);
	});

	it("both_spans_publish_when_no_byte_budget_is_configured", async () => {
		const staged = deps();
		const response = await handleRequest(post(vercelJson), { deps: staged.deps });
		expect(response.status).toBe(200);
		expect(staged.emitted).toHaveLength(2);
	});

	it("refuses an unknown project token with 401", async () => {
		const staged = deps();
		const response = await handleRequest(post(pythonProto, { token: "phc_nobody" }), {
			deps: staged.deps,
		});
		expect(response.status).toBe(401);
		expect(staged.emitted).toEqual([]);
	});

	it("reads an identified span's person without writing it, and gives anonymous ones none, looking nothing up", async () => {
		// PostHog's AI lane only reads persons, as the ingest core does for every AI event.
		const identified = deps();
		await handleRequest(post(pythonProto), { deps: identified.deps });
		expect(identified.processed).toEqual([]);
		expect(identified.looked).toEqual(["py-user-1"]);
		expect(identified.emitted[0]?.person_mode).toBe("full");

		// A span with nothing to identify its user: a gen_ai span with no resource.
		const anonymous = deps();
		const body = JSON.stringify({
			resourceSpans: [
				{
					scopeSpans: [
						{
							spans: [
								{
									traceId: "0102030405060708090a0b0c0d0e0f10",
									spanId: "0102030405060708",
									attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "chat" } }],
								},
							],
						},
					],
				},
			],
		});
		const response = await handleRequest(
			new Request("https://ingest.example.test/posthog/i/v0/ai/otel", {
				method: "POST",
				body,
				headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
			}),
			{ deps: anonymous.deps },
		);
		expect(response.status).toBe(200);
		expect(anonymous.emitted[0]?.person_mode).toBe("propertyless");
		expect(anonymous.processed).toEqual([]);
		expect(anonymous.looked).toEqual([]);
	});
});
