/**
 * A person's properties as flags see them (`mergePersonProperties`), and the
 * backfills PostHog's service makes (`get_person_properties`,
 * `flag_matching_utils.rs`).
 */

import { describe, expect, it } from "vitest";
import { mergePersonProperties } from "./person.ts";

describe("mergePersonProperties", () => {
	it("puts the request's properties over the stored ones, key by key", () => {
		expect(mergePersonProperties({ plan: "free", seats: 3 }, { plan: "pro" })).toMatchObject({
			plan: "pro",
			seats: 3,
		});
	});

	it("fills a missing $initial_ property from its current one, ad click ids included", () => {
		const merged = mergePersonProperties(null, {
			utm_source: "newsletter",
			gclid: "GOOGLE ADS ID",
			oppref: "OPENAI ADS ID",
		});
		expect(merged).toMatchObject({
			$initial_utm_source: "newsletter",
			$initial_gclid: "GOOGLE ADS ID",
			$initial_oppref: "OPENAI ADS ID",
		});
	});

	it("keeps an $initial_ property ingestion already wrote", () => {
		const merged = mergePersonProperties(
			{ $initial_oppref: "FIRST CLICK" },
			{ oppref: "LATEST CLICK" },
		);
		expect(merged.$initial_oppref).toBe("FIRST CLICK");
		expect(merged.oppref).toBe("LATEST CLICK");
	});

	it("fills $os and $os_name from each other", () => {
		expect(mergePersonProperties(null, { $os: "iOS" })).toMatchObject({ $os_name: "iOS" });
		expect(mergePersonProperties(null, { $os_name: "Android" })).toMatchObject({ $os: "Android" });
	});
});
