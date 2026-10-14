/**
 * PostHog's Klaviyo user template tests: `TestTemplateKlaviyoUser` in
 * `posthog/cdp/templates/klaviyo/test_template_klaviyo.py` at `6e7cc9f`.
 */

import { UncaughtHogVMException } from "@plovent/hog";
import { beforeEach, describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./klaviyo-user.ts";

const createInputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	apiKey: "API_KEY",
	email: "max@posthog.com",
	externalId: "EXTERNAL_ID",
	include_all_properties: false,
	customProperties: {
		first_name: "Max",
		last_name: "AI",
		title: "Hedgehog in Residence",
		organization: "PostHog",
		phone_number: "+0123456789",
	},
	...overrides,
});

/** What a run raised, as `pytest.raises` catches it. */
function raises(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("DID NOT RAISE");
}

describe("Klaviyo user template", () => {
	// A harness each test, as Python's `setUp` makes one: a test replaces its fetch.
	let harness: HogTemplateTest;
	beforeEach(() => {
		harness = new HogTemplateTest(template);
	});

	it("works", () => {
		harness.runFunction(createInputs(), {
			person: { properties: { $geoip_country_name: "United States", plan: "pay-as-you-go" } },
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://a.klaviyo.com/api/profile-import",
			{
				method: "POST",
				headers: {
					Authorization: "Klaviyo-API-Key API_KEY",
					revision: "2024-10-15",
					"Content-Type": "application/json",
				},
				body: {
					data: {
						type: "profile",
						attributes: {
							location: { country: "United States" },
							properties: {
								first_name: "Max",
								last_name: "AI",
								title: "Hedgehog in Residence",
								organization: "PostHog",
								phone_number: "+0123456789",
							},
							email: "max@posthog.com",
							external_id: "EXTERNAL_ID",
						},
					},
				},
			},
		]);
	});

	it("the body includes all properties if set", () => {
		harness.runFunction(createInputs({ include_all_properties: false }), {
			person: { properties: { $geoip_country_name: "United States", plan: "pay-as-you-go" } },
		});

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.data.attributes.properties", {
			first_name: "Max",
			last_name: "AI",
			title: "Hedgehog in Residence",
			organization: "PostHog",
			phone_number: "+0123456789",
		});

		harness.runFunction(createInputs({ include_all_properties: true }), {
			person: { properties: { $geoip_country_name: "United States", plan: "pay-as-you-go" } },
		});
		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.data.attributes.properties", {
			first_name: "Max",
			last_name: "AI",
			title: "Hedgehog in Residence",
			organization: "PostHog",
			phone_number: "+0123456789",
			plan: "pay-as-you-go",
		});
	});

	it("requires an identifier", () => {
		harness.runFunction(createInputs({ email: null, externalId: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([
			["Email or External ID has to be set. Skipping..."],
		]);
	});

	it("errors on a bad status", () => {
		harness.mockFetch.mockImplementation(() => ({ status: 400, body: { error: "error" } }));
		const error = raises(() => harness.runFunction(createInputs()));
		expect(error).toBeInstanceOf(UncaughtHogVMException);
		expect(error).toHaveProperty("message", "Error from a.klaviyo.com api: 400");
	});
});
