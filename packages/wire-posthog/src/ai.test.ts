/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: nodejs/src/ingestion/common/steps/
 * event-processing/strip-person-update-properties-step.test.ts, for what an AI
 * event keeps; and, at commit 32e0679b710122a757add9471be29002d32b993c, the
 * prefix column of `from_event_name_mapping` in rust/capture/src/v0_request.rs
 * and of `destination_for_event_name_mapping` in its v1/analytics/process.rs,
 * for what an AI event is. Each `it` names the test it ports.
 */

import { describe, expect, it } from "vitest";
import { isAiEvent } from "./ai.ts";
import { withoutPersonUpdates } from "./normalize.ts";

describe("withoutPersonUpdates", () => {
	it("strips both $set and $set_once while keeping other properties", () => {
		const wire = {
			event: "$ai_generation",
			properties: {
				$set: { email: "user@example.com" },
				$set_once: { initial_referrer: "google" },
				$current_url: "http://example.com",
				foo: "bar",
			},
		};
		expect(withoutPersonUpdates(wire).properties).toEqual({
			$current_url: "http://example.com",
			foo: "bar",
		});
	});

	it.each(["$set", "$set_once"])("strips %s when it is the only update property present", (key) => {
		const stripped = withoutPersonUpdates({
			event: "$ai_span",
			properties: { [key]: { email: "user@example.com" }, kept: "value" },
		});
		expect(stripped.properties).toEqual({ kept: "value" });
	});

	it("leaves properties untouched when neither $set nor $set_once is present", () => {
		const properties = { $current_url: "http://example.com", foo: "bar" };
		expect(withoutPersonUpdates({ event: "$ai_trace", properties }).properties).toEqual(properties);
	});

	it("handles an event with no properties without throwing", () => {
		expect(withoutPersonUpdates({ event: "$ai_trace" })).toEqual({ event: "$ai_trace" });
	});

	// Where Plovent differs: it takes the copy, and reads `$set` sent
	// beside the properties too, which PostHog's normalizeEvent moves into them.
	it("strips them beside the properties too, keeps $unset, and changes nothing it was given", () => {
		const wire = {
			event: "$ai_generation",
			$set: { plan: "pro" },
			$set_once: { first: 1 },
			properties: { $set: { a: 1 }, $unset: ["gone"] },
		};
		const stripped = withoutPersonUpdates(wire);
		expect(stripped).toEqual({ event: "$ai_generation", properties: { $unset: ["gone"] } });
		expect(wire.properties.$set).toEqual({ a: 1 });
		expect(wire.$set).toEqual({ plan: "pro" });
	});
});

describe("isAiEvent", () => {
	// from_event_name_mapping, destination_for_event_name_mapping: under the
	// prefix predicate, the column this follows.
	it.each([
		["$ai_generation", true],
		["$ai_span", true],
		["$ai_trace", true],
		["$ai_generation_summary", true],
		["$ai_evaluation_report", true],
		// Off PostHog's old list, and AI events all the same.
		["$ai_call", true],
		["$ai_generation_enriched", true],
		["$ai_model_failover", true],
		["$ai_", true],
		// Names that only look like the prefix.
		["$ai", false],
		["$aigeneration", false],
		["ai_generation", false],
		["$AI_generation", false],
		["$exception", false],
		["$$heatmap", false],
		["$pageview", false],
		["custom_event", false],
		[undefined, false],
	])("%s: %s", (event, expected) => {
		expect(isAiEvent({ event })).toBe(expected);
	});
});
