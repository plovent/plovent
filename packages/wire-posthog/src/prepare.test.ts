/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/tests/utils/db/utils.test.ts      personInitialAndUTMProperties()
 *   nodejs/src/common/utils/event.test.ts    normalizeEvent()
 */

import { describe, expect, it } from "vitest";
import { personInitialAndUTMProperties, prepareProperties } from "./prepare.ts";

describe("personInitialAndUTMProperties()", () => {
	it("adds initial and utm properties", () => {
		const properties = {
			distinct_id: 2,
			$browser: "Chrome",
			$current_url: "https://test.com",
			$os: "Mac OS X",
			$os_version: "10.15.7",
			$browser_version: "95",
			$referring_domain: "https://google.com",
			$referrer: "https://google.com/?q=posthog",
			utm_medium: "twitter",
			gclid: "GOOGLE ADS ID",
			msclkid: "BING ADS ID",
			$app_build: 2,
			$app_name: "my app",
			$app_namespace: "com.posthog.myapp",
			$app_version: "1.2.3",
			$set: { $browser_version: "manually $set value wins" },
			$set_once: { $initial_os_version: "manually $set_once value wins" },
		};
		const result = personInitialAndUTMProperties(properties);
		expect(result.$set).toEqual({
			$app_build: 2,
			$app_name: "my app",
			$app_namespace: "com.posthog.myapp",
			$app_version: "1.2.3",
			$browser: "Chrome",
			$browser_version: "manually $set value wins",
			$current_url: "https://test.com",
			$os: "Mac OS X",
			$os_version: "10.15.7",
			$referrer: "https://google.com/?q=posthog",
			$referring_domain: "https://google.com",
			gclid: "GOOGLE ADS ID",
			msclkid: "BING ADS ID",
			utm_medium: "twitter",
		});
		expect(result.$set_once).toEqual({
			$initial_app_build: 2,
			$initial_app_name: "my app",
			$initial_app_namespace: "com.posthog.myapp",
			$initial_app_version: "1.2.3",
			$initial_browser: "Chrome",
			$initial_browser_version: "95",
			$initial_current_url: "https://test.com",
			$initial_gclid: "GOOGLE ADS ID",
			$initial_msclkid: "BING ADS ID",
			$initial_os: "Mac OS X",
			$initial_os_version: "manually $set_once value wins",
			$initial_referrer: "https://google.com/?q=posthog",
			$initial_referring_domain: "https://google.com",
			$initial_utm_medium: "twitter",
		});
	});

	it("lifts the OpenAI Ads click id like every other ad click id (PostHog#103854)", () => {
		expect(personInitialAndUTMProperties({ oppref: "OPENAI ADS ID" })).toEqual({
			oppref: "OPENAI ADS ID",
			$set: { oppref: "OPENAI ADS ID" },
			$set_once: { $initial_oppref: "OPENAI ADS ID" },
		});
	});

	it("initial current domain regression test", () => {
		expect(personInitialAndUTMProperties({ $current_url: "https://test.com" })).toEqual({
			$current_url: "https://test.com",
			$set_once: { $initial_current_url: "https://test.com" },
			$set: { $current_url: "https://test.com" },
		});
	});

	it("keeps $os over $os_name and drops the alias from person properties", () => {
		expect(personInitialAndUTMProperties({ $os: "Windows", $os_name: "Android" })).toEqual({
			$os: "Windows",
			$os_name: "Android",
			$set_once: { $initial_os: "Windows" },
			$set: { $os: "Windows" },
		});
	});

	it("falls back to $os_name for $initial_os when the event carries a null $os", () => {
		expect(personInitialAndUTMProperties({ $os: null, $os_name: "Android" })).toEqual({
			$os: null,
			$os_name: "Android",
			$set_once: { $initial_os: "Android" },
			$set: { $os: null },
		});
	});

	it("does not lift device context from an $is_server event, but keeps campaign params", () => {
		expect(
			personInitialAndUTMProperties({
				$is_server: true,
				$os: "Linux",
				$os_version: "5.15.0",
				utm_source: "newsletter",
			}),
		).toEqual({
			$is_server: true,
			$os: "Linux",
			$os_version: "5.15.0",
			utm_source: "newsletter",
			$set: { utm_source: "newsletter" },
			$set_once: { $initial_utm_source: "newsletter" },
		});
	});

	it("does not let a server $os_name alias into $initial_os", () => {
		const result = personInitialAndUTMProperties({ $is_server: true, $os_name: "Linux" });
		expect((result.$set_once as Record<string, unknown>).$initial_os).toBeUndefined();
	});

	it.each([
		[
			"null campaign params stay in $set but never claim $set_once",
			{ utm_source: "google", gclid: null },
			{ utm_source: "google", gclid: null },
			{ $initial_utm_source: "google" },
		],
		[
			"all-null campaign params leave $set_once empty",
			{ gclid: null, msclkid: null },
			{ gclid: null, msclkid: null },
			{},
		],
		[
			"a null $os_name does not claim $initial_os",
			{ $os: null, $os_name: null },
			{ $os: null },
			{},
		],
	])("never writes null first-touch values: %s", (_desc, input, expectedSet, expectedSetOnce) => {
		const result = personInitialAndUTMProperties({ ...input });
		expect(result.$set).toEqual(expectedSet);
		expect(result.$set_once).toEqual(expectedSetOnce);
	});

	it.each([
		["client event maps $os", { $lib: "web", $os: "Linux" }, "Linux"],
		["no $is_server is treated as client", { $os: "Linux" }, "Linux"],
		["$is_server false is treated as client", { $os: "Linux", $is_server: false }, "Linux"],
		["$is_server true skips $os", { $os: "Linux", $is_server: true }, undefined],
		[
			"$is_server true skips regardless of lib",
			{ $lib: "web", $os: "Linux", $is_server: true },
			undefined,
		],
	])("maps $os to $initial_os unless $is_server is true: %s", (_desc, properties, expected) => {
		const result = personInitialAndUTMProperties({ ...properties });
		const setOnce = result.$set_once as Record<string, unknown> | undefined;
		const set = result.$set as Record<string, unknown> | undefined;
		expect(setOnce?.$initial_os).toBe(expected);
		if (expected === undefined) expect(set?.$os).toBeUndefined();
	});

	// Not in PostHog's suite: PostHog mutates the event's own $set in place.
	// Here the objects the caller passed in are left alone.
	it("does not mutate the $set objects it was given", () => {
		const set = { plan: "pro" };
		personInitialAndUTMProperties({ $browser: "Chrome", $set: set });
		expect(set).toEqual({ plan: "pro" });
	});
});

describe("normalizeEvent()", () => {
	describe("$session_id normalization", () => {
		it.each([
			[
				"lowercases uppercase UUID session_id",
				"A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
				"a1b2c3d4-e5f6-7890-abcd-ef1234567890",
			],
			[
				"lowercases mixed-case UUID session_id",
				"a1B2c3D4-e5F6-7890-AbCd-Ef1234567890",
				"a1b2c3d4-e5f6-7890-abcd-ef1234567890",
			],
			[
				"leaves already-lowercase UUID unchanged",
				"a1b2c3d4-e5f6-7890-abcd-ef1234567890",
				"a1b2c3d4-e5f6-7890-abcd-ef1234567890",
			],
			["leaves non-UUID session_id unchanged", "NOT-A-UUID", "NOT-A-UUID"],
			["leaves numeric session_id unchanged", 12345, 12345],
		])("%s", (_name, sessionId, expected) => {
			expect(prepareProperties("e", { $session_id: sessionId }, {}).$session_id).toBe(expected);
		});
	});

	describe("$os_name alias", () => {
		it.each([
			["fills a missing $os", "some_event", { $os_name: "Windows" }, "Windows"],
			[
				"leaves an existing $os alone",
				"some_event",
				{ $os: "Mac OS X", $os_name: "Windows" },
				"Mac OS X",
			],
			["carries a null $os_name through to $os", "some_event", { $os_name: null }, null],
			[
				"skips a $snapshot event, which skips person property lifting too",
				"$snapshot",
				{ $os_name: "Windows" },
				undefined,
			],
			[
				"skips a $performance_event, which skips person property lifting too",
				"$performance_event",
				{ $os_name: "Windows" },
				undefined,
			],
		])("%s", (_name, event, properties, expected) => {
			expect(prepareProperties(event, properties, {}).$os).toBe(expected);
		});

		it("gives the person $os and drops the $os_name alias", () => {
			const normalized = prepareProperties("some_event", { $os_name: "iOS" }, {});
			expect(normalized.$set).toEqual({ $os: "iOS" });
			expect(normalized.$set_once).toEqual({ $initial_os: "iOS" });
		});

		it("keeps a server host OS out of $os and $initial_os", () => {
			const normalized = prepareProperties(
				"some_event",
				{ $is_server: true, $os_name: "Linux" },
				{},
			);
			expect(normalized.$os).toBeUndefined();
			expect(normalized.$set).toEqual({ $os_name: "Linux" });
			expect(normalized.$set_once).toEqual({ $initial_os_name: "Linux" });
		});
	});

	it("combines .properties $set and $set_once with top-level $set and $set_once", () => {
		const sanitized = prepareProperties(
			"some_event",
			{
				distinct_id: "distinct_id1",
				$set: { key2: "value3", key3: "value4" },
				$set_once: { key2_once: "value3", key3_once: "value4" },
			},
			{
				$set: { key1: "value1", key2: "value2" },
				$set_once: { key1_once: "value1", key2_once: "value2" },
			},
		);
		expect(sanitized.$set).toEqual({ key1: "value1", key2: "value2", key3: "value4" });
		expect(sanitized.$set_once).toEqual({
			key1_once: "value1",
			key2_once: "value2",
			key3_once: "value4",
		});
	});
});

/**
 * PostHog's `enrich-survey-person-properties.test.ts` at
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2.
 */
describe("createEnrichSurveyPersonPropertiesStep", () => {
	it("adds $survey_last_seen_date to $set for survey shown events", () => {
		const out = prepareProperties("survey shown", { $survey_id: "s" }, {}, "2021-01-01T12:00:00Z");
		expect(out.$set).toMatchObject({ $survey_last_seen_date: "2021-01-01T12:00:00Z" });
	});

	it("preserves existing $set properties and allows them to override", () => {
		const out = prepareProperties(
			"survey shown",
			{ $set: { $survey_last_seen_date: "2020-01-01T00:00:00Z", other: 1 } },
			{},
			"2021-01-01T12:00:00Z",
		);
		expect(out.$set).toMatchObject({ $survey_last_seen_date: "2020-01-01T00:00:00Z", other: 1 });
	});

	it("does not modify non-survey events", () => {
		const out = prepareProperties("$pageview", {}, {}, "2021-01-01T12:00:00Z");
		expect(
			(out.$set as Record<string, unknown> | undefined)?.$survey_last_seen_date,
		).toBeUndefined();
	});

	it("handles survey shown events with no properties; a top-level $set still wins", () => {
		expect(prepareProperties("survey shown", {}, {}, "2021-01-01T12:00:00Z").$set).toMatchObject({
			$survey_last_seen_date: "2021-01-01T12:00:00Z",
		});
		const sent = prepareProperties(
			"survey shown",
			{},
			{ $set: { $survey_last_seen_date: "2021-01-01T11:59:59.000Z" } },
			"2021-01-01T12:00:00Z",
		);
		expect((sent.$set as Record<string, unknown>).$survey_last_seen_date).toBe(
			"2021-01-01T11:59:59.000Z",
		);
	});
});
