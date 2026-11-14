import { describe, expect, it } from "vitest";
import { EXPOSURES_MAX_BYTES, exposuresOf } from "./exposures.ts";

const SPEC = "3f2a9c1e5b7d0a11".padEnd(64, "0");

describe("exposuresOf", () => {
	it("reads posthog-js's flags, by their text values, and no boolean flag", () => {
		expect(
			exposuresOf({
				"$feature/hero": "test",
				"$feature/pricing": "control",
				"$feature/beta": true,
				"$feature/on": false,
				$active_feature_flags: ["hero", "pricing", "beta"],
			}),
		).toBe('{"hero":"test","pricing":"control"}');
	});

	it("reads @plovent/browser's arms alone, an object value named by its key", () => {
		expect(
			exposuresOf({
				"$feature/hero": { slot: "hero", props: { headline: "Ship" } },
				// A plain flag's text, in no experiment: not an arm where the client names its arms.
				"$feature/theme": "dark",
				$feature_variants: { hero: "b" },
			}),
		).toBe('{"hero":"b"}');
		// A client that names no arm: none, whatever its values say.
		expect(exposuresOf({ "$feature/theme": "dark", $feature_variants: {} })).toBeNull();
	});

	it("reads an exposure's flag at its variant's key, and a slot's spec hash", () => {
		expect(
			exposuresOf({
				$feature_flag: "hero",
				$feature_flag_response: { slot: "hero" },
				$feature_flag_variant: "b",
				$slot: "hero",
				$slot_spec_hash: SPEC,
			}),
		).toBe('{"$spec":{"hero":"3f2a9c1e5b7d0a11"},"hero":"b"}');
		expect(exposuresOf({ $feature_flag: "hero", $feature_flag_response: "test" })).toBe(
			'{"hero":"test"}',
		);
		// A hash that is none is not kept.
		expect(
			exposuresOf({ $feature_flag: "hero", $feature_flag_variant: "b", $slot_spec_hash: "x" }),
		).toBe('{"hero":"b"}');
	});

	it("names none for a bot, marks a cookieless visitor, and takes no key the API would not", () => {
		expect(exposuresOf({ "$feature/hero": "test", $browser_type: "bot" })).toBeNull();
		expect(exposuresOf({ "$feature/hero": "test", $cookieless_mode: true })).toBe(
			'{"$cookieless":true,"hero":"test"}',
		);
		expect(
			exposuresOf({ "$feature/a b": "test", '$feature/x"y': "z", "$feature/ok": "a b" }),
		).toBeNull();
		expect(exposuresOf({})).toBeNull();
	});

	it("keeps within its size, saying flags were left out, so a JSON function reads it", () => {
		const properties: Record<string, unknown> = {};
		for (let i = 0; i < 200; i++)
			properties[`$feature/flag-${String(i).padStart(3, "0")}`] = "variant";
		const text = exposuresOf(properties) as string;
		expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(EXPOSURES_MAX_BYTES);
		const parsed = JSON.parse(text) as Record<string, unknown>;
		expect(parsed.$more).toBe(true);
		expect(parsed["flag-000"]).toBe("variant");
		expect(Object.keys(parsed).length).toBeGreaterThan(30);
		// A flag that would not fit is left out whole, never cut.
		const long = exposuresOf({
			[`$feature/${"a".repeat(400)}`]: "b".repeat(200),
			[`$feature/${"c".repeat(400)}`]: "d".repeat(200),
		}) as string;
		expect(JSON.parse(long)).toEqual({ $more: true, ["a".repeat(400)]: "b".repeat(200) });
	});
});
