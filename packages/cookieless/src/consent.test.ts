/** Where consent is asked: remote config's `consent` decision, by country and setting (API.md §5.46). */

import { describe, expect, it } from "vitest";
import {
	CONSENT_COUNTRIES,
	consentFor,
	countryCode,
	namedCountry,
	visitorCountry,
} from "./consent.ts";

const request = (cf: unknown, header?: string) => ({
	cf,
	headers: new Headers(header ? { "cf-ipcountry": header } : {}),
});

describe("the visitor's country", () => {
	it("is Cloudflare's `request.cf.country`, else the `CF-IPCountry` header", () => {
		expect(visitorCountry(request({ country: "DE" }, "US"))).toBe("DE");
		expect(visitorCountry(request(undefined, "fr"))).toBe("FR");
		expect(visitorCountry(request({}, "NL"))).toBe("NL");
	});

	it("is unknown for Cloudflare's XX and Tor's T1, and for anything that is no code", () => {
		expect(visitorCountry(request({ country: "XX" }))).toBeNull();
		expect(visitorCountry(request({ country: "T1" }, "T1"))).toBeNull();
		expect(visitorCountry(request(undefined))).toBeNull();
		expect(countryCode("Germany")).toBeNull();
		expect(countryCode(42)).toBeNull();
	});
});

describe("a country a request names, `?country=`", () => {
	it("is upper-cased; empty, XX and T1 are unknown; anything but two letters is refused", () => {
		expect(namedCountry("de")).toBe("DE");
		expect(namedCountry(" gb ")).toBe("GB");
		for (const unknown of ["", " ", "XX", "xx", "T1", "t1"])
			expect(namedCountry(unknown)).toBeNull();
		for (const bad of ["DEU", "D", "1A", "D-", "ü", "E1"])
			expect(namedCountry(bad)).toBeUndefined();
	});
});

describe("whether to ask", () => {
	it("asks by default in the EU, the EEA, the UK and Switzerland, and nowhere else", () => {
		for (const country of ["DE", "FR", "IE", "PL", "IS", "LI", "NO", "GB", "CH"]) {
			expect(consentFor(country, null)).toEqual({ required: true, country });
		}
		for (const country of ["US", "CA", "BR", "JP", "AU", "IN", "TR"]) {
			expect(consentFor(country, null)).toEqual({ required: false, country });
		}
		// The 27 member states, three more of the EEA, the UK and Switzerland.
		expect(CONSENT_COUNTRIES).toHaveLength(32);
	});

	it("asks a visitor whose country is unknown, unless the project says not to", () => {
		expect(consentFor(null, null)).toEqual({ required: true, country: null });
		expect(consentFor(null, null, false)).toEqual({ required: false, country: null });
		expect(consentFor(null, ["US"], true)).toEqual({ required: true, country: null });
	});

	it("asks everywhere for `true`, and nowhere for `false`, known country or not", () => {
		expect(consentFor("US", true)).toEqual({ required: true, country: "US" });
		expect(consentFor(null, true, false)).toEqual({ required: true, country: null });
		expect(consentFor("DE", false)).toEqual({ required: false, country: "DE" });
		expect(consentFor(null, false, true)).toEqual({ required: false, country: null });
	});

	it("asks in the project's own countries, which replace the default list", () => {
		expect(consentFor("BR", ["BR", "CA"])).toEqual({ required: true, country: "BR" });
		expect(consentFor("DE", ["BR", "CA"])).toEqual({ required: false, country: "DE" });
	});
});
