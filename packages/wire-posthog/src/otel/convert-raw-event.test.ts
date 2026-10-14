/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/convert-raw-event.test.ts.
 */

import { describe, expect, it } from "vitest";
import { convertRawEvent, type OtelEvent } from "./convert.ts";

const createEvent = (properties?: Record<string, unknown>): OtelEvent => ({
	event: "$ai_generation",
	distinct_id: "user-123",
	...(properties ? { properties } : {}),
});

describe("convertRawEvent", () => {
	it("maps OTel attributes to PostHog properties when source is otel", () => {
		const event = createEvent({
			$ai_ingestion_source: "otel",
			"gen_ai.request.model": "gpt-4",
			"gen_ai.provider.name": "openai",
		});

		convertRawEvent(event);

		expect(event.properties?.$ai_model).toBe("gpt-4");
		expect(event.properties?.$ai_provider).toBe("openai");
		expect(event.properties?.["gen_ai.request.model"]).toBeUndefined();
		expect(event.properties?.["gen_ai.provider.name"]).toBeUndefined();
	});

	it.each([
		["undefined source", {}],
		["sdk source", { $ai_ingestion_source: "sdk" }],
		["missing properties", undefined],
	])("is a no-op when %s", (_label, properties) => {
		const event = createEvent(properties);
		const before = event.properties ? { ...event.properties } : undefined;
		convertRawEvent(event);
		expect(event.properties).toEqual(before);
	});

	describe("debug mode", () => {
		it("sets $ai_debug flag and snapshots raw properties into $ai_debug_data", () => {
			const event = createEvent({
				$ai_ingestion_source: "otel",
				"posthog.ai.debug": "true",
				"gen_ai.request.model": "gpt-4",
				"gen_ai.provider.name": "openai",
			});

			convertRawEvent(event);

			expect(event.properties?.$ai_model).toBe("gpt-4");
			expect(event.properties?.["gen_ai.request.model"]).toBeUndefined();

			expect(event.properties?.$ai_debug).toBe(true);
			expect(event.properties?.$ai_debug_data).toMatchObject({
				"gen_ai.request.model": "gpt-4",
				"gen_ai.provider.name": "openai",
			});
		});

		it.each([
			["absent", { $ai_ingestion_source: "otel", "gen_ai.request.model": "gpt-4" }],
			[
				"empty string",
				{ $ai_ingestion_source: "otel", "posthog.ai.debug": "", "gen_ai.request.model": "gpt-4" },
			],
			[
				"zero",
				{ $ai_ingestion_source: "otel", "posthog.ai.debug": 0, "gen_ai.request.model": "gpt-4" },
			],
			[
				"false",
				{
					$ai_ingestion_source: "otel",
					"posthog.ai.debug": false,
					"gen_ai.request.model": "gpt-4",
				},
			],
		])("does not set debug properties when posthog.ai.debug is %s", (_label, properties) => {
			const event = createEvent(properties);
			convertRawEvent(event);
			expect(event.properties?.$ai_debug).toBeUndefined();
			expect(event.properties?.$ai_debug_data).toBeUndefined();
		});
	});
});
