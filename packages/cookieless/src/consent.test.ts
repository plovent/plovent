/** Where consent is asked: remote config's `consent` decision, by country and setting (API.md §5.46). */

import { describe, expect, it } from "vitest";
import {
	actingStrictCountries,
	CONSENT_COUNTRIES,
	consentFor,
	consentRuleOf,
	COOKIE_COUNTRIES,
	cookielessTreatment,
	countingFor,
	countryCode,
	countsByCountry,
	DEFAULT_BEFORE_ANSWER,
	DEFAULT_COOKIELESS_POLICY,
	HASH_COUNTRIES,
	isCountId,
	keepsVisit,
	namedCountry,
	readConsentRule,
	sendsPrivacySignal,
	truncatedAddress,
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
			hash: ["FR", "CH"],
			cookie: ["GB", "IT", "ES", "NL"],
			before_answer: "by_country",
		});
		expect(readConsentRule({ required: true, unknown_country: false })).toEqual({
			required: true,
			unknown_country: false,
			signal: "count",
			visit: [],
			hash: ["FR", "CH"],
			cookie: ["GB", "IT", "ES", "NL"],
			before_answer: "by_country",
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

describe("counting before an answer, as PostHog's cookieless mode does (the default)", () => {
	const policy = DEFAULT_COOKIELESS_POLICY;

	it("counts everyone by the hash, wherever they are and whether or not they are asked", () => {
		expect(DEFAULT_BEFORE_ANSWER).toBe("hash");
		expect(policy.beforeAnswer).toBe("hash");
		expect(countsByCountry(policy)).toBe(false);
		for (const country of ["FR", "CH", "GB", "IT", "ES", "NL", "DE", "AT", "BE", "PL", "US"]) {
			expect(countingFor(country, policy)).toBe("hash");
		}
		expect(countingFor(null, policy)).toBe("hash");
		// A policy that does not say is the default's; the lists by-country reads do nothing.
		const { beforeAnswer: _, ...unsaid } = policy;
		expect(countingFor("DE", unsaid)).toBe("hash");
		expect(countingFor("DE", { ...policy, strictCounting: "none" })).toBe("hash");
		expect(countingFor("GB", { ...policy, cookieCountries: ["GB"], hashCountries: [] })).toBe(
			"hash",
		);
	});

	it("keeps each event whole: nothing cut, no one unlinked, no count cookie read, the address hashed whole", () => {
		for (const country of ["FR", "GB", "DE", "BE", "US", null]) {
			expect(cookielessTreatment(country, policy)).toEqual({
				minimize: false,
				unlinked: null,
				cookie: false,
				truncate: false,
				refused: false,
			});
		}
	});

	it("still refuses a privacy signal where the project says so, and only where the visitor is asked", () => {
		const refusing = { ...policy, privacySignal: "refuse" as const };
		expect(cookielessTreatment("DE", refusing, true)).toMatchObject({ refused: true });
		expect(cookielessTreatment("DE", refusing, false)).toMatchObject({ refused: false });
		expect(cookielessTreatment("US", refusing, true)).toMatchObject({ refused: false });
		expect(cookielessTreatment("DE", policy, true)).toMatchObject({ refused: false });
	});

	it("reads no country strictly, whatever the project's list says", () => {
		expect(actingStrictCountries(undefined, null)).toEqual([]);
		expect(actingStrictCountries("hash", ["DE", "AT"])).toEqual([]);
		expect(actingStrictCountries("by_country", null)).toEqual(["DE"]);
		expect(actingStrictCountries("by_country", ["AT"])).toEqual(["AT"]);
		expect(actingStrictCountries("by_country", [])).toEqual([]);
	});

	it("rides in the project's rule, always written; a rule from before counts by country, as its deployment does", () => {
		expect(consentRuleOf(null, true).before_answer).toBe("hash");
		expect(consentRuleOf(null, true, "count", null, null, null, "by_country").before_answer).toBe(
			"by_country",
		);
		expect(
			readConsentRule({ required: true, unknown_country: true, before_answer: "hash" }),
		).toMatchObject({ before_answer: "hash" });
		expect(readConsentRule({ required: true, unknown_country: true })).toMatchObject({
			before_answer: "by_country",
		});
		expect(
			readConsentRule({ required: true, unknown_country: true, before_answer: "else" }),
		).toMatchObject({ before_answer: "by_country" });
	});
});

describe('counting before an answer, by country (`consent_before_answer: "by_country"`)', () => {
	const policy = { ...DEFAULT_COOKIELESS_POLICY, beforeAnswer: "by_country" as const };

	it("counts by the hash in France and Switzerland, by the count cookie in the UK, Italy, Spain and the Netherlands, page by page elsewhere the law asks", () => {
		expect(HASH_COUNTRIES).toEqual(["FR", "CH"]);
		expect(COOKIE_COUNTRIES).toEqual(["GB", "IT", "ES", "NL"]);
		for (const country of ["FR", "CH"]) expect(countingFor(country, policy)).toBe("hash");
		for (const country of ["GB", "IT", "ES", "NL"])
			expect(countingFor(country, policy)).toBe("cookie");
		for (const country of ["DE", "AT", "BE", "IE", "PL", "SE", "NO"]) {
			expect(countingFor(country, policy)).toBe("pages");
		}
		// Not placed: page by page, where the project asks them.
		expect(countingFor(null, policy)).toBe("pages");
		expect(countingFor(null, { ...policy, unknownCountry: false })).toBe("hash");
		// Where no one is asked, by the hash, as ever.
		expect(countingFor("US", policy)).toBe("hash");
		expect(countingFor("DE", { ...policy, required: false })).toBe("hash");
	});

	it("follows the project's lists, a strict country first, and counts a country only it asks in page by page", () => {
		expect(countingFor("DE", { ...policy, strictCounting: "none" })).toBe("none");
		expect(countingFor("FR", { ...policy, strictCountries: ["FR"] })).toBe("pages");
		expect(countingFor("DE", { ...policy, strictCountries: [], hashCountries: ["DE"] })).toBe(
			"hash",
		);
		expect(countingFor("PL", { ...policy, cookieCountries: ["PL"] })).toBe("cookie");
		expect(countingFor("GB", { ...policy, cookieCountries: [] })).toBe("pages");
		expect(countingFor("FR", { ...policy, cookieCountries: ["FR"] })).toBe("hash");
		// Asked by the project alone, in neither list: page by page, as the privacy notice says of
		// anywhere else a visitor is asked; by the hash or the cookie only where the project lists it.
		expect(countingFor("US", { ...policy, required: true })).toBe("pages");
		expect(countingFor("BR", { ...policy, required: ["BR", "DE"] })).toBe("pages");
		expect(countingFor("US", { ...policy, required: true, hashCountries: ["US"] })).toBe("hash");
		expect(countingFor("US", { ...policy, required: true, cookieCountries: ["US"] })).toBe(
			"cookie",
		);
		expect(cookielessTreatment("US", { ...policy, required: true })).toMatchObject({
			minimize: true,
			unlinked: "pages",
			cookie: false,
			truncate: false,
		});
	});

	it("says how each event is kept", () => {
		expect(cookielessTreatment("FR", policy)).toEqual({
			minimize: true,
			unlinked: null,
			cookie: false,
			truncate: true,
			refused: false,
		});
		expect(cookielessTreatment("GB", policy)).toMatchObject({
			cookie: true,
			truncate: false,
			unlinked: null,
		});
		expect(cookielessTreatment("BE", policy)).toMatchObject({ cookie: false, unlinked: "pages" });
		expect(cookielessTreatment("US", policy)).toMatchObject({
			minimize: false,
			truncate: false,
			unlinked: null,
		});
	});

	it("cuts an address's last octet, an IPv6 one to its /64", () => {
		expect(truncatedAddress("198.51.100.200")).toBe("198.51.100.0");
		expect(truncatedAddress("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::");
		expect(truncatedAddress("2001:0db8::7")).toBe("2001:db8:0:0::");
		expect(truncatedAddress("::1")).toBe("0:0:0:0::");
		expect(truncatedAddress("not an address")).toBe("not an address");
		// An IPv4 address written as IPv6 (a proxy's `::ffff:` form) is cut as the IPv4 one it is.
		expect(truncatedAddress("::ffff:198.51.100.200")).toBe("198.51.100.0");
		expect(truncatedAddress("::FFFF:198.51.100.200")).toBe("198.51.100.0");
		expect(truncatedAddress("0:0:0:0:0:ffff:198.51.100.200")).toBe("198.51.100.0");
		expect(truncatedAddress("::ffff:c633:64c8")).toBe("198.51.100.0");
		// Any other address ending in a dotted quad (NAT64's) as its /64.
		expect(truncatedAddress("64:ff9b::198.51.100.200")).toBe("64:ff9b:0:0::");
		expect(truncatedAddress("2001:db8:1:2:3:4:198.51.100.200")).toBe("2001:db8:1:2::");
		// What is no address stays as it was.
		expect(truncatedAddress("::ffff:198.51.100.999")).toBe("::ffff:198.51.100.999");
		expect(truncatedAddress("1:2:3:4:5:6:7:198.51.100.200")).toBe("1:2:3:4:5:6:7:198.51.100.200");
	});

	it("knows a count cookie's id", () => {
		expect(isCountId("dGhpcyBpcyBhIGNvdW50IGlk")).toBe(true);
		for (const value of ["short", "with spaces in it here", 42, undefined, "x".repeat(65)]) {
			expect(isCountId(value)).toBe(false);
		}
	});
});
