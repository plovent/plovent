/**
 * A live alert's `live` block as the API reads it (API.md §5.29, "Live
 * alerts"): each condition's fields and defaults, the refusals and the field
 * each names, and the filters it compiles as a destination's. Plovent's own.
 */

import { describe, expect, it } from "vitest";
import { isPersonalProperty, liveDestinationFilters, LiveSpecError, readLiveSpec } from "./live.ts";

const refusal = (raw: unknown): { message: string; attr: string } => {
	try {
		readLiveSpec(raw);
	} catch (error) {
		if (error instanceof LiveSpecError) return { message: error.message, attr: error.attr };
		throw error;
	}
	throw new Error("read without a refusal");
};

describe("readLiveSpec", () => {
	it("reads a count of events, its filters as sent", () => {
		expect(
			readLiveSpec({
				event: " purchase ",
				filters: {
					properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }],
					filter_test_accounts: true,
				},
				condition: { kind: "count", window_minutes: 5, above: 10 },
			}),
		).toEqual({
			event: "purchase",
			filters: {
				properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }],
				filter_test_accounts: true,
			},
			condition: { kind: "count", window_minutes: 5, above: 10, of: "events" },
		});
	});

	it("fills a spike's defaults and a first-seen property's type", () => {
		expect(readLiveSpec({ event: "signup", condition: { kind: "spike" } }).condition).toEqual({
			kind: "spike",
			min_count: 50,
			multiplier: 5,
		});
		expect(
			readLiveSpec({
				event: "$pageview",
				condition: { kind: "first_seen", property: "$geoip_country_code" },
			}),
		).toEqual({
			event: "$pageview",
			filters: { properties: [] },
			condition: {
				kind: "first_seen",
				property: "$geoip_country_code",
				property_type: "event",
			},
		});
	});

	it("bounds each window: a count's 1 to 60 minutes, a stop's 5 to 60", () => {
		expect(
			refusal({ event: "a", condition: { kind: "count", window_minutes: 0, above: 1 } }),
		).toEqual({
			message: "Ensure this value is greater than or equal to 1.",
			attr: "live.condition.window_minutes",
		});
		expect(refusal({ event: "a", condition: { kind: "stopped", window_minutes: 4 } }).attr).toBe(
			"live.condition.window_minutes",
		);
		expect(
			refusal({ event: "a", condition: { kind: "count", window_minutes: 61, above: 1 } }).message,
		).toBe("Ensure this value is less than or equal to 60.");
		expect(
			readLiveSpec({ event: "a", condition: { kind: "stopped", window_minutes: 60 } }),
		).toBeTruthy();
	});

	it("asks no more visitors than a minute keeps", () => {
		expect(
			refusal({
				event: "a",
				condition: { kind: "count", window_minutes: 5, above: 1001, of: "visitors" },
			}),
		).toEqual({
			message: "Ensure this value is less than or equal to 1000.",
			attr: "live.condition.above",
		});
	});

	it("refuses `$exception`, which alerts through issues", () => {
		expect(refusal({ event: "$exception", condition: { kind: "spike" } }).attr).toBe("live.event");
	});

	it("refuses a first-seen alert on a property that names a person", () => {
		for (const property of ["email", "$email", "user_email", "Phone", "$ip", "distinct_id"]) {
			const refused = refusal({ event: "a", condition: { kind: "first_seen", property } });
			expect(refused.attr).toBe("live.condition.property");
			expect(refused.message).toContain("names a person");
		}
	});

	it("refuses unknown keys, kinds and a multiplier of 1", () => {
		expect(refusal({ event: "a", condition: { kind: "spike" }, threshold: 3 }).attr).toBe(
			"live.threshold",
		);
		expect(refusal({ event: "a", condition: { kind: "ratio" } })).toEqual({
			message: '"ratio" is not a valid choice: `count`, `stopped`, `spike` or `first_seen`.',
			attr: "live.condition.kind",
		});
		expect(refusal({ event: "a", condition: { kind: "spike", multiplier: 1 } }).attr).toBe(
			"live.condition.multiplier",
		);
		expect(refusal({ event: "", condition: { kind: "spike" } }).attr).toBe("live.event");
		expect(refusal(null).attr).toBe("live");
	});
});

describe("isPersonalProperty", () => {
	it("knows the obvious names and leaves others", () => {
		expect(isPersonalProperty("$email")).toBe(true);
		expect(isPersonalProperty("billing_e-mail")).toBe(true);
		expect(isPersonalProperty("$geoip_country_code")).toBe(false);
		expect(isPersonalProperty("utm_source")).toBe(false);
	});
});

describe("liveDestinationFilters", () => {
	it("names the event first, as a destination's filters do", () => {
		expect(
			liveDestinationFilters({
				event: "purchase",
				filters: { properties: [{ key: "plan", value: "pro" }], filter_test_accounts: true },
			}),
		).toEqual({
			events: [{ id: "purchase", type: "events", name: "purchase" }],
			properties: [{ key: "plan", value: "pro" }],
			filter_test_accounts: true,
		});
	});
});
