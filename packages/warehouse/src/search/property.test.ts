/**
 * A pasted Search Console property brought to the form Google lists, and
 * the listed one a near miss meant. The cases are PostHog's (its
 * `test_normalize_site_url` and `test_suggest_registered_site`, MIT), each
 * a name people have pasted.
 */

import { describe, expect, it } from "vitest";
import {
	isPropertyForm,
	isSearchConsoleUiUrl,
	normalizeProperty,
	propertyCovers,
	propertyCoversUrl,
	propertyHost,
	suggestRegisteredProperty,
} from "./property.ts";

describe("a pasted property, brought to Google's form", () => {
	it.each([
		// Already as Google lists it: left alone.
		["https://example.com/", "https://example.com/"],
		["sc-domain:example.com", "sc-domain:example.com"],
		// A domain property with a capitalised prefix or domain, spaces or a trailing slash.
		["Sc-domain:example.com", "sc-domain:example.com"],
		["SC-DOMAIN:Example.COM", "sc-domain:example.com"],
		["sc-domain: example.com", "sc-domain:example.com"],
		["sc-domain:example.com/", "sc-domain:example.com"],
		["Sc-Domain%3AExample.com", "sc-domain:example.com"],
		// Percent-encoded, copied from an address bar.
		["sc-domain%3Abidsstack.com", "sc-domain:bidsstack.com"],
		["sc-domain%3Atopol.io", "sc-domain:topol.io"],
		["https%3A%2F%2Fexample.com%2F", "https://example.com/"],
		// A URL-prefix property without its trailing slash.
		["https://agentic30.app", "https://agentic30.app/"],
		["https://docebo.com", "https://docebo.com/"],
		// A capitalised scheme or host: Google keeps both lower-case.
		["Https://www.veteranpcs.com/", "https://www.veteranpcs.com/"],
		["HTTPS://Example.com", "https://example.com/"],
		// The path's case kept: it can matter to a URL-prefix property.
		["Https://example.com/Blog", "https://example.com/Blog/"],
		["  https://example.com/  ", "https://example.com/"],
		// Quotes it was copied with, matched or not.
		["'sc-domain:example.com'", "sc-domain:example.com"],
		["'sc-domain:example.com", "sc-domain:example.com"],
		['"https://example.com"', "https://example.com/"],
		["‘sc-domain:example.com’", "sc-domain:example.com"],
		// A closing quote alone, or quotes after the prefix: a domain holds none.
		["sc-domain:example.com'", "sc-domain:example.com"],
		["sc-domain:example.com/’", "sc-domain:example.com"],
		["sc-domain:'example.com'", "sc-domain:example.com"],
		// A quote inside a URL's path is the path's.
		["https://example.com/blog'", "https://example.com/blog'/"],
		// Search Console's own address: the property is its `resource_id`.
		[
			"https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fwww.viamar.ca%2F&metrics=CLICKS%2CIMPRESSIONS",
			"https://www.viamar.ca/",
		],
		// A bare host could be either kind of property: left as it is.
		["agentic30.app", "agentic30.app"],
		["agentic30.app/", "agentic30.app/"],
	])("%s is %s", (raw, expected) => {
		expect(normalizeProperty(raw)).toBe(expected);
	});

	it("knows Search Console's own address, whatever its case", () => {
		expect(isSearchConsoleUiUrl("https://search.google.com/search-console/")).toBe(true);
		expect(isSearchConsoleUiUrl("HTTPS://Search.Google.com/search-console")).toBe(true);
		expect(isSearchConsoleUiUrl("https://example.com/")).toBe(false);
	});

	it("takes only the two forms Search Console lists as a property", () => {
		expect(isPropertyForm("https://example.com/")).toBe(true);
		expect(isPropertyForm("http://example.com/blog/")).toBe(true);
		expect(isPropertyForm("sc-domain:example.com")).toBe(true);
		expect(isPropertyForm("sc-domain:")).toBe(false);
		expect(isPropertyForm("example.com")).toBe(false);
		expect(isPropertyForm("ftp://example.com/")).toBe(false);
	});
});

describe("the listed property a near miss meant", () => {
	it.each([
		// A bare host's URL-prefix property.
		["plotlens.ai", ["https://plotlens.ai/"], "https://plotlens.ai/"],
		["buyticketbrasil.com", ["https://buyticketbrasil.com/"], "https://buyticketbrasil.com/"],
		// A bare host's domain property.
		["autocomply.dev", ["sc-domain:autocomply.dev"], "sc-domain:autocomply.dev"],
		// The URL-prefix property first where both are listed.
		["example.com", ["sc-domain:example.com", "https://example.com/"], "https://example.com/"],
		["plotlens.ai/", ["https://plotlens.ai/"], "https://plotlens.ai/"],
		// A capitalised bare host, lower-cased as Google lists it.
		["PlotLens.AI", ["https://plotlens.ai/"], "https://plotlens.ai/"],
		["EXAMPLE.COM", ["sc-domain:example.com"], "sc-domain:example.com"],
		// A `www.` host's bare domain.
		["www.example.com", ["sc-domain:example.com"], "sc-domain:example.com"],
		["www.example.com/blog", ["sc-domain:example.com"], null],
		["plotlens.ai", ["https://other.com/"], null],
		// A site's root URL listed only as a domain property.
		["https://example.com/", ["sc-domain:example.com"], "sc-domain:example.com"],
		["https://www.example.com/", ["sc-domain:example.com"], "sc-domain:example.com"],
		// A URL with a path would widen to the whole domain: none.
		["https://example.com/blog/", ["sc-domain:example.com"], null],
		["https://plotlens.ai/", ["https://other.com/"], null],
		["sc-domain:plotlens.ai", ["sc-domain:plotlens.ai"], null],
		// A domain property listed only as its root URL-prefix property.
		["sc-domain:example.com", ["https://example.com/"], "https://example.com/"],
		["sc-domain:example.com", ["http://www.example.com/"], "http://www.example.com/"],
		["sc-domain:example.com", ["https://example.com/blog/"], null],
	])("%s among %j is %s", (site, registered, expected) => {
		expect(suggestRegisteredProperty(site, registered)).toBe(expected);
	});
});

describe("the hosts a property covers", () => {
	it("is a domain property's domain and its subdomains, a URL-prefix property's own host", () => {
		expect(propertyHost("sc-domain:example.com")).toBe("example.com");
		expect(propertyHost("https://www.example.com/blog/")).toBe("www.example.com");
		expect(propertyCovers("sc-domain:example.com", "www.example.com")).toBe(true);
		expect(propertyCovers("sc-domain:example.com", "example.com")).toBe(true);
		expect(propertyCovers("sc-domain:example.com", "notexample.com")).toBe(false);
		expect(propertyCovers("https://www.example.com/", "example.com")).toBe(false);
		expect(propertyCovers("https://www.example.com/", "WWW.example.com")).toBe(true);
	});
});

describe("the URLs a property covers, as URL Inspection takes them", () => {
	it("is any URL on a domain property's hosts, and one under a URL-prefix property's scheme, host and path", () => {
		expect(propertyCoversUrl("sc-domain:example.com", "https://example.com/a")).toBe(true);
		expect(propertyCoversUrl("sc-domain:example.com", "http://blog.example.com/b")).toBe(true);
		expect(propertyCoversUrl("sc-domain:example.com", "https://notexample.com/")).toBe(false);
		expect(propertyCoversUrl("https://example.com/", "https://example.com/a?b=1")).toBe(true);
		expect(propertyCoversUrl("https://example.com/", "http://example.com/a")).toBe(false);
		expect(propertyCoversUrl("https://example.com/", "https://www.example.com/a")).toBe(false);
		expect(propertyCoversUrl("https://example.com/shop/", "https://example.com/shop/x")).toBe(true);
		expect(propertyCoversUrl("https://example.com/shop/", "https://example.com/blog/x")).toBe(
			false,
		);
		expect(propertyCoversUrl("sc-domain:example.com", "not a url")).toBe(false);
	});
});
