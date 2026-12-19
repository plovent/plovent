/**
 * The comparisons a trigger group's property conditions are matched with,
 * and the conditions themselves: every one must hold, a missing property
 * satisfies only a negative operator.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/utils/property-utils.spec.ts.
 *
 * Changed for Plovent: `matchPropertyFilters`, the surveys' map-level matcher
 * the original compares against, is not part of the replay, so those
 * comparisons are left out.
 */

import { propertyComparisons } from "../../src/errors/property-matching.ts";
import {
	matchTriggerPropertyFilters as matchWithOwnProperties,
	pageProperties,
} from "../../src/replay/trigger-groups.ts";
import { globals } from "../../src/web/globals.ts";

/** As the page's recorder matches: what an event lacks of the browser, the page's. */
const matchTriggerPropertyFilters = (
	...[filters, eventProperties, personProperties]: Parameters<typeof matchWithOwnProperties>
) => matchWithOwnProperties(filters, eventProperties, personProperties, pageProperties);

const CHROME_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

describe("property utils", () => {
	describe("propertyComparisons", () => {
		it("matches exact and negative exact comparisons", () => {
			expect(propertyComparisons.exact(["EU"], ["US", "EU"])).toBe(true);
			expect(propertyComparisons.exact(["EU"], ["US"])).toBe(false);
			expect(propertyComparisons.is_not(["EU"], ["US"])).toBe(true);
			expect(propertyComparisons.is_not(["EU"], ["EU"])).toBe(false);
		});

		it("matches regex and case-insensitive contains comparisons", () => {
			expect(propertyComparisons.regex(["^/docs/"], ["/docs/getting-started"])).toBe(true);
			expect(propertyComparisons.not_regex(["^/docs/"], ["/pricing"])).toBe(true);
			expect(propertyComparisons.icontains(["checkout"], ["Start Checkout"])).toBe(true);
			expect(propertyComparisons.not_icontains(["checkout"], ["pricing"])).toBe(true);
		});

		it("matches numeric comparisons", () => {
			expect(propertyComparisons.gt(["10"], ["11"])).toBe(true);
			expect(propertyComparisons.gt(["10"], ["9"])).toBe(false);
			expect(propertyComparisons.lt(["10"], ["9"])).toBe(true);
			expect(propertyComparisons.lt(["10"], ["11"])).toBe(false);
		});
	});

	describe("matchTriggerPropertyFilters", () => {
		it("requires all filters to match", () => {
			expect(
				matchTriggerPropertyFilters(
					[
						{ key: "$browser", value: "Chrome", operator: "exact" },
						{ key: "$current_url", value: "/checkout", operator: "icontains" },
					],
					{ $browser: "Chrome", $current_url: "https://example.com/checkout" },
					undefined,
				),
			).toBe(true);
		});

		it.each(["is_not", "not_icontains", "not_regex"] as const)(
			"treats missing and null properties as matching %s",
			(operator) => {
				const triggerFilter = [{ key: "$geoip_country_code", value: "US", operator }];

				expect(matchTriggerPropertyFilters(triggerFilter, {}, undefined)).toBe(true);
				expect(
					matchTriggerPropertyFilters(triggerFilter, { $geoip_country_code: null }, undefined),
				).toBe(true);
			},
		);

		it("treats missing properties as non-matches for positive operators", () => {
			expect(
				matchTriggerPropertyFilters(
					[{ key: "$geoip_country_code", value: "US", operator: "exact" }],
					{},
					undefined,
				),
			).toBe(false);
		});

		it("matches the browser, system and device against this page's, which its events leave to the deployment", () => {
			vi.spyOn(globals, "userAgent", "get").mockReturnValue(CHROME_MAC);
			try {
				expect(
					matchTriggerPropertyFilters(
						[
							{ key: "$browser", value: "Chrome", operator: "exact" },
							{ key: "$os", value: "Mac OS X", operator: "exact" },
							{ key: "$device_type", value: "Desktop", operator: "exact" },
						],
						{ $current_url: "https://example.com/" },
						undefined,
					),
				).toBe(true);
				expect(
					matchTriggerPropertyFilters(
						[{ key: "$browser", value: "Safari", operator: "exact" }],
						{},
						undefined,
					),
				).toBe(false);
				// What an event names of itself still wins.
				expect(
					matchTriggerPropertyFilters(
						[{ key: "$browser", value: "Safari", operator: "exact" }],
						{ $browser: "Safari" },
						undefined,
					),
				).toBe(true);
			} finally {
				vi.restoreAllMocks();
			}
		});

		it("can match person properties", () => {
			expect(
				matchTriggerPropertyFilters(
					[{ key: "plan", value: "enterprise", operator: "exact", type: "person" }],
					{},
					{ plan: "enterprise" },
				),
			).toBe(true);
		});
	});
});
