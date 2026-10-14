/**
 * PostHog's Brevo template tests
 * (`posthog/cdp/templates/brevo/test_template_brevo.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { template } from "./brevo.ts";
import { HogTemplateTest } from "./harness.fixture.ts";

const createInputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	apiKey: "apikey12345",
	email: "max@posthog.com",
	attributes: { EMAIL: "max@posthog.com", FIRSTNAME: "Max" },
	...overrides,
});

describe("Brevo template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(createInputs());
		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.brevo.com/v3/contacts",
			{
				method: "POST",
				headers: {
					"api-key": "apikey12345",
					"Content-Type": "application/json",
				},
				body: {
					email: "max@posthog.com",
					updateEnabled: true,
					attributes: { EMAIL: "max@posthog.com", FIRSTNAME: "Max" },
				},
			},
		]);
	});

	it("requires an identifier", () => {
		harness.runFunction(createInputs({ email: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([["No email set. Skipping..."]]);
	});
});
