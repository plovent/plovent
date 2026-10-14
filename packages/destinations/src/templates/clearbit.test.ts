/**
 * PostHog's Clearbit template tests
 * (`posthog/cdp/templates/clearbit/test_template_clearbit.py` at `6e7cc9f`).
 */

import { beforeEach, describe, expect, it } from "vitest";
import { template } from "./clearbit.ts";
import { HogTemplateTest } from "./harness.fixture.ts";

const EXAMPLE_RESPONSE = {
	person: {
		id: "1234",
		name: { fullName: "Max the Hedgehog", givenName: "Max", familyName: "the Hedgehog" },
		email: "max@posthog.com",
	},
	company: {
		id: "1234",
		name: "PostHog",
		legalName: "PostHog Inc.",
		domain: "posthog.com",
	},
};

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	api_key: "API_KEY",
	email: "example@posthog.com",
	...overrides,
});

describe("Clearbit template", () => {
	// A harness each test, as Python's `setUp` makes one: a test replaces its fetch, and
	// `postHogCapture`'s calls are kept across runs.
	let harness: HogTemplateTest;
	beforeEach(() => {
		harness = new HogTemplateTest(template);
	});

	it("fetches data", () => {
		const res = harness.runFunction(inputs());

		expect(res.result).toBeNull();

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://person-stream.clearbit.com/v2/combined/find?email=example@posthog.com",
			{ method: "GET", headers: { Authorization: "Bearer API_KEY" } },
		]);

		expect(harness.getMockPrintCalls()).toEqual([["No Clearbit data found"]]);
	});

	it("does not fetch data if missing email", () => {
		const res = harness.runFunction(inputs({ email: "" }));

		expect(res.result).toBe(false);
		expect(harness.getMockFetchCalls()).toEqual([]);
	});

	it("does not fetch data if the person is already enriched", () => {
		const res = harness.runFunction(inputs(), {
			person: { properties: { clearbit_enriched: true } },
		});

		expect(res.result).toBe(false);
		expect(harness.getMockFetchCalls()).toEqual([]);
	});

	it("captures a PostHog event if found", () => {
		harness.mockFetch.mockImplementation(() => ({ status: 200, body: EXAMPLE_RESPONSE }));

		harness.runFunction(inputs());

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://person-stream.clearbit.com/v2/combined/find?email=example@posthog.com",
			{ method: "GET", headers: { Authorization: "Bearer API_KEY" } },
		]);

		expect(harness.getMockPrintCalls()).toEqual([
			["Clearbit data found - sending event to PostHog"],
		]);
		expect(harness.getMockPostHogCaptureCalls()).toEqual([
			[
				{
					event: "$set",
					distinct_id: "distinct-id",
					properties: {
						$lib: "hog_function",
						$hog_function_source: "https://us.posthog.com/hog_functions/1234",
						$set_once: {
							person: {
								id: "1234",
								name: {
									fullName: "Max the Hedgehog",
									givenName: "Max",
									familyName: "the Hedgehog",
								},
								email: "max@posthog.com",
							},
							company: {
								id: "1234",
								name: "PostHog",
								legalName: "PostHog Inc.",
								domain: "posthog.com",
							},
							clearbit_enriched: true,
						},
					},
				},
			],
		]);
	});
});
