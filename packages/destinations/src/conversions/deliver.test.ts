/**
 * Each platform's sender against a fake of its endpoint that answers as
 * the platform's documentation says it does: consent mapped before
 * anything is sent, dedupe keys, and a batch's failure read the
 * platform's way (Meta keeps a batch's valid events and names none, Google
 * and OpenAI fail the whole batch, Microsoft names indexes and skips the
 * invalid where asked to), so each bad event is isolated and each good one
 * stored once.
 */

import { AD_PARTNERS } from "@plovent/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { consentOf } from "./conversion.ts";
import { deliver, NEAR_LIMIT_MS } from "./deliver.ts";
import { forgetGoogleTokens, GOOGLE_TOKEN_URL } from "./google-auth.ts";
import { googlePlatform, type GoogleSettings } from "./google.ts";
import { metaPlatform, type MetaSettings } from "./meta.ts";
import { microsoftPlatform, type MicrosoftSettings } from "./microsoft.ts";
import { type OpenAISettings, openaiPlatform } from "./openai.ts";
import { sha256Hex } from "./normalize.ts";
import { CONVERSION_TEMPLATES } from "./templates.ts";
import {
	type Call,
	eventsOf,
	fakeFetch,
	globalsOf,
	NOW,
	serverConversion,
	serviceAccount,
} from "./platforms.fixture.ts";

const DAY = 86_400_000;
const now = () => NOW;

const META = metaPlatform.settings({
	pixel_id: "1234567890",
	access_token: "EAAB-token",
}) as MetaSettings;
const OPENAI = openaiPlatform.settings({ pixel_id: "px_1", api_key: "sk-conv" }) as OpenAISettings;
const MICROSOFT = microsoftPlatform.settings({
	tag_id: "343001",
	api_token: "uet-token",
}) as MicrosoftSettings;

/** Meta's endpoint: an invalid event (its id starts `bad`) errors the request, the valid ones still kept. */
function metaEndpoint() {
	const stored = new Map<string, number>();
	const fake = fakeFetch((call) => {
		const events = eventsOf(call);
		const tooOld = events.some((one) => (one.event_time as number) * 1000 < NOW - 7 * DAY);
		if (tooOld)
			return { status: 400, body: { error: { message: "event_time too old", code: 100 } } };
		for (const one of events) {
			const id = String(one.event_id);
			if (!id.startsWith("bad")) stored.set(id, (stored.get(id) ?? 0) + 1);
		}
		return events.some((one) => String(one.event_id).startsWith("bad"))
			? {
					status: 400,
					body: {
						error: { message: "Invalid parameter", code: 100, error_user_msg: "Bad user data" },
					},
				}
			: { status: 200, body: { events_received: events.length, fbtrace_id: "x" } };
	});
	return { ...fake, stored };
}

describe("consent, before anything is sent", () => {
	it("sends nothing of a visitor counted cookieless, nor an event that says no", async () => {
		const { fetch, calls } = metaEndpoint();
		const run = await deliver(
			metaPlatform,
			META,
			[
				globalsOf({ properties: { $cookieless_mode: true } }),
				globalsOf({ properties: { ad_consent: false } }),
				globalsOf({ properties: { ad_consent: "denied" } }),
				globalsOf(),
			],
			{ fetch, now },
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual(["skipped", "skipped", "skipped", "sent"]);
		expect(calls).toHaveLength(1);
		expect(eventsOf(calls[0] as Call)).toHaveLength(1);
	});

	it("tells Google each event's consent, user data granted and personalization as the destination says", async () => {
		const { json } = await serviceAccount();
		forgetGoogleTokens();
		const settings = googlePlatform.settings({
			service_account_key: json,
			customer_id: "123-456-7890",
			conversion_action_id: "987",
		}) as GoogleSettings;
		const fake = fakeFetch((call) =>
			call.url === GOOGLE_TOKEN_URL
				? { status: 200, body: { access_token: "ya29", expires_in: 3600 } }
				: { status: 200, body: { requestId: "r" } },
		);
		await deliver(googlePlatform, settings, [globalsOf({ properties: { gclid: "G1" } })], {
			fetch: fake.fetch,
			now,
		});
		const granted = googlePlatform.settings({
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "987",
			ad_personalization: "CONSENT_GRANTED",
		}) as GoogleSettings;
		await deliver(googlePlatform, granted, [globalsOf()], { fetch: fake.fetch, now });
		const sent = fake.calls
			.filter((call) => call.url !== GOOGLE_TOKEN_URL)
			.map((call) => eventsOf(call)[0]);
		expect(sent.map((one) => one?.consent)).toEqual([
			{ adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_DENIED" },
			{ adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_GRANTED" },
		]);
	});

	it("always tells Microsoft ad storage consent, which it would otherwise take as granted", async () => {
		const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { eventsReceived: 1 } }));
		await deliver(microsoftPlatform, MICROSOFT, [globalsOf()], { fetch, now });
		expect(eventsOf(calls[0] as Call)[0]?.adStorageConsent).toBe("G");
		expect((calls[0]?.body as Record<string, unknown> | undefined)?.continueOnValidationError).toBe(
			true,
		);
	});

	it("counts a yes to the site's prompt as no yes to advertising where consent is asked, unless told", async () => {
		const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { eventsReceived: 4 } }));
		const visitors = [
			// In Germany, where consent is asked: counted with cookies, so they said yes to measuring.
			globalsOf({
				properties: { $geoip_country_code: "DE", msclkid: "11111111111111111111111111111111" },
			}),
			// Nowhere known: asked, as the consent prompt asks where it does not know.
			globalsOf({
				properties: { $geoip_country_code: undefined, msclkid: "22222222222222222222222222222222" },
			}),
			// Their consent tool's yes to advertising, said on the event.
			globalsOf({
				properties: {
					$geoip_country_code: "FR",
					ad_consent: true,
					msclkid: "33333333333333333333333333333333",
				},
			}),
			// In the US: no consent asked.
			globalsOf({ properties: { msclkid: "44444444444444444444444444444444" } }),
			// A server's conversion, its person first seen in Germany.
			serverConversion(
				"order-9",
				{ email: "ada@example.com", msclkid: "55555555555555555555555555555555" },
				{
					$initial_geoip_country_code: "DE",
				},
			),
		];
		const microsoft = await deliver(microsoftPlatform, MICROSOFT, visitors, { fetch, now });
		// Where consent is asked and nothing says a yes to advertising, nothing goes, the click
		// included, to a platform with a consent field too; the others with consent granted.
		expect(microsoft.outcomes.map((one) => one.kind)).toEqual([
			"skipped",
			"skipped",
			"sent",
			"sent",
			"skipped",
		]);
		const sent = eventsOf(calls[0] as Call);
		expect(sent.map((one) => one.adStorageConsent)).toEqual(["G", "G"]);
		expect(sent[0]?.userData).toHaveProperty("em");
		// Meta, with no consent field, alike, and says why.
		const meta = metaEndpoint();
		const run = await deliver(metaPlatform, META, visitors, { fetch: meta.fetch, now });
		expect(run.outcomes.map((one) => one.kind)).toEqual([
			"skipped",
			"skipped",
			"sent",
			"sent",
			"skipped",
		]);
		expect(run.outcomes[0]).toMatchObject({
			reason: expect.stringContaining("in DE, where consent is asked"),
		});
		// The site's prompt asks about advertising too, its destination says: a yes there is one.
		const covered = await deliver(metaPlatform, META, visitors, {
			fetch: meta.fetch,
			now,
			adConsent: "covered_by_prompt",
		});
		expect(covered.outcomes.map((one) => one.kind)).toEqual([
			"sent",
			"sent",
			"sent",
			"sent",
			"sent",
		]);
	});

	it("sends Google nothing where consent is asked before a yes to advertising, and consent granted where it is given", async () => {
		const { json } = await serviceAccount();
		forgetGoogleTokens();
		const granted = googlePlatform.settings({
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "987",
			ad_personalization: "CONSENT_GRANTED",
		}) as GoogleSettings;
		const fake = fakeFetch((call) =>
			call.url === GOOGLE_TOKEN_URL
				? { status: 200, body: { access_token: "ya29", expires_in: 3600 } }
				: { status: 200, body: { requestId: "r" } },
		);
		const held = await deliver(
			googlePlatform,
			granted,
			[globalsOf({ properties: { $geoip_country_code: "IT", gclid: "G-it" } })],
			{ fetch: fake.fetch, now },
		);
		expect(held.outcomes.map((one) => one.kind)).toEqual(["skipped"]);
		expect(fake.calls.filter((call) => call.url !== GOOGLE_TOKEN_URL)).toEqual([]);
		await deliver(
			googlePlatform,
			granted,
			[globalsOf({ properties: { $geoip_country_code: "IT", gclid: "G-it", ad_consent: true } })],
			{ fetch: fake.fetch, now },
		);
		const [event] = eventsOf(fake.calls.find((call) => call.url !== GOOGLE_TOKEN_URL) as Call);
		expect(event?.consent).toEqual({
			adUserData: "CONSENT_GRANTED",
			adPersonalization: "CONSENT_GRANTED",
		});
	});

	it("takes the answer Plovent's own banner asked for, the browser library's `ad_consent`, over the country and the destination's setting", () => {
		const said = (country: string | undefined, answer: boolean) =>
			globalsOf({ properties: { $geoip_country_code: country, ad_consent: answer } });
		for (const mode of ["prompt_countries", "covered_by_prompt"] as const) {
			// A no to advertising is sent nowhere, wherever they are and whatever the destination says.
			expect(consentOf(said("DE", false), mode).send).toBe(false);
			expect(consentOf(said("US", false), mode).send).toBe(false);
			// A yes is ad user data granted, where consent is asked too.
			expect(consentOf(said("DE", true), mode)).toEqual({ send: true, adUserData: "granted" });
		}
	});

	it("sends from Switzerland, where advertising is an opt-out, unless the visitor refused it", () => {
		const from = (properties: Record<string, unknown>) =>
			globalsOf({ properties: { $geoip_country_code: "CH", ...properties } });
		// Counted with cookies, so they said yes to measuring; nothing says no to advertising.
		expect(consentOf(from({}))).toEqual({ send: true, adUserData: "granted" });
		// The banner's box, asked ticked there, unticked: a no.
		expect(consentOf(from({ ad_consent: false })).send).toBe(false);
		// Before a yes to measuring, or after the browser's own no: counted cookieless, never sent.
		expect(consentOf(from({ $cookieless_mode: true })).send).toBe(false);
		// The person's first country, for a server's conversion.
		expect(
			consentOf(
				globalsOf({
					properties: { $geoip_country_code: undefined },
					person: { $initial_geoip_country_code: "CH" },
				}),
			),
		).toEqual({ send: true, adUserData: "granted" });
		// Its neighbours ask consent to advertising.
		for (const country of ["DE", "FR", "IT", "AT", "LI"]) {
			expect(consentOf(globalsOf({ properties: { $geoip_country_code: country } })).send).toBe(
				false,
			);
		}
	});

	it("holds an event that says nothing of advertising to the visitor's last answer, kept on their person", () => {
		// A server's conversion for a customer who said no to advertising in their browser.
		for (const country of ["US", "CH", "DE"]) {
			const refused = serverConversion(
				"order-1",
				{},
				{ $initial_geoip_country_code: country, $ad_consent: false },
			);
			for (const mode of ["prompt_countries", "covered_by_prompt"] as const) {
				expect(consentOf(refused, mode), country).toEqual({
					send: false,
					reason: "the visitor's last answer about advertising, kept on their person, is a no",
				});
			}
			// And for one who said yes, where consent is asked too.
			const agreed = serverConversion(
				"order-2",
				{},
				{ $initial_geoip_country_code: country, $ad_consent: true },
			);
			expect(consentOf(agreed), country).toEqual({ send: true, adUserData: "granted" });
		}
		// Any other event of theirs that says none: another library's, a server's own capture.
		expect(
			consentOf(
				globalsOf({ properties: { $geoip_country_code: "US" }, person: { $ad_consent: false } }),
			).send,
		).toBe(false);
		// The event's own word stands over what is kept: the server's for its customer, either way.
		expect(
			consentOf(serverConversion("order-3", { ad_consent: true }, { $ad_consent: false })),
		).toEqual({ send: true, adUserData: "granted" });
		expect(
			consentOf(serverConversion("order-4", { ad_consent: false }, { $ad_consent: true })).send,
		).toBe(false);
		// What is no answer is none.
		expect(
			consentOf(
				serverConversion("order-5", {}, { $initial_geoip_country_code: "US", $ad_consent: "no" }),
			),
		).toEqual({ send: true, adUserData: "granted" });
	});

	it("holds a server's conversion with no answer wherever its visitor is asked: a refusal of everything never reaches the deployment", () => {
		const from = (country: string | undefined, more: Record<string, unknown> = {}) =>
			serverConversion("order-1", more, country ? { $initial_geoip_country_code: country } : {});
		// Where no one is asked, sent as before.
		expect(consentOf(from("US"))).toEqual({ send: true, adUserData: "granted" });
		// Switzerland: a browser's event there comes from a visitor who accepted, a server's may not.
		expect(consentOf(from("CH"))).toEqual({
			send: false,
			reason:
				"a server's conversion for a visitor in CH, where they are asked, and nothing says their answer about advertising (the conversion's `ad_consent`, or the last answer kept on their person)",
		});
		// A country only the project asks in, by its own list or everywhere.
		expect(consentOf(from("US"), "prompt_countries", true).send).toBe(false);
		expect(consentOf(from("BR"), "prompt_countries", ["BR", "DE"]).send).toBe(false);
		expect(consentOf(from("US"), "prompt_countries", ["BR", "DE"]).send).toBe(true);
		// A project that asks nowhere is still in the law's map.
		expect(consentOf(from("DE"), "prompt_countries", false).send).toBe(false);
		expect(consentOf(from("US"), "prompt_countries", false).send).toBe(true);
		expect(consentOf(from("US"), "prompt_countries", null).send).toBe(true);
		// The destination's own word that its prompt covers advertising still sends.
		expect(consentOf(from("CH"), "covered_by_prompt").send).toBe(true);
		expect(consentOf(from("US"), "covered_by_prompt", true).send).toBe(true);
		// A browser's event in a country only the project asks in: counted with cookies, so they
		// said yes to measuring, and their no to advertising would be on the event.
		expect(
			consentOf(globalsOf({ properties: { $geoip_country_code: "US" } }), "prompt_countries", true),
		).toEqual({ send: true, adUserData: "granted" });
	});

	it("names every ad platform it sends to, for the consent banner's question and the privacy notice", () => {
		for (const template of CONVERSION_TEMPLATES) expect(AD_PARTNERS[template.id]).toBeTruthy();
	});

	it("reads a visitor counted cookieless as ingest does: anything truthy", () => {
		for (const said of [true, "true", 1, "yes"])
			expect(consentOf(globalsOf({ properties: { $cookieless_mode: said } })).send).toBe(false);
		for (const said of [false, 0, "", null, undefined])
			expect(consentOf(globalsOf({ properties: { $cookieless_mode: said } })).send).toBe(true);
	});
});

describe("dedupe keys", () => {
	it("sends a browser event's uuid and a server conversion's own id as each platform's key", async () => {
		const browser = globalsOf({
			uuid: "0199a3c1-0000-7000-8000-00000000beef",
			properties: { gclid: "G" },
		});
		const server = serverConversion("order-77", {
			email: "ada@example.com",
			revenue: 9,
			currency: "EUR",
			gclid: "G",
		});
		const { json } = await serviceAccount();
		forgetGoogleTokens();
		const google = googlePlatform.settings({
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "1",
		}) as GoogleSettings;
		const fake = fakeFetch((call) =>
			call.url === GOOGLE_TOKEN_URL
				? { status: 200, body: { access_token: "ya29" } }
				: { status: 200, body: { eventsReceived: 2, events_received: 2 } },
		);
		const keys = async (
			platform: Parameters<typeof deliver>[0],
			settings: unknown,
			field: string,
		) => {
			fake.calls.length = 0;
			await deliver(platform, settings, [browser, server], { fetch: fake.fetch, now });
			const call = fake.calls.find((one) => one.url !== GOOGLE_TOKEN_URL) as Call;
			return eventsOf(call).map((one) => one[field]);
		};
		const expected = ["0199a3c1-0000-7000-8000-00000000beef", "order-77"];
		expect(await keys(metaPlatform, META, "event_id")).toEqual(expected);
		expect(await keys(googlePlatform, google, "transactionId")).toEqual(expected);
		expect(await keys(openaiPlatform, OPENAI, "id")).toEqual(expected);
		expect(await keys(microsoftPlatform, MICROSOFT, "eventId")).toEqual(expected);
	});
});

describe("what each platform is told", () => {
	it("builds Meta's event: website from a page, hashed user data, the click made `fbc`", async () => {
		const { fetch, calls } = metaEndpoint();
		await deliver(
			metaPlatform,
			META,
			[
				globalsOf({
					event: "$conversion",
					properties: { $session_entry_fbclid: "AbC", phone: "+1 650 555 1212" },
				}),
			],
			{ fetch, now },
		);
		const [event] = eventsOf(calls[0] as Call);
		const body = calls[0]?.body as Record<string, unknown>;
		expect(calls[0]?.url).toBe("https://graph.facebook.com/v27.0/1234567890/events");
		expect(body.access_token).toBe("EAAB-token");
		expect(body.test_event_code).toBeUndefined();
		expect(event).toMatchObject({
			event_name: "Purchase",
			event_time: Math.floor((NOW - 60_000) / 1000),
			action_source: "website",
			event_source_url: "https://shop.example/thanks",
			custom_data: { value: 42, currency: "USD" },
			user_data: {
				em: [await sha256Hex("ada@example.com")],
				ph: [await sha256Hex("16505551212")],
				external_id: [await sha256Hex("ada")],
				client_ip_address: "203.0.113.7",
				client_user_agent: "Mozilla/5.0 (Macintosh)",
				fbc: `fb.1.${NOW - 60_000}.AbC`,
			},
		});
	});

	it("sends a server's conversion to Meta as the destination's action source, its hashed email as it came", async () => {
		const { fetch, calls } = metaEndpoint();
		const hashed = await sha256Hex("bob@example.com");
		await deliver(
			metaPlatform,
			META,
			[
				serverConversion("o-1", {
					email: undefined,
					email_sha256: hashed.toUpperCase(),
					revenue: 5,
					currency: "USD",
				}),
			],
			{ fetch, now },
		);
		const [event] = eventsOf(calls[0] as Call);
		expect(event?.action_source).toBe("system_generated");
		expect(event?.event_source_url).toBeUndefined();
		expect((event?.user_data as Record<string, unknown> | undefined)?.em).toEqual([hashed]);
	});

	it("sends a server's conversion with the email hash it named and its person's own, identified where matched by email", async () => {
		const { fetch, calls } = metaEndpoint();
		const named = await sha256Hex("bob@work.example");
		await deliver(
			metaPlatform,
			META,
			[
				serverConversion(
					"o-2",
					{
						email: undefined,
						$conversion_email_sha256: named,
						$conversion_matched_by: "email",
						revenue: 5,
						currency: "USD",
					},
					// The person it matched, as ingest reads it for a server's conversion.
					{ email: "Bob@Home.example", $initial_fbclid: "fb-1", $initial_geoip_country_code: "US" },
				),
			],
			{ fetch, now },
		);
		const user = eventsOf(calls[0] as Call)[0]?.user_data as Record<string, unknown> | undefined;
		expect(user?.em).toEqual([await sha256Hex("bob@home.example"), named]);
		expect(user?.external_id).toEqual([await sha256Hex("ada")]);
		expect(String(user?.fbc)).toMatch(/^fb\.1\.\d+\.fb-1$/);
		// A page's capture saying the same is no server's: the conversions endpoint's marks are its own.
		const page = globalsOf({
			properties: { $conversion_email_sha256: named, email: undefined, $is_identified: false },
		});
		calls.length = 0;
		await deliver(metaPlatform, META, [page], { fetch, now });
		const told = eventsOf(calls[0] as Call)[0]?.user_data as Record<string, unknown> | undefined;
		expect(told?.em).toBeUndefined();
		expect(told?.external_id).toBeUndefined();
	});

	it("drops what a platform could never take, saying why", async () => {
		const { fetch, calls } = metaEndpoint();
		const run = await deliver(
			metaPlatform,
			META,
			[
				globalsOf({ at: NOW - 8 * DAY }),
				globalsOf({ properties: { revenue: undefined } }),
				globalsOf({
					event: "signed_up",
					distinctId: "anon",
					properties: {
						email: undefined,
						$ip: undefined,
						$is_identified: false,
						revenue: undefined,
					},
				}),
			],
			{ fetch, now },
		);
		expect(run.outcomes).toEqual([
			{ kind: "dropped", reason: "it is older than Meta takes (7 days)" },
			{
				kind: "dropped",
				reason: "Meta's Purchase needs a value and its currency (`revenue` and `currency`)",
			},
			{ kind: "dropped", reason: expect.stringContaining("names no one Meta can match") },
		]);
		expect(calls).toHaveLength(0);
	});

	it("tells OpenAI its event type, data shape and amount in minor units", async () => {
		const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
		await deliver(
			openaiPlatform,
			OPENAI,
			[
				globalsOf({ event: "$conversion", properties: { revenue: 42.5, currency: "JPY" } }),
				globalsOf({ event: "lead", properties: { revenue: 10 } }),
			],
			{ fetch, now },
		);
		const body = calls[0]?.body as Record<string, unknown>;
		expect(calls[0]?.url).toBe("https://bzr.openai.com/v1/events?pid=px_1");
		expect(calls[0]?.headers.Authorization).toBe("Bearer sk-conv");
		expect(body.integration_source).toBe("plovent");
		const [order, lead] = eventsOf(calls[0] as Call);
		expect(order).toMatchObject({
			type: "order_created",
			action_source: "web",
			source_url: "https://shop.example/thanks",
			opt_out: false,
			data: { type: "contents", amount: 43, currency: "JPY" },
		});
		expect(lead).toMatchObject({
			type: "custom",
			custom_event_name: "lead",
			data: { type: "custom", amount: 1000 },
		});
	});
});

describe("a batch's failure, Meta's way", () => {
	it("halves a refused batch until each bad event is alone, the good ones stored once each", async () => {
		const endpoint = metaEndpoint();
		const events = Array.from({ length: 8 }, (_, index) =>
			globalsOf({ uuid: index === 2 || index === 5 ? `bad-${index}` : `good-${index}` }),
		);
		const run = await deliver(metaPlatform, META, events, { fetch: endpoint.fetch, now });
		expect(run.outcomes.map((one) => one.kind)).toEqual([
			"sent",
			"sent",
			"rejected",
			"sent",
			"sent",
			"rejected",
			"sent",
			"sent",
		]);
		expect(run.outcomes[2]).toEqual({ kind: "rejected", reason: "Meta: Bad user data" });
		expect([...endpoint.stored.keys()].sort()).toEqual([
			"good-0",
			"good-1",
			"good-3",
			"good-4",
			"good-6",
			"good-7",
		]);
		// Resent while halving, each a duplicate Meta drops by its id.
		expect(Math.max(...endpoint.stored.values())).toBeGreaterThan(1);
	});

	it("sends an event near Meta's 7 days alone, so it cannot fail the others", async () => {
		const endpoint = metaEndpoint();
		const near = globalsOf({ uuid: "near", at: NOW - 7 * DAY + NEAR_LIMIT_MS / 2 });
		const run = await deliver(
			metaPlatform,
			META,
			[globalsOf({ uuid: "a" }), near, globalsOf({ uuid: "b" })],
			{
				fetch: endpoint.fetch,
				now,
			},
		);
		expect(endpoint.calls.map((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			["near"],
			["a", "b"],
		]);
		expect(run.outcomes.every((one) => one.kind === "sent")).toBe(true);
	});

	it("waits on a refused token, a rate limit and an outage, sending nothing as rejected", async () => {
		for (const answer of [
			{
				status: 400,
				body: {
					error: { message: "Invalid OAuth access token", type: "OAuthException", code: 190 },
				},
			},
			{
				status: 400,
				body: { error: { message: "Object does not exist", code: 100, error_subcode: 33 } },
			},
			{ status: 400, body: { error: { message: "Too many calls", code: 17 } } },
			{ status: 503, body: "" },
		]) {
			const { fetch } = fakeFetch(() => answer);
			const run = await deliver(metaPlatform, META, [globalsOf(), globalsOf()], { fetch, now });
			expect(run.outcomes.map((one) => one.kind)).toEqual(["retry", "retry"]);
		}
	});
});

describe("a batch's failure, Google's way", () => {
	beforeEach(() => forgetGoogleTokens());

	async function google(
		answer: (events: Record<string, unknown>[]) => { status: number; body: unknown },
	) {
		const { json } = await serviceAccount();
		const settings = googlePlatform.settings({
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "55",
		}) as GoogleSettings;
		const fake = fakeFetch((call) =>
			call.url === GOOGLE_TOKEN_URL
				? { status: 200, body: { access_token: "ya29", expires_in: 3600 } }
				: answer(eventsOf(call)),
		);
		return { settings, ...fake };
	}

	it("rejects the events a refusal names and sends the rest again, once", async () => {
		const { settings, fetch, calls } = await google((events) => {
			const bad = events.flatMap((one, index) =>
				String(one.transactionId).startsWith("bad") ? [index] : [],
			);
			return bad.length === 0
				? { status: 200, body: { requestId: "ok" } }
				: {
						status: 400,
						body: {
							error: {
								code: 400,
								status: "INVALID_ARGUMENT",
								message: "Request contains an invalid argument.",
								details: [
									{
										"@type": "type.googleapis.com/google.rpc.BadRequest",
										fieldViolations: bad.map((index) => ({
											field: `events[${index}].adIdentifiers.gclid`,
											description: "Invalid gclid.",
										})),
									},
								],
							},
						},
					};
		});
		const run = await deliver(
			googlePlatform,
			settings,
			["ok-1", "bad-2", "ok-3"].map((uuid) => globalsOf({ uuid, properties: { gclid: "G" } })),
			{ fetch, now },
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual(["sent", "rejected", "sent"]);
		expect(run.outcomes[1]).toEqual({
			kind: "rejected",
			reason: "Google: Invalid gclid. (events[1].adIdentifiers.gclid)",
		});
		const ingests = calls.filter((call) => call.url !== GOOGLE_TOKEN_URL);
		expect(ingests.map((call) => eventsOf(call).map((one) => one.transactionId))).toEqual([
			["ok-1", "bad-2", "ok-3"],
			["ok-1", "ok-3"],
		]);
		// One token for both requests, asked of Google's own endpoint, never the key's `token_uri`.
		expect(calls.filter((call) => call.url === GOOGLE_TOKEN_URL)).toHaveLength(1);
		expect(calls.some((call) => call.url.includes("evil"))).toBe(false);
		expect(ingests[0]?.headers.Authorization).toBe("Bearer ya29");
		expect((ingests[0]?.body as Record<string, unknown> | undefined)?.destinations).toEqual([
			{
				operatingAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" },
				productDestinationId: "55",
			},
		]);
	});

	it("halves a batch whose refusal names no event", async () => {
		const { settings, fetch } = await google((events) =>
			events.some((one) => String(one.transactionId).startsWith("bad"))
				? {
						status: 400,
						body: { error: { code: 400, message: "invalid", status: "INVALID_ARGUMENT" } },
					}
				: { status: 200, body: {} },
		);
		const run = await deliver(
			googlePlatform,
			settings,
			["a", "b", "bad-c", "d", "e"].map((uuid) => globalsOf({ uuid, properties: { gclid: "G" } })),
			{ fetch, now },
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual([
			"sent",
			"sent",
			"rejected",
			"sent",
			"sent",
		]);
	});

	it("waits where Google refuses the service account", async () => {
		const { json } = await serviceAccount();
		const settings = googlePlatform.settings({
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "55",
		}) as GoogleSettings;
		const { fetch, calls } = fakeFetch(() => ({
			status: 400,
			body: { error: "invalid_grant", error_description: "Invalid JWT" },
		}));
		const run = await deliver(
			googlePlatform,
			settings,
			[globalsOf({ properties: { gclid: "G" } })],
			{ fetch, now },
		);
		expect(run.outcomes).toEqual([
			{ kind: "retry", reason: "Google refused the service account (400): Invalid JWT" },
		]);
		expect(calls).toHaveLength(1);
	});
});

describe("a batch's failure, OpenAI's way", () => {
	it("halves a batch that fails whole", async () => {
		const { fetch, calls } = fakeFetch((call) =>
			eventsOf(call).some((one) => String(one.id).startsWith("bad"))
				? { status: 400, body: { error: { message: "invalid event" } } }
				: { status: 200, body: {} },
		);
		const run = await deliver(
			openaiPlatform,
			OPENAI,
			["a", "bad-b", "c", "d"].map((uuid) => globalsOf({ uuid })),
			{ fetch, now },
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual(["sent", "rejected", "sent", "sent"]);
		expect(calls.map((call) => eventsOf(call).length)).toEqual([4, 2, 1, 1, 2]);
	});

	it("drops an event further ahead than ten minutes", async () => {
		const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
		const run = await deliver(openaiPlatform, OPENAI, [globalsOf({ at: NOW + 11 * 60_000 })], {
			fetch,
			now,
		});
		expect(run.outcomes[0]?.kind).toBe("dropped");
		expect(calls).toHaveLength(0);
	});
});

describe("a batch's failure, Microsoft's way", () => {
	it("rejects the indexes a 200 names, keeps its warnings, and sends again what it took too few of", async () => {
		let first = true;
		const { fetch, calls } = fakeFetch((call) => {
			const events = eventsOf(call);
			if (!first) return { status: 200, body: { eventsReceived: events.length } };
			first = false;
			return {
				status: 200,
				body: {
					eventsReceived: 1,
					error: {
						code: "ValidationError",
						details: [
							{
								index: 1,
								propertyName: "data[1].eventTime",
								errorMessage: "'eventTime' must be valid.",
								errorCode: "InvalidEventTime",
								isWarning: false,
							},
							{
								index: 0,
								propertyName: "data[0].referrerUrl",
								errorMessage: "'referrerUrl' must be a valid URL.",
								errorCode: "InvalidUrl",
								isWarning: true,
							},
						],
					},
				},
			};
		});
		const run = await deliver(
			microsoftPlatform,
			MICROSOFT,
			[globalsOf({ uuid: "a" }), globalsOf({ uuid: "b" }), globalsOf({ uuid: "c" })],
			{
				fetch,
				now,
			},
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual(["sent", "rejected", "sent"]);
		expect(run.outcomes[1]).toEqual({
			kind: "rejected",
			reason: "data[1].eventTime: 'eventTime' must be valid.",
		});
		expect(calls.map((call) => eventsOf(call).map((one) => one.eventId))).toEqual([
			["a", "b", "c"],
			["a", "c"],
		]);
	});

	it("rejects what a 400 names and sends the rest once more; one naming none, halved", async () => {
		const { fetch, calls } = fakeFetch((call) => {
			const events = eventsOf(call);
			const bad = events.flatMap((one, index) =>
				String(one.eventId).startsWith("bad") ? [index] : [],
			);
			if (bad.length === 0) return { status: 200, body: { eventsReceived: events.length } };
			return {
				status: 400,
				body: {
					error: {
						code: "ValidationError",
						details: bad.map((index) => ({
							index,
							propertyName: `data[${index}].eventType`,
							errorMessage: "bad",
							isWarning: false,
						})),
					},
				},
			};
		});
		const run = await deliver(
			microsoftPlatform,
			MICROSOFT,
			[globalsOf({ uuid: "bad-a" }), globalsOf({ uuid: "b" })],
			{ fetch, now },
		);
		expect(run.outcomes.map((one) => one.kind)).toEqual(["rejected", "sent"]);
		expect(calls).toHaveLength(2);
	});

	it("waits on a refused token", async () => {
		const { fetch } = fakeFetch(() => ({ status: 401, body: { error: { code: "Unauthorized" } } }));
		const run = await deliver(microsoftPlatform, MICROSOFT, [globalsOf()], { fetch, now });
		expect(run.outcomes[0]?.kind).toBe("retry");
	});
});
