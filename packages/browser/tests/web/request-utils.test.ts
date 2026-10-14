/*
 * Ported from PostHog (posthog-js, commit dea3a53a4094c7bef72ab60f0e365a68000dfd75): the getQueryParam and
 * maskQueryParams cases of packages/browser/src/__tests__/request-utils.test.ts
 * (Apache-2.0) and packages/browser-common/tests/utils/request-utils.spec.ts
 * (MIT), (c) PostHog Inc.
 */

import { getQueryParam, maskQueryParams } from "../../src/web/request-utils.ts";

describe("request utils", () => {
	describe("getQueryParam", () => {
		test.each([
			["gets query param", "?name=something", "name", "something"],
			[
				"gets first query param when multiple matches",
				"?name=something&name=another&name=third",
				"name",
				"something",
			],
			["gets query param where there is no key in the URL", "?=something", "name", ""],
			["gets query param where there is no value in the URL", "?name=", "name", ""],
			["gets query param where there is no value or = in the URL", "?name", "name", ""],
			["ignores params after the hash", "?name=something#hash?invalid=here", "invalid", ""],
			[
				"ignores params after the hash even with no valid query params",
				"#hash?invalid=here",
				"invalid",
				"",
			],
			["decodes query param spaces", "?name=something%20encoded", "name", "something encoded"],
			["decodes query param ampersand", "?name=something%26encoded", "name", "something&encoded"],
			["decodes query param with +", "?name=something+encoded", "name", "something encoded"],
			["ignores invalid encoding", "?name=something%2Gencoded", "name", "something%2Gencoded"],
			["gets query param with trailing slash", "/?name=something", "name", "something"],
			[
				"gets first query param with multiple params",
				"/?name=something&test=123",
				"name",
				"something",
			],
			["gets second query param with multiple params", "/?name=something&test=123", "test", "123"],
			["gets param when no match", "", "name", ""],
			["gets param when no match with trailing slash", "/", "name", ""],
			["gets param when no match and there are params", "/?test=123", "name", ""],
			[
				"gets param when no match and there are params with trailing slash",
				"/?test=123",
				"name",
				"",
			],
			["gets param when we have duplicate question marks", "??test=123", "test", "123"],
			[
				"gets trailing param when we have duplicate question marks",
				"??test=123&name=john",
				"name",
				"john",
			],
		])("%s", (_name, url, param, expected) => {
			expect(getQueryParam(`https://example.com${url}`, param)).toEqual(expected);
		});
	});

	describe("maskQueryParams", () => {
		test.each([
			[
				"passes through when no params to mask",
				"https://www.example.com/?query=1#hash",
				[],
				"https://www.example.com/?query=1#hash",
			],
			["passes through empty string", "", [], ""],
			[
				"masks a query param",
				"https://www.example.com/?query=1#hash",
				["query"],
				"https://www.example.com/?query=<masked>#hash",
			],
			[
				"masks a query param with no value",
				"https://www.example.com/?query=#hash",
				["query"],
				"https://www.example.com/?query=<masked>#hash",
			],
			[
				"masks a query param with no value or equals",
				"https://www.example.com/?query#hash",
				["query"],
				"https://www.example.com/?query=<masked>#hash",
			],
			[
				"masks a query param multiple times",
				"https://www.example.com/?query=1&query=2",
				["query"],
				"https://www.example.com/?query=<masked>&query=<masked>",
			],
			[
				"does not mask other query params",
				"https://www.example.com/?query=1&other=2#hash",
				["query"],
				"https://www.example.com/?query=<masked>&other=2#hash",
			],
			[
				"does not mask in the pathname",
				"https://www.example.com/query=1/?query=1#hash",
				["query"],
				"https://www.example.com/query=1/?query=<masked>#hash",
			],
			[
				"does not modify malformed query params",
				"https://www.example.com/?other%=%",
				["query"],
				"https://www.example.com/?other%=%",
			],
			[
				"does not mask in the hash",
				"https://www.example.com/?foo=1#query=2",
				["query"],
				"https://www.example.com/?foo=1#query=2",
			],
			[
				"does not add a hash when there isn't one",
				"https://www.example.com/?foo=1",
				["query"],
				"https://www.example.com/?foo=1",
			],
			[
				"does not add a query when there isn't one",
				"https://www.example.com",
				["query"],
				"https://www.example.com",
			],
			[
				"works without domain too",
				"pathname/?query=1#hash",
				["query"],
				"pathname/?query=<masked>#hash",
			],
			[
				"can mask multiple query params",
				"pathname/?gclid=1&fbclid=2",
				["gclid", "fbclid"],
				"pathname/?gclid=<masked>&fbclid=<masked>",
			],
		])("%s", (_name, url, params, expected) => {
			expect(maskQueryParams(url, params, "<masked>")).toEqual(expected);
		});
	});

	describe("getQueryParam", () => {
		it("gets and decodes a query param", () => {
			expect(getQueryParam("https://example.com/?q=hello%20world&x=y", "q")).toBe("hello world");
		});

		it("handles plus as spaces and ignores hash params", () => {
			expect(getQueryParam("https://example.com/?q=hello+world#q=ignored", "q")).toBe(
				"hello world",
			);
		});

		it("returns empty string for missing params", () => {
			expect(getQueryParam("https://example.com/?x=y", "q")).toBe("");
		});
	});

	describe("maskQueryParams", () => {
		it("masks selected query params while preserving order and hash", () => {
			expect(
				maskQueryParams(
					"https://example.com/?token=secret&x=y&token=again#section",
					["token"],
					"<redacted>",
				),
			).toBe("https://example.com/?token=<redacted>&x=y&token=<redacted>#section");
		});

		it("returns the original value when there is nothing to mask", () => {
			expect(maskQueryParams("https://example.com/?token=secret", [], "<redacted>")).toBe(
				"https://example.com/?token=secret",
			);
			expect(maskQueryParams(undefined, ["token"], "<redacted>")).toBeUndefined();
		});
	});
});
