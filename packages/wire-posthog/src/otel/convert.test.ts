/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/index.test.ts. Its assertions on
 * Prometheus counters become assertions on which middleware ran, read from
 * the `$ai_lib` each one sets: the counters are not ported.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mapOtelAttributes } from "./attribute-mapping.ts";
import { convertOtelEvent } from "./convert.ts";
import { createEvent } from "./test-helpers.ts";

vi.mock("./attribute-mapping.ts", () => ({ mapOtelAttributes: vi.fn() }));

const mockedMapOtelAttributes = vi.mocked(mapOtelAttributes);

describe("convertOtelEvent", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("library detection", () => {
		it.each([
			["no library markers", {}],
			["only gen_ai.system", { "gen_ai.system": "openai" }],
			["only gen_ai.provider.name", { "gen_ai.provider.name": "anthropic" }],
		])("runs general mapping directly when %s", (_label, properties) => {
			const event = createEvent("$ai_generation", properties);
			convertOtelEvent(event);
			expect(mockedMapOtelAttributes).toHaveBeenCalledWith(event);
			expect(event.properties?.$ai_lib).toBeUndefined();
		});

		it.each([
			["pydantic_ai.all_messages", { "pydantic_ai.all_messages": "[]" }],
			["logfire.msg", { "logfire.msg": "running 1 tool" }],
			["logfire.json_schema", { "logfire.json_schema": "{}" }],
			["model_request_parameters", { model_request_parameters: "{}" }],
		])("detects pydantic-ai library from %s attribute", (_label, properties) => {
			const event = createEvent("$ai_span", properties);
			convertOtelEvent(event);
			expect(mockedMapOtelAttributes).toHaveBeenCalledWith(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/pydantic-ai");
		});

		it("detects pydantic-ai even when gen_ai.system is set to a different provider", () => {
			const event = createEvent("$ai_generation", {
				"gen_ai.system": "openai",
				"logfire.json_schema": "{}",
			});
			convertOtelEvent(event);
			expect(mockedMapOtelAttributes).toHaveBeenCalledWith(event);
			expect(event.properties?.["logfire.json_schema"]).toBeUndefined();
		});

		it.each([
			["ai.operationId", { "ai.operationId": "ai.generateText.doGenerate" }],
			["ai.telemetry.functionId", { "ai.telemetry.functionId": "my-function" }],
		])("detects vercel-ai library from %s attribute", (_label, properties) => {
			const event = createEvent("$ai_generation", properties);
			convertOtelEvent(event);
			expect(mockedMapOtelAttributes).toHaveBeenCalledWith(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/vercel-ai");
		});

		it("prefers pydantic-ai detection over vercel-ai when both markers present", () => {
			const event = createEvent("$ai_generation", {
				"logfire.msg": "test",
				"ai.operationId": "ai.generateText.doGenerate",
			});
			convertOtelEvent(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/pydantic-ai");
		});
	});

	describe("traceloop detection", () => {
		it.each([
			["llm.request.type", { "llm.request.type": "chat" }],
			["traceloop.span.kind", { "traceloop.span.kind": "workflow" }],
			["traceloop.entity.name", { "traceloop.entity.name": "openai.chat" }],
		])("detects traceloop library from %s attribute", (_label, properties) => {
			const event = createEvent("$ai_span", properties);
			convertOtelEvent(event);
			expect(mockedMapOtelAttributes).toHaveBeenCalledWith(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/traceloop");
		});

		it("pydantic-ai markers take priority over traceloop markers", () => {
			const event = createEvent("$ai_span", {
				"logfire.msg": "agent run",
				"llm.request.type": "chat",
				"traceloop.span.kind": "workflow",
			});
			convertOtelEvent(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/pydantic-ai");
		});

		// vercel-ai matches the whole ai.* namespace, so it only stays off
		// traceloop spans because it is last in the registry.
		it("traceloop markers take priority over an ai.* attribute", () => {
			const event = createEvent("$ai_span", {
				"traceloop.span.kind": "workflow",
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
			});
			convertOtelEvent(event);
			expect(event.properties?.$ai_lib).toBe("opentelemetry/traceloop");
		});

		it("does not detect traceloop when no marker keys present", () => {
			const event = createEvent("$ai_generation", { "gen_ai.system": "openai" });
			convertOtelEvent(event);
			expect(event.properties?.$ai_lib).toBeUndefined();
		});
	});
});
