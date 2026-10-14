/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/middleware/vercel-ai.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mapOtelAttributes } from "../attribute-mapping.ts";
import { convertOtelEvent, type OtelEvent } from "../convert.ts";
import { createEvent } from "../test-helpers.ts";

vi.mock("../attribute-mapping.ts", () => ({ mapOtelAttributes: vi.fn() }));

const mockedMapOtelAttributes = vi.mocked(mapOtelAttributes);
const AI_CONTEXT_PREFIXES = ["ai.telemetry.metadata.", "ai.settings.context."];
const PROMOTED_CONTEXT_CASES: [string, string, string | number][] = AI_CONTEXT_PREFIXES.flatMap(
	(prefix): [string, string, string | number][] => [
		[prefix, "posthog_distinct_id", "user-1"],
		[prefix, "$ai_session_id", "session-123"],
		[prefix, "$ai_prompt_name", "my-prompt"],
		[prefix, "$ai_prompt_version", "v2"],
		[prefix, "$ai_prompt_version", 2],
	],
);

/**
 * The subset of mapOtelAttributes the middleware needs: gen_ai.input/output
 * messages into $ai_input/$ai_output_choices, and root spans into traces.
 */
function mockMapOtelAttributes(e: OtelEvent): void {
	const props = e.properties ?? {};
	const mappings: Record<string, string> = {
		"gen_ai.usage.input_tokens": "$ai_input_tokens",
		"gen_ai.usage.output_tokens": "$ai_output_tokens",
		"gen_ai.usage.cache_read.input_tokens": "$ai_cache_read_input_tokens",
		"gen_ai.usage.cache_creation.input_tokens": "$ai_cache_creation_input_tokens",
		"gen_ai.response.model": "$ai_model",
		"gen_ai.provider.name": "$ai_provider",
		$otel_span_name: "$ai_span_name",
	};
	if (props["gen_ai.input.messages"] !== undefined) {
		const val = props["gen_ai.input.messages"];
		props.$ai_input = typeof val === "string" ? JSON.parse(val) : val;
		delete props["gen_ai.input.messages"];
	}
	if (props["gen_ai.output.messages"] !== undefined) {
		const val = props["gen_ai.output.messages"];
		props.$ai_output_choices = typeof val === "string" ? JSON.parse(val) : val;
		delete props["gen_ai.output.messages"];
	}
	for (const [otelKey, phKey] of Object.entries(mappings)) {
		if (props[otelKey] !== undefined) {
			props[phKey] = props[otelKey];
			delete props[otelKey];
		}
	}
	if (e.event === "$ai_span" && !props.$ai_parent_id) e.event = "$ai_trace";
}

const props = (event: OtelEvent): Record<string, unknown> => event.properties ?? {};

describe("vercel-ai middleware", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockedMapOtelAttributes.mockImplementation(mockMapOtelAttributes);
	});

	describe("$ai_generation", () => {
		it("maps ai.prompt.messages to $ai_input and ai.response.text to $ai_output_choices", () => {
			const messages = JSON.stringify([
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: [{ type: "text", text: "Hi" }] },
			]);
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.prompt.messages": messages,
				"ai.response.text": "Hello there!",
				"gen_ai.system": "openai.responses",
				"gen_ai.request.model": "gpt-4o-mini",
				"gen_ai.usage.input_tokens": 23,
				"gen_ai.usage.output_tokens": 14,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_input).toEqual(JSON.parse(messages));
			expect(props(event).$ai_output_choices).toEqual([
				{ role: "assistant", content: "Hello there!" },
			]);
			expect(props(event)["ai.prompt.messages"]).toBeUndefined();
			expect(props(event)["ai.response.text"]).toBeUndefined();
			expect(props(event)["ai.operationId"]).toBeUndefined();
		});

		it("parses legacy ai.prompt.tools entries into gen_ai.tool.definitions", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.prompt.tools": [
					JSON.stringify({ type: "function", name: "get_weather", parameters: { type: "object" } }),
					"not json {",
				],
			});
			convertOtelEvent(event);

			expect(props(event)["gen_ai.tool.definitions"]).toEqual([
				{ type: "function", name: "get_weather", parameters: { type: "object" } },
				"not json {",
			]);
			expect(props(event)["ai.prompt.tools"]).toBeUndefined();
		});

		it("strips Vercel-specific attributes", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.telemetry.functionId": "my-func",
				"ai.model.id": "gpt-4o-mini",
				"ai.model.provider": "openai.responses",
				"ai.usage.promptTokens": 23,
				"ai.usage.completionTokens": 14,
				"ai.usage.tokens": 37,
				"ai.settings.maxRetries": 2,
				"ai.response.finishReason": "stop",
				"ai.response.id": "resp-123",
				"ai.response.model": "gpt-4o-mini",
				"ai.response.timestamp": "2024-01-01T00:00:00Z",
				"ai.response.providerMetadata": "{}",
				"ai.request.headers.user-agent": "ai/6.0.0",
				"ai.telemetry.metadata.provider": "vercel-ai",
				"operation.name": "ai.generateText.doGenerate my-func",
				"resource.name": "my-func",
			});
			convertOtelEvent(event);

			for (const key of Object.keys(props(event))) {
				expect(key).not.toMatch(/^ai\./);
				expect(key).not.toBe("operation.name");
				expect(key).not.toBe("resource.name");
			}
			expect(props(event).functionId).toBe("my-func");
			expect(props(event).$ai_stop_reason).toBe("stop");
		});

		it("maps the Vercel AI Gateway reported cost to $ai_total_cost_usd", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"gen_ai.response.model": "gpt-4o-mini",
				"gen_ai.usage.input_tokens": 23,
				"gen_ai.usage.output_tokens": 14,
				"ai.response.providerMetadata": JSON.stringify({ gateway: { cost: "0.001234" } }),
			});
			convertOtelEvent(event);

			expect(props(event).$ai_total_cost_usd).toBe(0.001234);
			expect(props(event).$ai_cost_passthrough).toBe(true);
			expect(props(event)["ai.response.providerMetadata"]).toBeUndefined();
		});

		it("does not override a total cost the caller already set", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				$ai_total_cost_usd: 0.5,
				"ai.response.providerMetadata": JSON.stringify({ gateway: { cost: "0.001234" } }),
			});
			convertOtelEvent(event);

			expect(props(event).$ai_total_cost_usd).toBe(0.5);
			expect(props(event).$ai_cost_passthrough).toBeUndefined();
		});

		// The AI SDK records the same providerMetadata on the parent ai.generateText span.
		it("leaves the gateway cost off the parent span", () => {
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateText",
				$ai_parent_id: "parent-1",
				"ai.response.providerMetadata": JSON.stringify({ gateway: { cost: "0.001234" } }),
			});
			convertOtelEvent(event);

			expect(props(event).$ai_total_cost_usd).toBeUndefined();
			expect(props(event).$ai_cost_passthrough).toBeUndefined();
		});

		it.each([
			["no gateway cost", JSON.stringify({ gateway: { generationId: "gen-1" } })],
			["non-numeric cost", JSON.stringify({ gateway: { cost: "free" } })],
			["no gateway metadata", "{}"],
			["malformed json", "not json"],
		])("leaves cost unset when providerMetadata has %s", (_label, providerMetadata) => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.response.providerMetadata": providerMetadata,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_total_cost_usd).toBeUndefined();
			expect(props(event).$ai_cost_passthrough).toBeUndefined();
		});

		it("ignores empty functionId telemetry", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.telemetry.functionId": "",
			});
			convertOtelEvent(event);

			expect(props(event).functionId).toBeUndefined();
			expect(props(event)["ai.telemetry.functionId"]).toBeUndefined();
		});

		it("maps gen_ai.response.finish_reasons array to $ai_stop_reason", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"gen_ai.response.finish_reasons": ["length"],
			});
			convertOtelEvent(event);

			expect(props(event)["gen_ai.response.finish_reasons"]).toBeUndefined();
			expect(props(event).$ai_stop_reason).toBe("length");
		});

		it("ignores an oversized stop reason and falls through to the next source", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.response.finishReason": "x".repeat(129),
				"gen_ai.response.finish_reasons": ["stop"],
			});
			convertOtelEvent(event);

			expect(props(event).$ai_stop_reason).toBe("stop");
		});

		it("normalizes AI SDK v7 detailed usage without relying on global cache semantics", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.streamText.doStream",
				"gen_ai.provider.name": "gateway",
				"gen_ai.response.model": "gemini-2.5-pro",
				"gen_ai.usage.input_tokens": 100,
				"gen_ai.usage.output_tokens": 20,
				"gen_ai.usage.cache_read.input_tokens": 80,
				"gen_ai.usage.cache_creation.input_tokens": 10,
				"ai.usage.inputTokenDetails.noCacheTokens": 10,
				"ai.usage.outputTokenDetails.textTokens": 15,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
			});
			convertOtelEvent(event);

			expect(props(event)).toMatchObject({
				$ai_provider: "gateway",
				$ai_model: "gemini-2.5-pro",
				$ai_input_tokens: 100,
				$ai_output_tokens: 20,
				$ai_cache_read_input_tokens: 80,
				$ai_cache_creation_input_tokens: 10,
				$ai_reasoning_tokens: 5,
				$ai_cache_reporting_exclusive: false,
				$ai_framework: "vercel",
				$ai_text_output_tokens: 15,
			});
			expect(props(event)["ai.usage.inputTokenDetails.noCacheTokens"]).toBeUndefined();
			expect(props(event)["ai.usage.outputTokenDetails.textTokens"]).toBeUndefined();
		});

		it("preserves explicit cache reporting semantics on AI SDK v7 spans", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"gen_ai.usage.cache_read.input_tokens": 80,
				$ai_cache_reporting_exclusive: true,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_cache_reporting_exclusive).toBe(true);
			expect(props(event).$ai_framework).toBe("vercel");
		});

		it("does not add AI SDK v7 cache semantics when detailed cache usage is absent", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"gen_ai.usage.input_tokens": 100,
				"gen_ai.usage.output_tokens": 20,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_input_tokens).toBe(100);
			expect(props(event).$ai_output_tokens).toBe(20);
			expect(props(event).$ai_cache_reporting_exclusive).toBeUndefined();
			expect(props(event).$ai_framework).toBe("vercel");
		});

		it("preserves explicit text output tokens when AI SDK v7 reasoning details are present", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.streamText.doStream",
				"gen_ai.response.model": "gemini-2.5-pro",
				"gen_ai.usage.output_tokens": 20,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
				$ai_text_output_tokens: 99,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_output_tokens).toBe(20);
			expect(props(event).$ai_reasoning_tokens).toBe(5);
			expect(props(event).$ai_text_output_tokens).toBe(99);
		});

		it("does not split text output tokens for non-Gemini reasoning models", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.streamText.doStream",
				"gen_ai.response.model": "o1-mini",
				"gen_ai.usage.output_tokens": 20,
				"ai.usage.outputTokenDetails.textTokens": 15,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_output_tokens).toBe(20);
			expect(props(event).$ai_reasoning_tokens).toBe(5);
			expect(props(event).$ai_text_output_tokens).toBeUndefined();
			expect(props(event)["ai.usage.outputTokenDetails.textTokens"]).toBeUndefined();
		});

		it("derives Gemini text output tokens when AI SDK v7 omits text token details", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.streamText.doStream",
				"gen_ai.response.model": "gemini-2.5-pro",
				"gen_ai.usage.output_tokens": 20,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
			});
			convertOtelEvent(event);

			expect(props(event).$ai_output_tokens).toBe(20);
			expect(props(event).$ai_reasoning_tokens).toBe(5);
			expect(props(event).$ai_text_output_tokens).toBe(15);
		});

		it("leaves $ai_stop_reason undefined when no finish reason is present", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_stop_reason).toBeUndefined();
		});

		it.each(PROMOTED_CONTEXT_CASES)(
			"promotes %s%s value %p to event properties",
			(prefix, key, value) => {
				const event = createEvent("$ai_generation", {
					"ai.operationId": "ai.generateText.doGenerate",
					[`${prefix}${key}`]: value,
					[`${prefix}org_id`]: "org-456",
				});
				convertOtelEvent(event);

				expect(props(event)[key]).toBe(value);
				expect(props(event)[`${prefix}org_id`]).toBeUndefined();
				expect(props(event)[`${prefix}${key}`]).toBeUndefined();
			},
		);

		it.each(AI_CONTEXT_PREFIXES)("promotes posthog_-prefixed values from %s", (prefix) => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				[`${prefix}posthog_tags`]: ["beta"],
			});
			convertOtelEvent(event);

			expect(props(event).tags).toEqual(["beta"]);
			expect(props(event)[`${prefix}posthog_tags`]).toBeUndefined();
		});

		it.each(AI_CONTEXT_PREFIXES)(
			"uses posthog_distinct_id from %s as the event distinct_id without creating a bare distinct_id property",
			(prefix) => {
				const event = createEvent("$ai_generation", {
					"ai.operationId": "ai.generateText.doGenerate",
					[`${prefix}posthog_distinct_id`]: "user-1",
				});
				convertOtelEvent(event);

				expect(event.distinct_id).toBe("user-1");
				expect(props(event).distinct_id).toBeUndefined();
			},
		);

		it("prefers telemetry metadata over runtime context", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.telemetry.metadata.posthog_distinct_id": "metadata-user",
				"ai.settings.context.posthog_distinct_id": "context-user",
			});
			convertOtelEvent(event);

			expect(event.distinct_id).toBe("metadata-user");
			expect(props(event)["ai.telemetry.metadata.posthog_distinct_id"]).toBeUndefined();
			expect(props(event)["ai.settings.context.posthog_distinct_id"]).toBeUndefined();
		});

		it("ignores empty posthog_distinct_id metadata", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.telemetry.metadata.posthog_distinct_id": "",
			});
			convertOtelEvent(event);

			expect(props(event).posthog_distinct_id).toBeUndefined();
			expect(event.distinct_id).toBe("user-123");
		});

		it.each(["$ai_session_id", "$ai_prompt_name", "$ai_prompt_version"])(
			"ignores empty ai.telemetry.metadata.%s",
			(key) => {
				const event = createEvent("$ai_generation", {
					"ai.operationId": "ai.generateText.doGenerate",
					[`ai.telemetry.metadata.${key}`]: "",
				});
				convertOtelEvent(event);

				expect(props(event)[key]).toBeUndefined();
				expect(props(event)[`ai.telemetry.metadata.${key}`]).toBeUndefined();
			},
		);

		it.each([0, -1, 1.5])(
			"ignores invalid numeric ai.telemetry.metadata.$ai_prompt_version=%s",
			(value) => {
				const event = createEvent("$ai_generation", {
					"ai.operationId": "ai.generateText.doGenerate",
					"ai.telemetry.metadata.$ai_prompt_version": value,
				});
				convertOtelEvent(event);

				expect(props(event).$ai_prompt_version).toBeUndefined();
				expect(props(event)["ai.telemetry.metadata.$ai_prompt_version"]).toBeUndefined();
			},
		);

		it.each(AI_CONTEXT_PREFIXES)("promotes %s$groups so the mapper can parse it", (prefix) => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				[`${prefix}$groups`]: '{"organization":"org-1"}',
			});
			convertOtelEvent(event);

			expect(props(event).$groups).toBe('{"organization":"org-1"}');
			expect(props(event)[`${prefix}$groups`]).toBeUndefined();
		});

		it.each(["", 42, true, ["org-1"]])(
			"does not promote invalid groups metadata %p",
			(metadataGroups) => {
				const event = createEvent("$ai_generation", {
					"ai.operationId": "ai.generateText.doGenerate",
					"ai.telemetry.metadata.$groups": metadataGroups,
				});
				convertOtelEvent(event);

				expect(props(event).$groups).toBeUndefined();
				expect(props(event)["ai.telemetry.metadata.$groups"]).toBeUndefined();
			},
		);

		it("preserves a directly-set $groups attribute over telemetry metadata", () => {
			const directGroups = '{"organization":"direct-org"}';
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				$groups: directGroups,
				"ai.telemetry.metadata.$groups": '{"organization":"metadata-org"}',
			});
			convertOtelEvent(event);

			expect(props(event).$groups).toBe(directGroups);
			expect(props(event)["ai.telemetry.metadata.$groups"]).toBeUndefined();
		});

		it.each([
			["custom-span", "custom-span"],
			["", "my-func"],
		])(
			"span-name metadata %p overrides the functionId-derived name to %p",
			(metadataName, expected) => {
				const event = createEvent("$ai_trace", {
					"ai.telemetry.functionId": "my-func",
					"ai.telemetry.metadata.$ai_span_name": metadataName,
				});
				convertOtelEvent(event);

				expect(props(event).$ai_span_name).toBe(expected);
				expect(props(event)["ai.telemetry.metadata.$ai_span_name"]).toBeUndefined();
			},
		);

		it("does not apply span-name metadata to a provider generation span", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				$ai_span_name: "ai.generateText.doGenerate",
				"ai.telemetry.metadata.$ai_span_name": "custom-span",
			});
			convertOtelEvent(event);

			expect(props(event).$ai_span_name).toBe("ai.generateText.doGenerate");
			expect(props(event)["ai.telemetry.metadata.$ai_span_name"]).toBeUndefined();
		});
	});

	describe("$ai_trace (top-level span)", () => {
		it("extracts input/output state from ai.prompt JSON array on top-level span", () => {
			const messages = [
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: [{ type: "text", text: "Hello" }] },
			];
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateText",
				"ai.prompt": JSON.stringify(messages),
				"ai.response.text": "Hi there!",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_trace");
			expect(props(event).$ai_input_state).toEqual(messages[1]);
			expect(props(event).$ai_output_state).toEqual({ role: "assistant", content: "Hi there!" });
		});

		it("wraps plain string ai.prompt as user message", () => {
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateText",
				"ai.prompt": "Write a short story about a cat.",
				"ai.response.text": "Once upon a time...",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_trace");
			expect(props(event).$ai_input_state).toEqual({
				role: "user",
				content: "Write a short story about a cat.",
			});
			expect(props(event).$ai_output_state).toEqual({
				role: "assistant",
				content: "Once upon a time...",
			});
		});

		it("prefers ai.prompt.messages over ai.prompt on provider-level spans", () => {
			const messages = [
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: [{ type: "text", text: "Hello" }] },
			];
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateText",
				"ai.prompt.messages": JSON.stringify(messages),
				"ai.prompt": "raw prompt",
				"ai.response.text": "Hi there!",
			});
			convertOtelEvent(event);

			expect(props(event).$ai_input_state).toEqual(messages[1]);
		});

		it("extracts input from ai.prompt { system, messages } object (AI SDK v6 streamText)", () => {
			const messages = [{ role: "user", content: "Hello" }];
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.streamText",
				"ai.prompt": JSON.stringify({ system: "You are helpful.", messages }),
				"ai.response.text": "Hi there!",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_trace");
			expect(props(event).$ai_input).toEqual([
				{ role: "system", content: "You are helpful." },
				...messages,
			]);
			expect(props(event).$ai_input_state).toEqual(messages[0]);
			expect(props(event).$ai_output_state).toEqual({ role: "assistant", content: "Hi there!" });
		});

		it("extracts input from ai.prompt { system, prompt } object (generateObject)", () => {
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateObject",
				"ai.prompt": JSON.stringify({ system: "You are helpful.", prompt: "Write a haiku." }),
				"ai.response.text": "...",
			});
			convertOtelEvent(event);

			expect(props(event).$ai_input).toEqual([
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: "Write a haiku." },
			]);
			expect(props(event).$ai_input_state).toEqual({ role: "user", content: "Write a haiku." });
		});

		it("uses the last user message for $ai_input_state on multi-turn traces", () => {
			const messages = [
				{ role: "user", content: "First question" },
				{ role: "assistant", content: "First answer" },
				{ role: "user", content: "Second question" },
			];
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.streamText",
				"ai.prompt": JSON.stringify({ messages }),
				"ai.response.text": "Second answer",
			});
			convertOtelEvent(event);

			expect(props(event).$ai_input_state).toEqual({ role: "user", content: "Second question" });
		});
	});

	describe("tool call $ai_span", () => {
		it("maps tool call attributes to state properties", () => {
			const toolArgs = { latitude: 45.5, longitude: -73.5, location_name: "Montreal" };
			const event = createEvent("$ai_span", {
				$ai_parent_id: "parent-1",
				"ai.operationId": "ai.toolCall",
				"ai.toolCall.name": "get_weather",
				"ai.toolCall.id": "call-123",
				"ai.toolCall.args": JSON.stringify(toolArgs),
				"ai.toolCall.result": '"Sunny, 25°C"',
			});
			convertOtelEvent(event);

			expect(props(event).$ai_span_name).toBe("get_weather");
			expect(props(event).$ai_input_state).toEqual(toolArgs);
			expect(props(event).$ai_output_state).toBe("Sunny, 25°C");
			for (const key of [
				"ai.toolCall.name",
				"ai.toolCall.id",
				"ai.toolCall.args",
				"ai.toolCall.result",
			]) {
				expect(props(event)[key]).toBeUndefined();
			}
		});

		it("keeps tool args as string when JSON parsing fails", () => {
			const event = createEvent("$ai_span", {
				$ai_parent_id: "parent-1",
				"ai.operationId": "ai.toolCall",
				"ai.toolCall.name": "my_tool",
				"ai.toolCall.args": "not json",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_input_state).toBe("not json");
		});
	});

	describe("functionId as $ai_span_name", () => {
		it("overrides the generic name on a top-level wrapper span promoted to $ai_trace", () => {
			const event = createEvent("$ai_span", {
				"ai.operationId": "ai.generateText",
				"ai.telemetry.functionId": "my-func",
				$ai_span_name: "ai.generateText",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_trace");
			expect(props(event).$ai_span_name).toBe("my-func");
		});

		it("overrides the generic name on a $ai_trace event", () => {
			const event = createEvent("$ai_trace", {
				"ai.operationId": "ai.generateText",
				"ai.telemetry.functionId": "my-func",
				$ai_span_name: "ai.generateText",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_span_name).toBe("my-func");
		});

		it("leaves $ai_span_name untouched when functionId is empty", () => {
			const event = createEvent("$ai_trace", {
				"ai.operationId": "ai.generateText",
				"ai.telemetry.functionId": "",
				$ai_span_name: "ai.generateText",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_span_name).toBe("ai.generateText");
		});

		it("leaves $ai_span_name untouched when no functionId is set", () => {
			const event = createEvent("$ai_trace", {
				"ai.operationId": "ai.generateText",
				$ai_span_name: "ai.generateText",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_span_name).toBe("ai.generateText");
		});

		it("does not override $ai_span_name on a .doGenerate generation span", () => {
			const event = createEvent("$ai_generation", {
				"ai.operationId": "ai.generateText.doGenerate",
				"ai.telemetry.functionId": "my-func",
				$ai_span_name: "ai.generateText.doGenerate",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_span_name).toBe("ai.generateText.doGenerate");
		});

		it("preserves the tool name on an ai.toolCall span carrying functionId", () => {
			const event = createEvent("$ai_span", {
				$ai_parent_id: "parent-1",
				"ai.operationId": "ai.toolCall",
				"ai.telemetry.functionId": "my-func",
				"ai.toolCall.name": "get_weather",
			});
			convertOtelEvent(event);
			expect(props(event).$ai_span_name).toBe("get_weather");
		});
	});

	describe("sets $ai_lib", () => {
		it.each(["$ai_generation", "$ai_span"])("sets $ai_lib on %s events", (eventType) => {
			const event = createEvent(eventType, { "ai.operationId": "ai.generateText.doGenerate" });
			convertOtelEvent(event);
			expect(props(event).$ai_lib).toBe("opentelemetry/vercel-ai");
			expect(props(event).$ai_framework).toBe("vercel");
		});
	});

	describe("AI SDK 7 gen_ai-native spans", () => {
		it("processes a gen_ai-native generation that carries only ai.usage.* and ai.telemetry.metadata.*", () => {
			const event = createEvent("$ai_generation", {
				"gen_ai.operation.name": "chat",
				"gen_ai.response.model": "gemini-2.5-pro",
				"gen_ai.usage.output_tokens": 20,
				"ai.usage.outputTokenDetails.reasoningTokens": 5,
				"ai.telemetry.metadata.$ai_session_id": "session-abc",
				$ai_parent_id: "parent-span",
			});
			convertOtelEvent(event);

			expect(props(event).$ai_session_id).toBe("session-abc");
			expect(props(event).$ai_reasoning_tokens).toBe(5);
			expect(props(event).$ai_framework).toBe("vercel");
			expect(props(event).$ai_lib).toBe("opentelemetry/vercel-ai");
			expect(props(event)["ai.telemetry.metadata.$ai_session_id"]).toBeUndefined();
			expect(props(event)["ai.usage.outputTokenDetails.reasoningTokens"]).toBeUndefined();
		});
	});

	describe("Eve", () => {
		it("normalizes Eve attributes from AI SDK runtime context", () => {
			const event = createEvent("$ai_span", {
				"ai.settings.context.eve.version": "0.27.8",
				"ai.settings.context.eve.session.id": "session-123",
				"ai.settings.context.eve.turn.id": "turn-1",
				"ai.settings.context.posthog_distinct_id": "user-1",
				$ai_parent_id: "eve-turn-span",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_span");
			expect(event.distinct_id).toBe("user-1");
			expect(props(event).$ai_framework).toBe("eve");
			expect(props(event).$ai_session_id).toBe("session-123");
			expect(props(event)["eve.turn.id"]).toBe("turn-1");
			expect(props(event)["ai.settings.context.eve.version"]).toBeUndefined();
			expect(props(event)["ai.settings.context.eve.session.id"]).toBeUndefined();
			expect(props(event)["ai.settings.context.eve.turn.id"]).toBeUndefined();
		});

		it("normalizes Eve turns with filtered Workflow parents as trace roots", () => {
			const event = createEvent("$ai_span", {
				"eve.version": "0.27.8",
				"eve.environment": "production",
				"eve.session.id": "session-123",
				"eve.turn.id": "turn-1",
				"ai.telemetry.functionId": "customer-support",
				$ai_parent_id: "filtered-workflow-step",
				$otel_span_name: "ai.eve.turn",
			});
			convertOtelEvent(event);

			expect(event.event).toBe("$ai_trace");
			expect(props(event).$ai_parent_id).toBeUndefined();
			expect(props(event).$ai_span_name).toBe("customer-support");
			expect(props(event).$ai_framework).toBe("eve");
			expect(props(event).$ai_session_id).toBe("session-123");
			expect(props(event)["eve.session.id"]).toBeUndefined();
			expect(props(event).$ai_lib).toBe("opentelemetry/vercel-ai");
			expect(props(event)["eve.turn.id"]).toBe("turn-1");
		});
	});
});
