/**
 * The request's own properties, `$request.*` (FLAGS.md §3): what they are
 * worked out from, how a rule reads them (from the request alone, never the
 * stored person), what `/flags`' answering takes of a request, and what a
 * flag naming one is refused for as it is written.
 */

import { describe, expect, it } from "vitest";
import { checkCohortFilters } from "./cohorts.ts";
import { checkConfig } from "./config.ts";
import { evaluateFlags, needsStoredPerson } from "./evaluate.ts";
import { geoipProperties } from "./geo.ts";
import {
	deviceOf,
	languageOf,
	readPage,
	REQUEST_PROPERTIES,
	requestPropertiesFor,
	requestPropertiesOf,
} from "./request.ts";
import { answerFlags, type FlagsPort, readFlagsRequest } from "./serve.ts";
import type { StoredFlag } from "./store.ts";
import type { FlagDefinition, Predicate, Rule } from "./types.ts";

const RULE = "00000000-0000-4000-8000-000000000001";

const on = (key: string, operator: string, value: unknown): Predicate =>
	({ type: "person", key, operator, value }) as Predicate;

const release = (properties: Predicate[]): Rule => ({
	id: RULE,
	rule_type: "targeted_release",
	targeting: { properties },
	value: true,
});

const flag = (properties: Predicate[], key = "router"): FlagDefinition => ({
	id: 1,
	key,
	active: true,
	filters: {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [release(properties)],
	},
});

/** A flag as the definitions keep it. */
const kept = (definition: FlagDefinition): StoredFlag => ({
	...definition,
	name: "",
	version: 1,
	deleted: false,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
});

const page = (url: string, referrer = "") => requestPropertiesOf({ page: { url, referrer } });

describe("the page's properties", () => {
	it("are its UTM tags, path, and its click id's kind, never its value", () => {
		expect(
			page(
				"https://shop.example/landing/spring?utm_source=Google&utm_medium=cpc&utm_campaign=Spring%20Sale&utm_term=red+shoes&utm_content=hero&gclid=Cj0KCQ-secret",
			),
		).toEqual({
			"$request.path": "/landing/spring",
			"$request.utm_source": "Google",
			"$request.utm_medium": "cpc",
			"$request.utm_campaign": "Spring Sale",
			"$request.utm_term": "red shoes",
			"$request.utm_content": "hero",
			"$request.click_id_kind": "gclid",
			"$request.referrer_class": "paid",
		});
		expect(JSON.stringify(page("https://shop.example/?msclkid=abc123"))).not.toContain("abc123");
	});

	it("name the first click id kind by Google's first, an empty one none", () => {
		expect(page("https://s.example/?fbclid=1&gclid=2")["$request.click_id_kind"]).toBe("gclid");
		expect(page("https://s.example/?gclid=&ttclid=x")["$request.click_id_kind"]).toBe("ttclid");
		expect(page("https://s.example/?gclid=")).not.toHaveProperty("$request.click_id_kind");
	});

	it("class the referrer as the channel type does, its family", () => {
		const cls = (url: string, referrer = "") => page(url, referrer)["$request.referrer_class"];
		expect(cls("https://s.example/")).toBe("direct");
		expect(cls("https://s.example/", "https://www.google.co.uk/")).toBe("search");
		expect(cls("https://s.example/", "https://l.facebook.com/l.php")).toBe("social");
		expect(cls("https://s.example/", "https://m.youtube.com/")).toBe("video");
		expect(cls("https://s.example/", "https://chatgpt.com/")).toBe("ai");
		expect(cls("https://s.example/?utm_source=chatgpt.com")).toBe("ai");
		expect(cls("https://s.example/", "android-app://com.google.android.gm/")).toBe("email");
		expect(cls("https://s.example/", "https://blog.example.org/post")).toBe("referral");
		expect(cls("https://s.example/?utm_medium=cpc", "https://www.bing.com/")).toBe("paid");
		expect(cls("https://s.example/?gad_source=1")).toBe("paid");
		expect(cls("https://s.example/?utm_medium=push")).toBe("other");
		expect(cls("https://s.example/?utm_medium=affiliate", "https://deals.example/")).toBe("other");
		// Tags PostHog's table knows nothing of, with no referrer, are direct, as its channel type has it.
		expect(cls("https://s.example/?utm_medium=sms&utm_source=twilio")).toBe("direct");
		// A shared Facebook link carries `fbclid` too: social, not paid, as PostHog's.
		expect(cls("https://s.example/?fbclid=x", "https://l.facebook.com/")).toBe("social");
	});

	it("class an ad's click id paid where PostHog's channel rules count only Google's", () => {
		const cls = (url: string) => page(url, "https://www.bing.com/")["$request.referrer_class"];
		expect(cls("https://s.example/?msclkid=x")).toBe("paid");
		expect(cls("https://s.example/?li_fat_id=x")).toBe("paid");
	});

	it("class a page reached from the site itself internal, unless tagged", () => {
		const props = page("https://www.shop.example/cart", "https://shop.example/product/1");
		expect(props["$request.referrer_class"]).toBe("internal");
		expect(props["$request.referrer_host"]).toBe("shop.example");
		expect(
			page("https://shop.example/?utm_source=newsletter&utm_medium=email", "https://shop.example/")[
				"$request.referrer_class"
			],
		).toBe("email");
	});

	it("take a referrer's host alone, or a bare host, and nothing that is neither", () => {
		expect(page("https://s.example/", "https://News.Example.com:8443/a?b")).toMatchObject({
			"$request.referrer_host": "news.example.com",
		});
		expect(page("https://s.example/", "chatgpt.com")["$request.referrer_host"]).toBe("chatgpt.com");
		expect(page("https://s.example/", "$direct")).not.toHaveProperty("$request.referrer_host");
	});

	it("are none of a URL that is no page's, and no class without one", () => {
		expect(requestPropertiesOf({ page: { url: "javascript:alert(1)" } })).toEqual({});
		expect(requestPropertiesOf({ page: { referrer: "https://www.google.com/" } })).toEqual({
			"$request.referrer_host": "www.google.com",
		});
	});

	it("say whether the visitor is returning only where told", () => {
		expect(requestPropertiesOf({ page: { returning: true } })).toEqual({
			"$request.returning": true,
		});
		expect(page("https://s.example/")).not.toHaveProperty("$request.returning");
	});

	it("are cut to 1,000 characters", () => {
		const props = page(`https://s.example/?utm_campaign=${"x".repeat(5000)}`);
		expect((props["$request.utm_campaign"] as string).length).toBe(1000);
	});
});

describe("the visitor's own request's properties", () => {
	it("are its place's country, region and whether in the EU", () => {
		expect(requestPropertiesOf({ place: { country: "fr", regionCode: "IDF" } })).toEqual({
			"$request.country": "FR",
			"$request.region": "IDF",
			"$request.is_eu": true,
		});
		expect(requestPropertiesOf({ place: { country: "GB", regionCode: "ENG" } })).toMatchObject({
			"$request.is_eu": false,
		});
		// Cloudflare's unknown and Tor's are no country, and say nothing of the EU.
		expect(requestPropertiesOf({ place: { country: "T1", regionCode: "X" } })).toEqual({});
		expect(requestPropertiesOf({ place: { country: "XX" } })).toEqual({});
	});

	it("are its language, most wanted first, and its device", () => {
		const headers = new Headers({
			"accept-language": "fr;q=0.5, de-AT, de;q=0.9, *;q=0.1",
			"user-agent":
				"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
		});
		expect(requestPropertiesOf({ headers, bot: false })).toEqual({
			"$request.language": "de",
			"$request.device": "mobile",
			"$request.bot": false,
		});
	});

	it("name the device as posthog-js names its type, Client Hints over a desktop site's", () => {
		const CHROME_MAC =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
		expect(deviceOf(CHROME_MAC)).toBe("desktop");
		expect(deviceOf(CHROME_MAC, "?1")).toBe("mobile");
		expect(deviceOf(CHROME_MAC, "?0")).toBe("desktop");
		expect(deviceOf("Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15")).toBe(
			"tablet",
		);
		expect(
			deviceOf(
				"Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/131 Safari/537.36",
			),
		).toBe("tablet");
		expect(
			deviceOf(
				"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36",
			),
		).toBe("mobile");
		expect(deviceOf("Mozilla/5.0 (PlayStation 5 3.11) AppleWebKit/605.1.15")).toBe("console");
		expect(deviceOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox One)")).toBe("console");
	});

	it("take no language from a header naming none", () => {
		expect(languageOf("*")).toBeNull();
		expect(languageOf("en;q=0")).toBeNull();
		expect(languageOf("")).toBeNull();
		expect(languageOf("EN-gb")).toBe("en");
	});
});

describe("PostHog's `$geoip_*` properties", () => {
	it("name the first subdivision, as PostHog's flags service does, only with a country", () => {
		expect(geoipProperties({ country: "US", regionCode: "TX", region: "Texas" })).toMatchObject({
			$geoip_subdivision_1_code: "TX",
			$geoip_subdivision_1_name: "Texas",
		});
		expect(geoipProperties({ country: "XX", regionCode: "TX" })).toEqual({});
	});
});

describe("a rule on a request property", () => {
	async function evaluated(
		predicates: Predicate[],
		subject: {
			personProperties?: Record<string, unknown> | null;
			complete?: boolean;
			request?: Record<string, unknown>;
		},
	) {
		const { flags } = await evaluateFlags(
			[flag(predicates)],
			{
				distinctId: "ada",
				personProperties: subject.personProperties === undefined ? {} : subject.personProperties,
				complete: subject.complete ?? true,
				...(subject.request ? { request: subject.request } : {}),
			},
			{ timezone: "UTC", now: 0, explicitExactMatching: true },
		);
		return flags.get("router")?.outcome;
	}

	it("reads the request's, never the person's of the same name", async () => {
		const rule = [on("$request.utm_campaign", "exact", "spring")];
		expect(await evaluated(rule, { request: { "$request.utm_campaign": "Spring" } })).toMatchObject(
			{ reason: "targeting_match", value: true },
		);
		// A person who once had it set holds nothing for this request.
		expect(
			await evaluated(rule, { personProperties: { "$request.utm_campaign": "spring" } }),
		).toEqual({ reason: "no_rule_match", value: false });
	});

	it("is known missing where the request has none, even with the person unread", async () => {
		// Unread, a person property would fail the flag; a request property is the request's alone.
		expect(
			await evaluated([on("$request.utm_source", "is_not", "google")], {
				personProperties: null,
				complete: false,
			}),
		).toMatchObject({ reason: "targeting_match" });
		expect(
			await evaluated([on("$request.utm_source", "exact", "google")], {
				personProperties: {},
				complete: false,
			}),
		).toEqual({ reason: "no_rule_match", value: false });
	});

	it("never needs the stored person", () => {
		expect(needsStoredPerson(flag([on("$request.country", "exact", "DE")]), {})).toBe(false);
		expect(needsStoredPerson(flag([on("country", "exact", "DE")]), {})).toBe(true);
	});

	it("reads true and false as the request has them", async () => {
		const rule = [on("$request.is_eu", "exact", ["true"])];
		expect(await evaluated(rule, { request: { "$request.is_eu": true } })).toMatchObject({
			reason: "targeting_match",
		});
		expect(await evaluated(rule, { request: { "$request.is_eu": false } })).toMatchObject({
			reason: "no_rule_match",
		});
	});
});

describe("answering `/flags` with request properties", () => {
	const port = (stored: Record<string, unknown> | null): FlagsPort & { reads: string[] } => {
		const reads: string[] = [];
		return {
			reads,
			definitions: async (now) => ({
				flags: [kept(flag([on("$request.utm_campaign", "exact", "spring")]))],
				cohorts: [],
				tallies: [],
				tallyZone: "UTC",
				surveys: [],
				surveysOptIn: false,
				groupTypes: {},
				revision: 1,
				read_at: now,
			}),
			person: async (id) => {
				reads.push(id);
				return stored ? { properties: stored } : null;
			},
			timezone: "UTC",
			geoip: {},
		};
	};

	it("works the page out of the body's `page`, never reading the person", async () => {
		const at = port({ "$request.utm_campaign": "spring" });
		const ask = readFlagsRequest({
			token: "t",
			distinct_id: "ada",
			page: { url: "https://s.example/?utm_campaign=Spring", referrer: "" },
		});
		const { flags } = await answerFlags(ask, "all", at, 0);
		expect(flags.get("router")?.outcome).toMatchObject({ reason: "targeting_match" });
		expect(at.reads).toEqual([]);
	});

	it("takes what the request sends itself over what was read of it, over its page's", () => {
		expect(
			requestPropertiesFor(
				{ "$request.country": "CH", plan: "pro" },
				{ "$request.country": "DE", "$request.device": "mobile" },
				{ url: "https://s.example/?utm_source=a" },
			),
		).toEqual({
			"$request.country": "CH",
			"$request.device": "mobile",
			"$request.path": "/",
			"$request.utm_source": "a",
			"$request.referrer_class": "direct",
		});
	});

	it("takes what was read of the visitor's request over the body's page, of the same name", () => {
		expect(
			requestPropertiesFor(
				{},
				{ "$request.utm_source": "worker", "$request.path": "/served" },
				{ url: "https://s.example/sent?utm_source=body" },
			),
		).toMatchObject({ "$request.utm_source": "worker", "$request.path": "/served" });
	});

	it("never reads a request property sent as the person's: a cohort read as stored is no wiser", async () => {
		// The writer refuses such a cohort; one read from definitions as stored is checked alone.
		const cohortFlag: FlagDefinition = {
			id: 2,
			key: "in-cohort",
			active: true,
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [release([{ type: "cohort", key: "id", value: 9 } as Predicate])],
			},
		};
		const at: FlagsPort = {
			definitions: async (now) => ({
				flags: [kept(cohortFlag)],
				cohorts: [
					{
						id: 9,
						name: "googlers",
						description: "",
						is_static: false,
						version: 1,
						deleted: false,
						count: null,
						created_at: 0,
						updated_at: 0,
						created_by: "admin",
						filters: {
							properties: {
								type: "AND",
								values: [{ type: "person", key: "$request.utm_source", value: "google" }],
							},
						},
					},
				],
				tallies: [],
				tallyZone: "UTC",
				surveys: [],
				surveysOptIn: false,
				groupTypes: {},
				revision: 1,
				read_at: now,
			}),
			person: async () => ({ properties: {} }),
			timezone: "UTC",
			geoip: {},
		};
		const ask = readFlagsRequest({
			token: "t",
			distinct_id: "ada",
			person_properties: { "$request.utm_source": "google" },
		});
		const { flags } = await answerFlags(ask, "all", at, 0);
		expect(flags.get("in-cohort")?.outcome.reason).toBe("no_rule_match");
	});

	it("counts what a server's SDK sends in `person_properties`, and keeps it off the person", async () => {
		const at = port(null);
		const ask = readFlagsRequest({
			token: "t",
			distinct_id: "ada",
			person_properties: { "$request.utm_campaign": "spring" },
		});
		const { flags } = await answerFlags(ask, "all", at, 0);
		expect(flags.get("router")?.outcome).toMatchObject({ reason: "targeting_match" });
		// Nobody else's rule read the person for it either.
		expect(at.reads).toEqual([]);
	});

	it("reads only what a page names of the body's `page`", () => {
		expect(readPage({ url: "https://s.example/", referrer: "", returning: true, x: 1 })).toEqual({
			url: "https://s.example/",
			referrer: "",
			returning: true,
		});
		expect(readPage({ url: 5, returning: "yes" })).toBeUndefined();
		expect(readPage("https://s.example/")).toBeUndefined();
	});
});

describe("a flag naming a request property, written", () => {
	const problems = (predicate: Record<string, unknown>) =>
		checkConfig(
			{
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [{ ...release([]), targeting: { properties: [predicate] } }],
			},
			{ writing: true },
		).problems.map(({ attr, detail }) => ({ attr, detail }));

	it("is taken for each request property, compared as it can hold", () => {
		for (const name of Object.keys(REQUEST_PROPERTIES)) {
			expect(problems({ type: "person", key: `$request.${name}`, operator: "is_set" })).toEqual([]);
		}
		expect(
			problems({ type: "person", key: "$request.referrer_class", value: ["Search", "ai"] }),
		).toEqual([]);
		expect(
			problems({ type: "person", key: "$request.utm_campaign", operator: "regex", value: "^spr" }),
		).toEqual([]);
		expect(problems({ type: "person", key: "$request.bot", value: false })).toEqual([]);
	});

	it("is refused for a name no request property has", () => {
		expect(problems({ type: "person", key: "$request.city", value: "Paris" })).toEqual([
			{
				attr: "filters.rules[0].targeting.properties[0].key",
				detail: expect.stringContaining("Not a request property"),
			},
		]);
	});

	it("is refused for a value it never has, or an operator it cannot be compared by", () => {
		const at = "filters.rules[0].targeting.properties[0]";
		expect(problems({ type: "person", key: "$request.device", value: "phone" })).toEqual([
			{ attr: `${at}.value`, detail: expect.stringContaining("mobile") },
		]);
		expect(problems({ type: "person", key: "$request.is_eu", value: "yes" })).toEqual([
			{ attr: `${at}.value`, detail: "Must be true or false." },
		]);
		expect(problems({ type: "person", key: "$request.country", value: "Germany" })).toEqual([
			{ attr: `${at}.value`, detail: expect.stringContaining("two-letter") },
		]);
		expect(problems({ type: "person", key: "$request.path", operator: "gt", value: 3 })).toEqual([
			{ attr: `${at}.operator`, detail: expect.stringContaining("compared as text") },
		]);
		expect(
			problems({ type: "person", key: "$request.bot", operator: "icontains", value: "t" }),
		).toEqual([{ attr: `${at}.operator`, detail: expect.stringContaining("true or false") }]);
	});

	it("is refused as a group's property", () => {
		expect(
			problems({ type: "group", key: "$request.country", value: "DE", group_type_index: 0 }),
		).toEqual([
			{
				attr: "filters.rules[0].targeting.properties[0].type",
				detail: "A request property is read as a person property's.",
			},
		]);
	});

	it("is read as written where only read: the contract's check alone", () => {
		expect(
			checkConfig({
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [release([on("$request.city", "exact", "Paris")])],
			}).problems,
		).toEqual([]);
	});

	it("is refused in a cohort, which is of people", () => {
		const filters = {
			properties: {
				type: "AND",
				values: [{ type: "person", key: "$request.utm_source", value: "google" }],
			},
		};
		expect(checkCohortFilters(filters, true)).toEqual([
			{
				code: "invalid",
				attr: "filters.properties.values[0].key",
				detail: expect.stringContaining("no person's"),
			},
		]);
		expect(checkCohortFilters(filters, false)).toEqual([]);
	});
});
