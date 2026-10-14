/**
 * PostHog's Kudosity SMS template tests
 * (`posthog/cdp/templates/kudosity/test_template_kudosity.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./kudosity-sms.ts";

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	api_key: "test_api_key_123",
	sender: "Alerts",
	recipient: "+15555551234",
	track_links: false,
	debug: false,
	...overrides,
});

describe("Kudosity SMS template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(
			inputs({
				message: "🚨 Alert: API Error Rate is 156 (threshold: 100)",
				message_ref: "alert_alert-123",
			}),
			{
				event: {
					properties: {
						insight_name: "API Error Rate",
						current_value: "156",
						threshold_value: "100",
						alert_id: "alert-123",
					},
				},
			},
		);

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.transmitmessage.com/v2/sms",
			{
				method: "POST",
				headers: {
					"x-api-key": "test_api_key_123",
					"Content-Type": "application/json",
				},
				body: {
					message: "🚨 Alert: API Error Rate is 156 (threshold: 100)",
					sender: "Alerts",
					recipient: "+15555551234",
					message_ref: "alert_alert-123",
				},
			},
		]);
	});

	it("with track links enabled", () => {
		harness.runFunction(
			inputs({
				track_links: true,
				message: "🚨 Alert: Conversion Rate is 3.2% (threshold: 5%)",
				message_ref: "alert_alert-456",
			}),
			{
				event: {
					properties: {
						insight_name: "Conversion Rate",
						current_value: "3.2%",
						threshold_value: "5%",
						alert_id: "alert-456",
					},
				},
			},
		);

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body", {
			message: "🚨 Alert: Conversion Rate is 3.2% (threshold: 5%)",
			sender: "Alerts",
			recipient: "+15555551234",
			message_ref: "alert_alert-456",
			track_links: true,
		});
	});

	it("requires a recipient", () => {
		harness.runFunction(inputs({ recipient: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([["No recipient phone number set. Skipping..."]]);
	});

	it("requires a message", () => {
		harness.runFunction(inputs({ message: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([["No message set. Skipping..."]]);
	});

	it("with a simple message", () => {
		harness.runFunction(
			inputs({
				message: "Simple alert message",
				message_ref: "", // Optional field can be empty
			}),
			{ event: { properties: {} } },
		);

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body", {
			message: "Simple alert message",
			sender: "Alerts",
			recipient: "+15555551234",
		});
	});

	it("with debug mode", () => {
		harness.runFunction(inputs({ debug: true, message: "Test message" }), {
			event: { properties: {} },
		});

		// Debug mode should print extra information
		const printCalls = harness.getMockPrintCalls();
		expect(printCalls.length).toBeGreaterThan(0);
		expect(printCalls.some((call) => String(call).includes("Kudosity SMS Alert"))).toBe(true);
	});
});
