/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the tests of
 * rust/capture/src/otel/providers.rs.
 */

import { describe, expect, it } from "vitest";
import { SUPPORTED_PROVIDERS } from "./providers.ts";

function attrsWith(key: string, value: string): Record<string, unknown> {
	return { [key]: value };
}

function getEventName(attrs: Record<string, unknown>): string | null {
	const provider = SUPPORTED_PROVIDERS.find((p) =>
		Object.keys(attrs).some((key) => p.prefixes.some((prefix) => key.startsWith(prefix))),
	);
	return provider ? provider.classify(attrs) : null;
}

describe("providers", () => {
	it("test_from_gen_ai_operation_name", () => {
		expect(getEventName(attrsWith("gen_ai.operation.name", "chat"))).toBe("$ai_generation");
		expect(getEventName(attrsWith("gen_ai.operation.name", "embeddings"))).toBe("$ai_embedding");
		expect(getEventName(attrsWith("gen_ai.operation.name", "unknown"))).toBe("$ai_span");
	});

	it.each([
		["ai.generateText.doGenerate", "$ai_generation"],
		["ai.streamText.doStream", "$ai_generation"],
		["ai.generateObject.doGenerate", "$ai_generation"],
		["ai.streamObject.doStream", "$ai_generation"],
		["ai.embed.doEmbed", "$ai_embedding"],
		["ai.embedMany.doEmbed", "$ai_embedding"],
		["ai.toolCall", "$ai_span"],
		["ai.generateText", "$ai_span"],
		["ai.streamText", "$ai_span"],
	])("test_from_vercel_ai_operation_id: ai.operationId=%s", (opId, expected) => {
		expect(getEventName(attrsWith("ai.operationId", opId))).toBe(expected);
	});

	it.each([
		["chat", "$ai_generation"],
		["completion", "$ai_generation"],
		["embedding", "$ai_embedding"],
		["embeddings", "$ai_embedding"],
		["rerank", "$ai_span"],
		["unknown", "$ai_span"],
	])("test_from_traceloop_request_type: llm.request.type=%s", (requestType, expected) => {
		expect(getEventName(attrsWith("llm.request.type", requestType))).toBe(expected);
	});

	it("test_vercel_ai_takes_precedence_over_gen_ai", () => {
		expect(getEventName({ "gen_ai.operation.name": "chat", "ai.operationId": "ai.toolCall" })).toBe(
			"$ai_span",
		);
	});

	it("test_vercel_ai_do_generate_with_gen_ai_attrs", () => {
		expect(
			getEventName({
				"gen_ai.request.model": "gpt-4",
				"ai.operationId": "ai.generateText.doGenerate",
			}),
		).toBe("$ai_generation");
	});

	it.each([
		["chat", "$ai_generation"],
		["embeddings", "$ai_embedding"],
		["execute_tool", "$ai_span"],
	])("test_ai_sdk_7_gen_ai_native_spans_classify_by_operation_name: %s", (operation, expected) => {
		expect(
			getEventName({
				"gen_ai.operation.name": operation,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
			}),
		).toBe(expected);
	});

	it("test_supported_provider_prefix_defaults_to_ai_span", () => {
		expect(getEventName(attrsWith("gen_ai.request.model", "gpt-4"))).toBe("$ai_span");
		expect(getEventName(attrsWith("eve.session.id", "session-123"))).toBe("$ai_span");
		expect(getEventName(attrsWith("pydantic_ai.agent_name", "my-agent"))).toBe("$ai_span");
		expect(getEventName(attrsWith("traceloop.workflow.name", "my-workflow"))).toBe("$ai_span");
	});

	it("test_traceloop_span_with_only_llm_request_type", () => {
		expect(getEventName(attrsWith("llm.request.type", "chat"))).toBe("$ai_generation");
		expect(getEventName(attrsWith("llm.request.type", "embedding"))).toBe("$ai_embedding");
	});

	it("test_unsupported_provider_returns_none", () => {
		expect(getEventName(attrsWith("logfire.msg", "running 1 tool"))).toBeNull();
	});

	it("test_irrelevant_span_returns_none", () => {
		expect(getEventName(attrsWith("http.request.method", "POST"))).toBeNull();
		expect(getEventName({})).toBeNull();
		expect(getEventName(attrsWith("langchain.chain.name", "my-chain"))).toBeNull();
	});
});
