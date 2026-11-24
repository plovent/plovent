/** Where consent is asked: remote config's `consent` decision, by country and setting (API.md §5.46). */

import { describe, expect, it } from "vitest";
import {
	CONSENT_COUNTRIES,
	consentFor,
	consentRuleOf,
	cookielessTreatment,
	countryCode,
	DEFAULT_COOKIELESS_POLICY,
	keepsVisit,
	namedCountry,
	readConsentRule,
	sendsPrivacySignal,
	VISIT_COUNTRIES,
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

describe("a browser's privacy signal", () => {
	const refusing = { ...DEFAULT_COOKIELESS_POLICY, privacySignal: "refuse" as const };

	it("is Global Privacy Control's `Sec-GPC: 1`", () => {
		expect(sendsPrivacySignal(new Headers({ "sec-gpc": "1" }))).toBe(true);
		expect(sendsPrivacySignal(new Headers({ "sec-gpc": "0" }))).toBe(false);
		expect(sendsPrivacySignal(new Headers())).toBe(false);
	});

	it("is counted unless the project takes it as a no, and then only where the visitor is asked", () => {
		expect(cookielessTreatment("FR", DEFAULT_COOKIELESS_POLICY, true).refused).toBe(false);
		expect(cookielessTreatment("FR", refusing, true).refused).toBe(true);
		expect(cookielessTreatment(null, refusing, true).refused).toBe(true);
		expect(cookielessTreatment("US", refusing, true).refused).toBe(false);
		expect(cookielessTreatment("FR", refusing, false).refused).toBe(false);
		// Where no one is asked, no one refuses.
		expect(cookielessTreatment("FR", { ...refusing, required: false }, true).refused).toBe(false);
	});

	it("rides in the project's rule, counted where a rule from before says nothing", () => {
		expect(consentRuleOf(null, true, "refuse")).toMatchObject({ signal: "refuse" });
		expect(consentRuleOf(null, true)).toMatchObject({ signal: "count" });
		expect(readConsentRule({ required: ["FR"], unknown_country: true, signal: "refuse" })).toEqual({
			required: ["FR"],
			unknown_country: true,
			signal: "refuse",
			visit: [],
		});
		expect(readConsentRule({ required: true, unknown_country: false })).toEqual({
			required: true,
			unknown_country: false,
			signal: "count",
			visit: [],
		});
	});
});

describe("a visit kept", () => {
	it("is kept in the UK, France, the Netherlands and Switzerland by default, never a strict country", () => {
		expect(VISIT_COUNTRIES).toEqual(["GB", "FR", "NL", "CH"]);
		for (const country of ["GB", "FR", "NL", "CH"]) expect(keepsVisit(country, null)).toBe(true);
		for (const country of ["DE", "IT", "ES", "US"]) expect(keepsVisit(country, null)).toBe(false);
		expect(keepsVisit(null, null)).toBe(false);
		// The project's list replaces the default; empty keeps nothing; a strict country never keeps.
		expect(keepsVisit("IT", ["IT"])).toBe(true);
		expect(keepsVisit("GB", [])).toBe(false);
		expect(keepsVisit("DE", ["DE"])).toBe(false);
		expect(keepsVisit("DE", ["DE"], [])).toBe(true);
	});

	it("rides in the project's rule, written out; a rule from before keeps none", () => {
		expect(consentRuleOf(null, true).visit).toEqual(["GB", "FR", "NL", "CH"]);
		expect(consentRuleOf(null, true, "count", ["FR"]).visit).toEqual(["FR"]);
		expect(
			readConsentRule({ required: true, unknown_country: true, visit: ["gb", "xx", 3] }),
		).toMatchObject({
			visit: ["GB"],
		});
	});
});
