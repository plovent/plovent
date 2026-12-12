/**
 * Remote config's `consent` (API.md §5.46): whether a visitor is asked
 * before anything is stored on their device, by their country and the
 * project's settings; the same answer for everyone in a country, cached as
 * remote config is, and naming nothing of the visitor but their country.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import { CONSENT_COUNTRIES } from "@plovent/cookieless/portable";
import { definitionsOf, type FlagsPort, MemoryFlagStore } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_consent_config_test";
const ORIGIN = "https://ingest.example.test/posthog";
const NOW = Date.UTC(2026, 9, 14);

let projects = 0;

async function edgeWith(
	settings: Record<string, unknown> = {},
	destinations: Array<{ template_id: string; enabled: boolean; deleted?: boolean }> = [],
	experiments?: Record<string, { mode: "control" | "visit_days" | "visits"; control: string }>,
) {
	const flags = new MemoryFlagStore();
	await flags.changeProjectSettings(settings, NOW);
	for (const [index, fn] of destinations.entries())
		await flags.putHogFunction({
			id: `fn-${index}`,
			type: "destination",
			deleted: false,
			updated_at: NOW,
			...fn,
		});
	const project = `consent-${++projects}`;
	const port: FlagsPort = {
		definitions: async (now) => ({
			...(await definitionsOf(flags, project, now)),
			...(experiments ? { cookielessExperiments: experiments } : {}),
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	return (path: string, init: { country?: string; cf?: string; ip?: string; ua?: string } = {}) =>
		handleRequest(
			new Request(`${ORIGIN}${path}`, {
				headers: {
					origin: "https://www.shop.example",
					referer: "https://www.shop.example/pricing",
					"cf-connecting-ip": init.ip ?? "203.0.113.42",
					"user-agent": init.ua ?? "Mozilla/5.0 Firefox/131.0",
					...(init.country ? { "cf-ipcountry": init.country } : {}),
				},
				...(init.cf ? { cf: { country: init.cf } } : {}),
			}),
			{
				deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
				flags: () => port,
			},
		);
}

const consentOf = async (response: Response) =>
	withoutRule(((await response.json()) as { consent?: unknown }).consent);

/** What remote config says of the visitor, its rule, advertising, visit and counting aside (tests of their own read them). */
function withoutRule(consent: unknown): unknown {
	if (consent === null || typeof consent !== "object") return consent;
	const {
		rule: _rule,
		advertising: _advertising,
		advertising_partners: _partners,
		advertising_opt_out: _optOut,
		visit: _visit,
		count: _count,
		before_answer: _before,
		...rest
	} = consent as Record<string, unknown>;
	return rest;
}

const CONFIG = `/array/${TOKEN}/config`;

describe("remote config's consent", () => {
	it("carries the project's whole rule, the default list written out, by which a site's server decides", async () => {
		const ask = await edgeWith();
		const answer = await ask(CONFIG, { country: "US" });
		const { rule } = ((await answer.json()) as { consent: { rule: unknown } }).consent;
		expect(rule).toEqual({
			required: [...CONSENT_COUNTRIES],
			unknown_country: true,
			signal: "count",
			visit: ["GB", "FR", "NL", "CH"],
			hash: ["FR", "CH"],
			cookie: ["GB", "IT", "ES", "NL"],
			before_answer: "hash",
		});
		// A project that counts by country says so in its rule, for a site's own server to count by.
		const byCountry = await edgeWith({ consent_before_answer: "by_country" });
		const said = (
			(await (await byCountry(CONFIG, { country: "US" })).json()) as {
				consent: { rule: { before_answer: unknown } };
			}
		).consent;
		expect(said.rule.before_answer).toBe("by_country");
	});

	it("says everyone is counted by the hash before they answer, as PostHog's cookieless mode counts them, and that the project counts so", async () => {
		const ask = await edgeWith();
		// The lists a project counting by country reads do nothing here.
		const set = await edgeWith({
			consent_cookie_countries: ["DE"],
			consent_strict_countries: ["FR"],
			consent_strict_counting: "none",
		});
		for (const country of ["FR", "CH", "GB", "IT", "ES", "NL", "DE", "BE", "IE", "AT", "US"]) {
			for (const edge of [ask, set]) {
				const { consent } = (await (await edge(CONFIG, { country })).json()) as {
					consent: { count: unknown; before_answer: unknown };
				};
				expect(consent.count, country).toBe("hash");
				expect(consent.before_answer, country).toBe("hash");
			}
		}
	});

	it("says how the visitor is counted before they answer, by their country and the project's lists, where the project counts by country", async () => {
		const countOf = async (response: Response) =>
			((await response.json()) as { consent: { count: unknown } }).consent.count;
		const ask = await edgeWith({ consent_before_answer: "by_country" });
		expect(
			(
				(await (await ask(CONFIG, { country: "DE" })).json()) as {
					consent: { before_answer: unknown };
				}
			).consent.before_answer,
		).toBe("by_country");
		const expected: Record<string, string> = {
			FR: "hash",
			CH: "hash",
			GB: "cookie",
			IT: "cookie",
			ES: "cookie",
			NL: "cookie",
			DE: "pages",
			BE: "pages",
			IE: "pages",
			AT: "pages",
			US: "hash",
		};
		for (const [country, count] of Object.entries(expected)) {
			expect(await countOf(await ask(CONFIG, { country })), country).toBe(count);
		}
		const set = await edgeWith({
			consent_before_answer: "by_country",
			consent_cookie_countries: ["DE"],
			consent_strict_countries: [],
			consent_hash_countries: [],
		});
		expect(await countOf(await set(CONFIG, { country: "DE" }))).toBe("cookie");
		expect(await countOf(await set(CONFIG, { country: "FR" }))).toBe("pages");
		const { rule } = (
			(await (await set(CONFIG, { country: "FR" })).json()) as {
				consent: { rule: { hash: unknown; cookie: unknown } };
			}
		).consent;
		expect(rule).toMatchObject({ hash: [], cookie: ["DE"] });
	});

	it("says where a running experiment keeps a visitor's visit before they answer, for the banner's question", async () => {
		const visitOf = async (response: Response) =>
			((await response.json()) as { consent: { visit: unknown } }).consent.visit;
		const keeping = await edgeWith({}, [], { "7": { mode: "visits", control: "control" } });
		for (const country of ["GB", "FR", "NL", "CH"]) {
			expect(await visitOf(await keeping(CONFIG, { country })), country).toBe(true);
		}
		for (const country of ["DE", "IT", "ES", "US"]) {
			expect(await visitOf(await keeping(CONFIG, { country })), country).toBe(false);
		}
		// No experiment keeping visits, or a project keeping none: nothing said kept.
		const holding = await edgeWith({}, [], { "7": { mode: "control", control: "control" } });
		expect(await visitOf(await holding(CONFIG, { country: "GB" }))).toBe(false);
		const none = await edgeWith({ consent_visit_countries: [] }, [], {
			"7": { mode: "visits", control: "control" },
		});
		expect(await visitOf(await none(CONFIG, { country: "GB" }))).toBe(false);
	});

	it("says in its rule what a browser's privacy signal means where a visitor is asked, as the project set it", async () => {
		const ask = await edgeWith({ consent_privacy_signal: "refuse" });
		const answer = await ask(CONFIG, { country: "FR" });
		const { rule } = ((await answer.json()) as { consent: { rule: { signal: unknown } } }).consent;
		expect(rule.signal).toBe("refuse");
	});

	it("says whether the project sends conversions to ad platforms, and which, for the banner's question about advertising, and where that is an opt-out", async () => {
		const advertisingOf = async (response: Response) => {
			const { advertising, advertising_partners, advertising_opt_out } = (
				(await response.json()) as {
					consent: {
						advertising: unknown;
						advertising_partners: unknown;
						advertising_opt_out: unknown;
					};
				}
			).consent;
			return { advertising, advertising_partners, advertising_opt_out };
		};
		for (const country of ["DE", "CH"]) {
			expect(await advertisingOf(await (await edgeWith())(CONFIG, { country }))).toEqual({
				advertising: false,
				advertising_partners: [],
				advertising_opt_out: false,
			});
		}
		const ads = await edgeWith({}, [
			{ template_id: "template-meta-conversions", enabled: true },
			{ template_id: "template-google-conversions", enabled: true },
			// Off, or another kind of destination: none of the banner's business.
			{ template_id: "template-microsoft-conversions", enabled: false },
			{ template_id: "template-webhook", enabled: true },
		]);
		// The same everywhere: a visitor not asked is not asked about advertising either.
		for (const country of ["DE", "US", "GB"]) {
			expect(await advertisingOf(await ads(CONFIG, { country }))).toEqual({
				advertising: true,
				advertising_partners: ["Google Ads", "Meta"],
				advertising_opt_out: false,
			});
		}
		// Switzerland, where advertising is an opt-out: asked ticked.
		expect(await advertisingOf(await ads(CONFIG, { country: "CH" }))).toEqual({
			advertising: true,
			advertising_partners: ["Google Ads", "Meta"],
			advertising_opt_out: true,
		});
	});

	it("asks in the EU, the EEA, the UK and Switzerland by default, and not elsewhere", async () => {
		const ask = await edgeWith();
		for (const country of ["DE", "FR", "NO", "GB", "CH"]) {
			expect(await consentOf(await ask(CONFIG, { country }))).toEqual({ required: true, country });
		}
		for (const country of ["US", "BR", "JP"]) {
			expect(await consentOf(await ask(CONFIG, { country }))).toEqual({ required: false, country });
		}
	});

	it("asks a visitor whose country is unknown, unless the project says not to", async () => {
		expect(await consentOf(await (await edgeWith())(CONFIG))).toEqual({
			required: true,
			country: null,
		});
		expect(await consentOf(await (await edgeWith())(CONFIG, { country: "XX" }))).toEqual({
			required: true,
			country: null,
		});
		const relaxed = await edgeWith({ consent_required_unknown_country: false });
		expect(await consentOf(await relaxed(CONFIG, { country: "T1" }))).toEqual({
			required: false,
			country: null,
		});
	});

	it("follows the project's setting: everywhere, nowhere, or its own countries", async () => {
		expect(
			await consentOf(
				await (
					await edgeWith({ consent_required: true })
				)(CONFIG, { country: "US" }),
			),
		).toEqual({ required: true, country: "US" });
		expect(
			await consentOf(
				await (
					await edgeWith({ consent_required: false })
				)(CONFIG, { country: "DE" }),
			),
		).toEqual({ required: false, country: "DE" });
		const own = await edgeWith({ consent_required: ["BR", "CA"] });
		expect(await consentOf(await own(CONFIG, { country: "BR" }))).toEqual({
			required: true,
			country: "BR",
		});
		expect(await consentOf(await own(CONFIG, { country: "DE" }))).toEqual({
			required: false,
			country: "DE",
		});
	});

	it("reads Cloudflare's own country before the header", async () => {
		const ask = await edgeWith();
		const answer = await ask(CONFIG, { cf: "DE", country: "US" });
		expect(await consentOf(answer)).toEqual({ required: true, country: "DE" });
	});

	it("is the same for everyone in a country, names nothing else of them, and is cached by country", async () => {
		const ask = await edgeWith();
		const one = await ask(CONFIG, { country: "DE", ip: "203.0.113.42", ua: "Firefox/131.0" });
		const other = await ask(CONFIG, { country: "DE", ip: "198.51.100.7", ua: "Chrome/130.0" });
		const [oneBody, otherBody] = [await one.text(), await other.text()];
		expect(otherBody).toBe(oneBody);
		for (const fragment of ["203.0.113.42", "198.51.100.7", "Firefox", "Chrome"]) {
			expect(oneBody).not.toContain(fragment);
		}
		expect(one.headers.get("cache-control")).toBe("public, max-age=300");
		expect(one.headers.get("vary")).toContain("CF-IPCountry");
		const elsewhere = await (await ask(CONFIG, { country: "US" })).text();
		expect(elsewhere).not.toBe(oneBody);
	});

	it("is in config.js, and in /flags' config", async () => {
		const ask = await edgeWith();
		const script = await (await ask(`${CONFIG}.js`, { country: "DE" })).text();
		expect(script).toContain('"consent":{"required":true,"country":"DE","rule":{');
		const flags = await handleRequest(
			new Request(`${ORIGIN}/flags/?v=2&config=true`, {
				method: "POST",
				body: JSON.stringify({ token: TOKEN, distinct_id: "ada" }),
				headers: { "content-type": "application/json", "cf-ipcountry": "US" },
			}),
			{
				deps: {
					tenants: new StaticTenantResolver(TOKEN, "consent-flags"),
				} as unknown as IngestDeps,
			},
		);
		expect(withoutRule(((await flags.json()) as { consent?: unknown }).consent)).toEqual({
			required: false,
			country: "US",
		});
	});
});

describe("remote config where the project's settings cannot be read", () => {
	/** A deployment whose flags object, which keeps a project's settings, is away. */
	const away = (path: string, init: RequestInit = {}) =>
		handleRequest(new Request(`${ORIGIN}${path}`, { ...init, headers: { "cf-ipcountry": "US" } }), {
			deps: { tenants: new StaticTenantResolver(TOKEN, "consent-away") } as unknown as IngestDeps,
			flags: (): FlagsPort => ({
				definitions: async () => {
					throw new Error("the object is away");
				},
				person: async () => null,
				timezone: "UTC",
				geoip: {},
			}),
		});

	it("is answered 503 and kept by no cache, never the defaults: a project asking everywhere would ask no one in the US", async () => {
		for (const path of [CONFIG, `${CONFIG}.js`, `${CONFIG}?country=DE`]) {
			const answer = await away(path);
			expect(answer.status, path).toBe(503);
			expect(answer.headers.get("cache-control"), path).toBe("no-store");
			const body = await answer.text();
			expect(body).not.toContain("consent");
			expect(body).not.toContain("sessionRecording");
		}
		// Read, the same project's is cached as it was.
		const ask = await edgeWith({ consent_required: true });
		const read = await ask(CONFIG, { country: "US" });
		expect(read.status).toBe(200);
		expect(read.headers.get("cache-control")).toBe("public, max-age=300");
		expect(await consentOf(read)).toEqual({ required: true, country: "US" });
	});

	it("is not answered in /flags' config either, flags asked for or not", async () => {
		for (const disable_flags of [false, true]) {
			await expect(
				away("/flags/?v=2&config=true", {
					method: "POST",
					body: JSON.stringify({ token: TOKEN, distinct_id: "ada", disable_flags }),
				}),
			).rejects.toThrow("the object is away");
		}
	});
});

describe("`?country=`: a site's own server asking for its visitor", () => {
	it("beats Cloudflare's country and the header", async () => {
		const ask = await edgeWith();
		expect(await consentOf(await ask(`${CONFIG}?country=us`, { cf: "DE", country: "DE" }))).toEqual(
			{
				required: false,
				country: "US",
			},
		);
		expect(await consentOf(await ask(`${CONFIG}?country=FR`, { cf: "US", country: "US" }))).toEqual(
			{
				required: true,
				country: "FR",
			},
		);
	});

	it("is unknown when empty, XX or T1, and the project's unknown-country setting answers", async () => {
		const ask = await edgeWith();
		for (const value of ["", "XX", "t1", "%20"]) {
			expect(await consentOf(await ask(`${CONFIG}?country=${value}`, { cf: "US" })), value).toEqual(
				{
					required: true,
					country: null,
				},
			);
		}
		const relaxed = await edgeWith({ consent_required_unknown_country: false });
		expect(await consentOf(await relaxed(`${CONFIG}?country=XX`, { cf: "DE" }))).toEqual({
			required: false,
			country: null,
		});
	});

	it("refuses anything but two letters, 400", async () => {
		const ask = await edgeWith();
		for (const value of ["DEU", "D", "1A", "D-", "ü"]) {
			const answer = await ask(`${CONFIG}?country=${encodeURIComponent(value)}`);
			expect(answer.status, value).toBe(400);
			expect(await answer.text()).toContain("ISO 3166-1 alpha-2");
		}
		expect((await ask(`${CONFIG}.js?country=DEU`)).status).toBe(400);
	});

	it("answers what a request from that country is answered, in config.js too", async () => {
		const ask = await edgeWith();
		const named = await (
			await ask(`${CONFIG}?country=DE`, { cf: "US", ip: "198.51.100.7" })
		).text();
		const from = await (await ask(CONFIG, { cf: "DE" })).text();
		expect(named).toBe(from);
		const namedScript = await (await ask(`${CONFIG}.js?country=de`, { cf: "US" })).text();
		expect(namedScript).toBe(await (await ask(`${CONFIG}.js`, { cf: "DE" })).text());
	});

	it("is taken by `/flags` where it asks for config, and refused there too", async () => {
		const flags = (query: string) =>
			handleRequest(
				new Request(`${ORIGIN}/flags/?v=2${query}`, {
					method: "POST",
					body: JSON.stringify({ token: TOKEN, distinct_id: "ada" }),
					headers: { "content-type": "application/json", "cf-ipcountry": "US" },
				}),
				{
					deps: {
						tenants: new StaticTenantResolver(TOKEN, "consent-flags"),
					} as unknown as IngestDeps,
				},
			);
		const answer = await flags("&config=true&country=fr");
		expect(withoutRule(((await answer.json()) as { consent?: unknown }).consent)).toEqual({
			required: true,
			country: "FR",
		});
		expect((await flags("&config=true&country=FRA")).status).toBe(400);
		// Without config, there is no `consent` to answer, and the parameter is not read.
		expect((await flags("&country=FRA")).status).toBe(200);
	});
});
