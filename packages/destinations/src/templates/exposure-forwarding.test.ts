/**
 * Plovent's exposure-forwarding templates: each experiment exposure to
 * Segment as `Experiment Viewed`, to Amplitude as `$exposure` and to
 * Mixpanel as `$experiment_started`, in the shape each tool's experiment
 * analysis reads; nothing for an event that is no exposure Plovent counts,
 * nor for one counted cookieless unless the destination says so.
 */

import { describe, expect, it } from "vitest";
import { filterFunction } from "../filtering.ts";
import { compileFilters } from "../filters.ts";
import type { FilterGlobals } from "../globals.ts";
import { template as amplitude } from "./amplitude-exposure.ts";
import { EXPOSURE_FILTERS } from "./exposure-forwarding.ts";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template as mixpanel } from "./mixpanel-exposure.ts";
import { template as segment } from "./segment-exposure.ts";

/** An exposure as Plovent's browser reports it, an anonymous visitor's. */
const exposure = (properties: Record<string, unknown> = {}, distinctId = "0193-anon") => ({
	event: {
		event: "$feature_flag_called",
		uuid: "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
		distinct_id: distinctId,
		timestamp: "2026-11-18T10:00:00.000Z",
		properties: {
			$feature_flag: "checkout",
			$feature_flag_variant: "test",
			$feature_flag_response: "compact",
			$feature_flag_reason_code: "experiment_split",
			$feature_flag_experiment_id: 41,
			$device_id: "0193-anon",
			...properties,
		},
	},
});

/** An identified person's exposure. */
const identified = () =>
	exposure({ $anon_distinct_id: "0193-anon", $device_id: "0193-anon" }, "person-1");

describe("Segment's exposure template", () => {
	const harness = new HogTemplateTest(segment);
	const inputs = { write_key: "wk_123", region: "api.segment.io", include_cookieless: false };

	it("tracks Experiment Viewed for an anonymous visitor", () => {
		harness.runFunction(inputs, exposure());
		expect(harness.getMockFetchCalls()).toEqual([
			[
				"https://api.segment.io/v1/track",
				{
					method: "POST",
					headers: {
						Authorization: `Basic ${btoa("wk_123:")}`,
						"Content-Type": "application/json",
					},
					body: {
						event: "Experiment Viewed",
						properties: {
							experiment_id: "41",
							experiment_name: "checkout",
							variation_id: "test",
							variation_name: "test",
						},
						timestamp: "2026-11-18T10:00:00.000Z",
						messageId: "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
						anonymousId: "0193-anon",
					},
				},
			],
		]);
	});

	it("names an identified person by their id, their anonymous one beside it, in the EU too", () => {
		harness.runFunction({ ...inputs, region: "events.eu1.segmentapis.com" }, identified());
		const [url, options] = harness.getMockFetchCalls()[0] as [string, { body: object }];
		expect(url).toBe("https://events.eu1.segmentapis.com/v1/track");
		expect(options.body).toMatchObject({ userId: "person-1", anonymousId: "0193-anon" });
	});

	it("names the experiment by its flag where the exposure carries no id", () => {
		harness.runFunction(inputs, exposure({ $feature_flag_experiment_id: null }));
		const [, options] = harness.getMockFetchCalls()[0] as [
			string,
			{ body: { properties: object } },
		];
		expect(options.body.properties).toMatchObject({ experiment_id: "checkout" });
	});
});

describe("Amplitude's exposure template", () => {
	const harness = new HogTemplateTest(amplitude);
	const inputs = { api_key: "amp_key", region: "api2.amplitude.com", include_cookieless: false };

	it("sends $exposure with flag_key, variant and experiment_key, deduped by the event's uuid", () => {
		harness.runFunction(inputs, exposure());
		expect(harness.getMockFetchCalls()).toEqual([
			[
				"https://api2.amplitude.com/2/httpapi",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: {
						api_key: "amp_key",
						events: [
							{
								event_type: "$exposure",
								event_properties: { flag_key: "checkout", variant: "test", experiment_key: "41" },
								time: Date.parse("2026-11-18T10:00:00.000Z"),
								insert_id: "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
								device_id: "0193-anon",
							},
						],
					},
				},
			],
		]);
	});

	it("names an identified person as user_id, their device beside it, in the EU too", () => {
		harness.runFunction({ ...inputs, region: "api.eu.amplitude.com" }, identified());
		const [url, options] = harness.getMockFetchCalls()[0] as [
			string,
			{ body: { events: object[] } },
		];
		expect(url).toBe("https://api.eu.amplitude.com/2/httpapi");
		expect(options.body.events[0]).toMatchObject({ user_id: "person-1", device_id: "0193-anon" });
	});
});

describe("Mixpanel's exposure template", () => {
	const harness = new HogTemplateTest(mixpanel);
	const inputs = { token: "mp_token", region: "api-eu.mixpanel.com", include_cookieless: false };

	it("tracks $experiment_started with Experiment name and Variant name", () => {
		harness.runFunction(inputs, exposure());
		expect(harness.getMockFetchCalls()).toEqual([
			[
				"https://api-eu.mixpanel.com/track",
				{
					method: "POST",
					headers: { "Content-Type": "application/json", Accept: "text/plain" },
					body: [
						{
							event: "$experiment_started",
							properties: {
								token: "mp_token",
								distinct_id: "0193-anon",
								time: Date.parse("2026-11-18T10:00:00.000Z"),
								$insert_id: "0193a6f2-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
								"Experiment name": "checkout",
								"Variant name": "test",
							},
						},
					],
				},
			],
		]);
	});
});

describe("every exposure template", () => {
	const all = [
		[segment, { write_key: "wk", region: "api.segment.io" }],
		[amplitude, { api_key: "k", region: "api2.amplitude.com" }],
		[mixpanel, { token: "t", region: "api.mixpanel.com" }],
	] as const;

	it("sends nothing for what is no exposure Plovent counts", () => {
		const none: Array<[string, ReturnType<typeof exposure>]> = [
			["another event", { event: { ...exposure().event, event: "$pageview" } }],
			["no variant", exposure({ $feature_flag_variant: null })],
			["a bot shown the control", exposure({ $feature_flag_reason_code: "bot_control" })],
			["the global holdout", exposure({ $feature_flag_reason_code: "global_holdout" })],
			["a cookieless visitor held", exposure({ $feature_flag_reason_code: "cookieless_control" })],
		];
		for (const [template, inputs] of all) {
			const harness = new HogTemplateTest(template);
			for (const [what, globals] of none) {
				harness.runFunction({ ...inputs, include_cookieless: false }, globals);
				expect(harness.getMockFetchCalls(), `${template.id}: ${what}`).toEqual([]);
			}
		}
	});

	it("reads the variant as posthog-node's Rules v2 flag call names it too", () => {
		for (const [template, inputs] of all) {
			const harness = new HogTemplateTest(template);
			harness.runFunction(
				{ ...inputs, include_cookieless: false },
				exposure({ $feature_flag_variant: null, $feature_flag_variant_key: "test" }),
			);
			expect(JSON.stringify(harness.getMockFetchCalls()), template.id).toContain('"test"');
			expect(harness.getMockFetchCalls(), template.id).toHaveLength(1);
		}
	});

	it("forwards one counted cookieless, before consent, only where the destination says so", () => {
		for (const [template, inputs] of all) {
			const harness = new HogTemplateTest(template);
			harness.runFunction(
				{ ...inputs, include_cookieless: false },
				exposure({ $cookieless_mode: true }),
			);
			expect(harness.getMockFetchCalls(), template.id).toEqual([]);
			harness.runFunction(
				{ ...inputs, include_cookieless: true },
				exposure({ $cookieless_mode: true }),
			);
			expect(harness.getMockFetchCalls(), template.id).toHaveLength(1);
		}
	});

	it("forwards an exposure that names no reason code, as an SDK without the contract's code sends it", () => {
		for (const [template, inputs] of all) {
			const harness = new HogTemplateTest(template);
			harness.runFunction(
				{ ...inputs, include_cookieless: false },
				exposure({ $feature_flag_reason_code: null }),
			);
			expect(harness.getMockFetchCalls(), template.id).toHaveLength(1);
		}
	});

	it("throws where the tool refuses it, so the delivery is retried and logged", () => {
		for (const [template, inputs] of all) {
			const harness = new HogTemplateTest(template);
			harness.mockFetch.mockReturnValueOnce({ status: 400, body: { error: "bad" } });
			expect(() =>
				harness.runFunction({ ...inputs, include_cookieless: false }, exposure()),
			).toThrow(/status 400/);
		}
	});

	it("are made with filters that hear only $feature_flag_called", () => {
		const filters = compileFilters(EXPOSURE_FILTERS, {
			actions: new Map(),
			testAccountFilters: [],
		});
		expect(filters.bytecode_error).toBeUndefined();
		const matches = (event: string, properties: Record<string, unknown>) =>
			filterFunction(filters, {
				event,
				uuid: "u",
				distinct_id: "d",
				timestamp: "2026-11-18T10:00:00Z",
				elements_chain: "",
				properties,
				person: { id: "p", properties: {} },
			} as unknown as FilterGlobals).match;
		expect(matches("$feature_flag_called", { $feature_flag_variant: "test" })).toBe(true);
		// posthog-node's Rules v2 flag call, which the prelude reads too, is heard.
		expect(matches("$feature_flag_called", { $feature_flag_variant_key: "test" })).toBe(true);
		expect(matches("$feature_flag_called", { $feature_flag: "plain" })).toBe(false);
		expect(matches("$pageview", { $feature_flag_variant: "test" })).toBe(false);
		// posthog-node's own exposure event, sent beside the same read's flag call: never twice.
		expect(matches("$experiment_exposure", { $feature_flag_variant_key: "test" })).toBe(false);
		for (const [template] of all) {
			expect(template.filters).toBe(EXPOSURE_FILTERS);
			expect(template.defaults_on_create).toBe(true);
		}
	});
});
