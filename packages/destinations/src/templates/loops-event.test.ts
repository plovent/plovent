/**
 * PostHog's Loops event template tests: `TestTemplateLoopsEvent` in
 * `posthog/cdp/templates/loops/test_template_loops.py` at `6e7cc9f`.
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./loops-event.ts";

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	apiKey: "1cac089e00a708680bdb1ed9f082d5bf",
	email: "max@posthog.com",
	include_all_properties: false,
	properties: { product: "PostHog" },
	...overrides,
});

describe("Loops event template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(inputs(), {
			person: {
				id: "c44562aa-c649-426a-a9d4-093fef0c2a4a",
				properties: { name: "Max", company: "PostHog" },
			},
			event: {
				event: "pageview",
				properties: { pathname: "/pricing" },
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://app.loops.so/api/v1/events/send",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer 1cac089e00a708680bdb1ed9f082d5bf",
				},
				body: {
					email: "max@posthog.com",
					userId: "c44562aa-c649-426a-a9d4-093fef0c2a4a",
					eventName: "pageview",
					eventProperties: {
						product: "PostHog",
					},
				},
			},
		]);
	});

	it("includes all properties", () => {
		harness.runFunction(inputs({ include_all_properties: true }), {
			person: {
				id: "c44562aa-c649-426a-a9d4-093fef0c2a4a",
				properties: { company: "PostHog" },
			},
			event: {
				event: "pageview",
				properties: { pathname: "/pricing" },
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://app.loops.so/api/v1/events/send",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer 1cac089e00a708680bdb1ed9f082d5bf",
				},
				body: {
					email: "max@posthog.com",
					userId: "c44562aa-c649-426a-a9d4-093fef0c2a4a",
					eventName: "pageview",
					eventProperties: {
						product: "PostHog",
						pathname: "/pricing",
					},
				},
			},
		]);
	});

	it("requires an identifier", () => {
		harness.runFunction(inputs({ email: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([["No email set. Skipping..."]]);
	});
});
