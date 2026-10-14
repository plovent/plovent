/**
 * PostHog's Customer.io template tests
 * (`posthog/cdp/templates/customerio/test_template_customerio.py` at `6e7cc9f`).
 * Not ported: `TestTemplateMigration`, which tests the migration from the
 * legacy Customer.io plugin (`TemplateCustomerioMigrator` on Django's
 * `PluginConfig`).
 */

import { UncaughtHogVMException } from "@plovent/hog";
import { beforeEach, describe, expect, it } from "vitest";
import { template } from "./customerio.ts";
import { HogTemplateTest } from "./harness.fixture.ts";

const createInputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	site_id: "SITE_ID",
	token: "TOKEN",
	host: "track.customer.io",
	action: "automatic",
	include_all_properties: false,
	identifier_key: "email",
	identifier_value: "example@posthog.com",
	attributes: { name: "example" },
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

describe("Customer.io template", () => {
	// A harness each test, as Python's `setUp` makes one: a test replaces its fetch.
	let harness: HogTemplateTest;
	beforeEach(() => {
		harness = new HogTemplateTest(template);
	});

	it("works", () => {
		harness.runFunction(createInputs(), {
			event: { event: "$pageview", properties: { url: "https://example.com" } },
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://track.customer.io/api/v2/entity",
			{
				method: "POST",
				headers: {
					"User-Agent": "PostHog Customer.io App",
					Authorization: "Basic U0lURV9JRDpUT0tFTg==",
					"Content-Type": "application/json",
				},
				body: {
					type: "person",
					action: "page",
					name: null,
					identifiers: { email: "example@posthog.com" },
					attributes: { name: "example" },
					timestamp: 1704067200,
				},
			},
		]);
	});

	it("truncates long values", () => {
		harness.runFunction(createInputs({ include_all_properties: true }), {
			event: {
				event: "$pageview",
				properties: { url: `https://example.com/${"12345".repeat(200)}` },
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://track.customer.io/api/v2/entity",
			{
				method: "POST",
				headers: {
					"User-Agent": "PostHog Customer.io App",
					Authorization: "Basic U0lURV9JRDpUT0tFTg==",
					"Content-Type": "application/json",
				},
				body: {
					type: "person",
					action: "page",
					name: null,
					identifiers: { email: "example@posthog.com" },
					attributes: {
						// PostHog's 1,000-character literal: the URL cut after 196 of its 200 "12345"s.
						url: `https://example.com/${"12345".repeat(196)}`,
						name: "example",
					},
					timestamp: 1704067200,
				},
			},
		]);
	});

	it("the body includes all properties if set", () => {
		harness.runFunction(createInputs({ include_all_properties: false }));

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.attributes", {
			name: "example",
		});

		harness.runFunction(createInputs({ include_all_properties: true }));

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.attributes", {
			$current_url: "https://example.com",
			name: "example",
		});

		harness.runFunction(createInputs({ include_all_properties: true, action: "identify" }));

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.attributes", {
			email: "example@posthog.com",
			name: "example",
		});
	});

	it("automatic action mapping", () => {
		const cases: [string, string][] = [
			["$identify", "identify"],
			["$set", "identify"],
			["$pageview", "page"],
			["$screen", "screen"],
			["$autocapture", "event"],
			["custom", "event"],
		];
		for (const [eventName, expectedAction] of cases) {
			harness.runFunction(createInputs(), {
				event: { event: eventName, properties: { url: "https://example.com" } },
			});

			expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.action", expectedAction);
		}
	});

	it("enforced action", () => {
		for (const eventName of ["$identify", "$pageview", "$screen", "$autocapture", "custom"]) {
			harness.runFunction(createInputs({ action: "event" }), {
				event: { event: eventName, properties: { url: "https://example.com" } },
			});

			expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.action", "event");
			expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.name", eventName);
		}
	});

	it("requires an identifier", () => {
		harness.runFunction(createInputs({ identifier_key: "email", identifier_value: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([
			["No identifier set. Skipping as identifier is required."],
		]);
	});

	it("errors on a bad status", () => {
		harness.mockFetch.mockImplementation(() => ({ status: 400, body: { error: "error" } }));
		const error = raises(() => harness.runFunction(createInputs()));
		expect(error).toBeInstanceOf(UncaughtHogVMException);
		expect(error).toHaveProperty("message", "Error from customer.io api: 400: {'error': 'error'}");
	});
});
