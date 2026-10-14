/**
 * PostHog's June.so template tests
 * (`posthog/cdp/templates/june/test_june_template.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./june.ts";

const createInputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	apiKey: "abcdef123456",
	include_all_properties: false,
	properties: { name: "Max AI", email: "max@posthog.com" },
	...overrides,
});

describe("June.so template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(createInputs(), {
			event: {
				event: "$pageview",
				uuid: "151234234",
				distinct_id: "abc123",
				timestamp: "2024-10-24T23:03:50.941Z",
				properties: {
					$is_identified: true,
					$app_build: "1.0.0",
					$app_version: "2.0",
					$app_name: "PostHog",
					utm_campaign: "test1",
					utm_content: "test2",
					utm_medium: "test3",
					utm_source: "test4",
					utm_term: "test5",
					$device_id: "test6",
					$device_manufacturer: "test7",
					$device_model: "test8",
					$os_name: "test9",
					$os_version: "test10",
					$device_type: "test11",
					$ip: "test12",
					$browser_language: "test13",
					$os: "test14",
					$referrer: "test15",
					$screen_height: "test16",
					$screen_width: "test17",
					$geoip_time_zone: "test18",
					$raw_user_agent: "test19",
					$current_url: "https://hedgebox.net/faq?billing",
					$pathname: "/faq",
					title: "Hedgebox",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.june.so/sdk/page",
			{
				method: "POST",
				headers: {
					Authorization: "Basic abcdef123456",
					"Content-Type": "application/json",
				},
				body: {
					properties: {
						url: "https://hedgebox.net/faq?billing",
						path: "/faq",
						title: "Hedgebox",
						referrer: "test15",
						search: "?billing",
					},
					traits: { name: "Max AI", email: "max@posthog.com" },
					timestamp: "2024-10-24T23:03:50.941Z",
					context: {
						app: { build: "1.0.0", version: "2.0", name: "PostHog" },
						campaign: {
							name: "test1",
							content: "test2",
							medium: "test3",
							source: "test4",
							term: "test5",
						},
						device: {
							id: "test6",
							manufacturer: "test7",
							model: "test8",
							name: "test9",
							version: "test10",
							type: "test11",
						},
						os: { name: "test14", version: "test10" },
						referrer: { url: "test15" },
						screen: {
							height: "test16",
							width: "test17",
						},
						ip: "test12",
						locale: "test13",
						timezone: "test18",
						userAgent: "test19",
					},
					messageId: "151234234",
					userId: "abc123",
				},
			},
		]);
	});

	it("the body includes all properties if set", () => {
		harness.runFunction(createInputs({ include_all_properties: true }), {
			event: {
				event: "$pageview",
				uuid: "151234234",
				distinct_id: "abc123",
				timestamp: "2024-10-24T23:03:50.941Z",
				properties: {
					$is_identified: true,
					$current_url: "https://hedgebox.net/faq?billing",
					$pathname: "/faq",
					title: "Hedgebox",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.june.so/sdk/page",
			{
				method: "POST",
				headers: {
					Authorization: "Basic abcdef123456",
					"Content-Type": "application/json",
				},
				body: {
					properties: {
						url: "https://hedgebox.net/faq?billing",
						path: "/faq",
						title: "Hedgebox",
						search: "?billing",
					},
					traits: { name: "Max AI", email: "max@posthog.com", title: "Hedgebox" },
					timestamp: "2024-10-24T23:03:50.941Z",
					context: {
						app: {},
						campaign: {},
						device: {},
						os: {},
						referrer: {},
						screen: {},
					},
					messageId: "151234234",
					userId: "abc123",
				},
			},
		]);

		harness.runFunction(createInputs({ include_all_properties: false }), {
			event: {
				event: "$pageview",
				uuid: "151234234",
				distinct_id: "abc123",
				timestamp: "2024-10-24T23:03:50.941Z",
				properties: {
					$is_identified: true,
					$current_url: "https://hedgebox.net/faq?billing",
					$pathname: "/faq",
					title: "Hedgebox",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.june.so/sdk/page",
			{
				method: "POST",
				headers: {
					Authorization: "Basic abcdef123456",
					"Content-Type": "application/json",
				},
				body: {
					properties: {
						url: "https://hedgebox.net/faq?billing",
						path: "/faq",
						title: "Hedgebox",
						search: "?billing",
					},
					traits: {
						name: "Max AI",
						email: "max@posthog.com",
					},
					timestamp: "2024-10-24T23:03:50.941Z",
					context: {
						app: {},
						campaign: {},
						device: {},
						os: {},
						referrer: {},
						screen: {},
					},
					messageId: "151234234",
					userId: "abc123",
				},
			},
		]);
	});

	it("automatic type mapping", () => {
		const cases: [string, string][] = [
			["$identify", "identify"],
			["$set", "identify"],
			["$pageview", "page"],
			["$screen", "page"],
			["$autocapture", "track"],
			["custom", "track"],
		];
		for (const [eventName, expectedType] of cases) {
			harness.runFunction(createInputs(), {
				event: { event: eventName, properties: { $current_url: "https://example.com" } },
			});

			expect(harness.getMockFetchCalls()[0]?.[0]).toBe(`https://api.june.so/sdk/${expectedType}`);
		}
	});

	it("identified tracking", () => {
		harness.runFunction(createInputs(), {
			event: {
				event: "$pageview",
				uuid: "151234234",
				distinct_id: "abc123",
				timestamp: "2024-10-24T23:03:50.941Z",
				properties: {
					$is_identified: true,
					$current_url: "https://hedgebox.net/faq?billing",
					$pathname: "/faq",
					title: "Hedgebox",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.june.so/sdk/page",
			{
				method: "POST",
				headers: {
					Authorization: "Basic abcdef123456",
					"Content-Type": "application/json",
				},
				body: {
					properties: {
						url: "https://hedgebox.net/faq?billing",
						path: "/faq",
						title: "Hedgebox",
						search: "?billing",
					},
					traits: { name: "Max AI", email: "max@posthog.com" },
					timestamp: "2024-10-24T23:03:50.941Z",
					context: {
						app: {},
						campaign: {},
						device: {},
						os: {},
						referrer: {},
						screen: {},
					},
					messageId: "151234234",
					userId: "abc123",
				},
			},
		]);

		harness.runFunction(createInputs(), {
			event: {
				event: "$pageview",
				uuid: "151234234",
				distinct_id: "abc123",
				timestamp: "2024-10-24T23:03:50.941Z",
				properties: {
					$is_identified: false,
					$current_url: "https://hedgebox.net/faq?billing",
					$pathname: "/faq",
					title: "Hedgebox",
					$anon_distinct_id: "12345678abc",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.june.so/sdk/page",
			{
				method: "POST",
				headers: {
					Authorization: "Basic abcdef123456",
					"Content-Type": "application/json",
				},
				body: {
					properties: {
						url: "https://hedgebox.net/faq?billing",
						path: "/faq",
						title: "Hedgebox",
						search: "?billing",
					},
					traits: { name: "Max AI", email: "max@posthog.com" },
					timestamp: "2024-10-24T23:03:50.941Z",
					context: {
						app: {},
						campaign: {},
						device: {},
						os: {},
						referrer: {},
						screen: {},
					},
					messageId: "151234234",
					anonymousId: "abc123",
				},
			},
		]);
	});
});
