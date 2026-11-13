import { EVENTS_VIEW, HELD_PROPERTIES } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { normalize, withNameAskable } from "./normalize.ts";

const CTX = {
	project_id: "p",
	sent_at: null,
	now: Date.parse("2026-09-27T00:00:00Z"),
	geo: { country: null, region: null, city: null },
	generateId: () => "generated",
};

/**
 * A value of each property the events model says a column holds, and what
 * the column keeps of it. A property the model gains fails the test below
 * until it has one here: every one is checked, none by chance.
 */
const SENT: Readonly<Record<string, { value: unknown; kept: unknown }>> = {
	$session_id: { value: "s-1", kept: "s-1" },
	$window_id: { value: "w-1", kept: "w-1" },
	$elements_chain: { value: 'a:href="/x"nth-child="1"', kept: 'a:href="/x"nth-child="1"' },
	$elements: {
		value: [{ tag_name: "a", attr__href: "/x", nth_child: 1, nth_of_type: 1 }],
		kept: 'a:attr__href="/x"href="/x"nth-child="1"nth-of-type="1"',
	},
	$current_url: { value: "https://ex.com/a", kept: "https://ex.com/a" },
	$host: { value: "ex.com", kept: "ex.com" },
	$pathname: { value: "/a", kept: "/a" },
	$referrer: { value: "https://ref.com/", kept: "https://ref.com/" },
	$lib: { value: "web", kept: "web" },
	$lib_version: { value: "1.2.3", kept: "1.2.3" },
	$browser: { value: "Chrome", kept: "Chrome" },
	$os: { value: "Mac OS X", kept: "Mac OS X" },
	$device_type: { value: "Desktop", kept: "Desktop" },
	$referring_domain: { value: "news.ycombinator.com", kept: "news.ycombinator.com" },
	utm_source: { value: "hn", kept: "hn" },
	utm_medium: { value: "social", kept: "social" },
	utm_campaign: { value: "launch", kept: "launch" },
	utm_term: { value: "analytics", kept: "analytics" },
	utm_content: { value: "", kept: "" },
	$groups: { value: { company: "acme" }, kept: '{"company":"acme"}' },
	$plovent_decision_id: { value: "dec-1", kept: "dec-1" },
	// Where Cloudflare placed the request wins, as PostHog's GeoIP
	// transformation's lookup does: none here, in CTX. (Below, the event's own.)
	$geoip_country_code: { value: "FR", kept: null },
	$geoip_subdivision_1_name: { value: "Île-de-France", kept: null },
	$geoip_city_name: { value: "Paris", kept: null },
};

describe("what ingest moves out of properties", () => {
	it("is each property the events model says a column holds, into that column", () => {
		expect(Object.keys(SENT).sort()).toEqual([...HELD_PROPERTIES].sort());
		for (const column of EVENTS_VIEW) {
			for (const property of column.holds ?? []) {
				const sample = SENT[property] as { value: unknown; kept: unknown };
				const event = normalize(
					{ event: "e", distinct_id: "d", properties: { [property]: sample.value, kept: 1 } },
					CTX,
					false,
				);
				expect(event[column.stored], property).toEqual(sample.kept);
				const left = JSON.parse(event.properties) as Record<string, unknown>;
				expect(Object.hasOwn(left, property), `${property} left in properties`).toBe(false);
				expect(left.kept, property).toBe(1);
			}
		}
	});

	it("places an event where Cloudflare placed its request, as PostHog's GeoIP names it", () => {
		const placed = { country: "CA", region: "Ontario", city: "Toronto" };
		const event = (properties: Record<string, unknown>) =>
			normalize({ event: "e", distinct_id: "d", properties }, { ...CTX, geo: placed }, false);
		expect(event({})).toMatchObject(placed);
		// An event that asks to be left alone keeps what it says of itself, as a server SDK's does.
		expect(
			event({
				$geoip_disable: true,
				$geoip_country_code: "FR",
				$geoip_subdivision_1_name: "Île-de-France",
				$geoip_city_name: "Paris",
			}),
		).toMatchObject({ country: "FR", region: "Île-de-France", city: "Paris" });
		expect(event({ $geoip_disable: true })).toMatchObject({
			country: null,
			region: null,
			city: null,
		});
		// One sent cookieless is placed in its country alone, never its region or city.
		expect(event({ $cookieless_mode: true })).toMatchObject({
			country: "CA",
			region: null,
			city: null,
		});
		expect(
			normalize(
				{ event: "e", distinct_id: "d", properties: { $cookieless_mode: true } },
				CTX,
				false,
			),
		).toMatchObject({ country: null, region: null, city: null });
	});

	it("and nothing else: an ordinary property stays in the JSON", () => {
		const event = normalize(
			{ event: "e", distinct_id: "d", properties: { $browser_version: 153, plan: "pro" } },
			CTX,
			false,
		);
		expect(JSON.parse(event.properties)).toMatchObject({ $browser_version: 153, plan: "pro" });
	});

	it("stores the members with flat values first, so a query reads them past Basin SQL's cap on JSON", () => {
		const event = normalize(
			{
				event: "$exception",
				distinct_id: "d",
				properties: {
					$exception_list: [{ type: "Error", stacktrace: { frames: [{ line: 1 }] } }],
					$exception_types: ["Error"],
					$set: { email: "a@b.c" },
					$exception_fingerprint: "fp",
				},
			},
			CTX,
			false,
		);
		expect(Object.keys(JSON.parse(event.properties) as Record<string, unknown>)).toEqual([
			"$exception_types",
			"$exception_fingerprint",
			"$exception_list",
			"$set",
		]);
	});
});

describe("an event's name, as it can be asked for", () => {
	it("has every NUL replaced with U+FFFD, and nothing else of the event changed", () => {
		const wire = { event: "sign\0up\0", distinct_id: "d", properties: { plan: "p\0ro" } };
		const askable = withNameAskable(wire);
		expect(askable).toEqual({ ...wire, event: "sign\uFFFDup\uFFFD" });
		expect(askable.properties).toBe(wire.properties);
		// Stored under it, as any name is.
		expect(normalize(askable, CTX, false).event).toBe("sign\uFFFDup\uFFFD");
		// Again, it is as it was: once is enough, and twice is the same.
		expect(withNameAskable(askable)).toBe(askable);
	});

	it("is the event itself where its name holds none, or is no text", () => {
		const named = { event: "$pageview", distinct_id: "d" };
		expect(withNameAskable(named)).toBe(named);
		const unnamed = { event: 7 as unknown as string, distinct_id: "d" };
		expect(withNameAskable(unnamed)).toBe(unnamed);
		expect(normalize(unnamed, CTX, false).event).toBe("$unknown");
	});
});
