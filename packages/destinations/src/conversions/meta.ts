/**
 * Meta's Conversions API, as its documentation read on 2026-11-18 says
 * ([using the API](https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api),
 * [server event](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/server-event),
 * [customer information](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/customer-information-parameters),
 * [dedupe](https://developers.facebook.com/docs/marketing-api/conversions-api/deduplicate-pixel-and-server-events)):
 *
 * - `POST https://graph.facebook.com/v27.0/{pixel}/events`, `data` up to
 *   1,000 events, with the customer's own token (a system user's, or one
 *   Events Manager makes): no App Review.
 * - Dedupe: the pixel's `eventID` and event name against `event_id` and
 *   `event_name`, within 48 hours.
 * - An invalid event errors the request "but valid events with an
 *   `event_id` are still accepted", naming no index; and any `event_time`
 *   over 7 days old fails the whole request. So a refused batch is halved
 *   to find its bad events (resending a stored one is a duplicate), and an
 *   event near 7 days is sent alone.
 * - `test_event_code` is not a dry run: the events reach Events Manager's
 *   Test Events.
 * - No consent field: not sending is the only control (`conversion.ts`).
 *   `data_processing_options` (`LDU`) is for US-state opt-outs, and a
 *   visitor whose browser says no (Global Privacy Control) is never sent.
 */

import type { Conversion } from "./conversion.ts";
import { meta as rules, sha256Hex } from "./normalize.ts";
import {
	type Built,
	isObject,
	names,
	type Platform,
	setting,
	transient,
	type Verdict,
} from "./platform.ts";

export const META_TEMPLATE_ID = "template-meta-conversions";
export const META_API_VERSION = "v27.0";

/** Meta's `action_source` values. */
export const META_ACTION_SOURCES = [
	"website",
	"app",
	"email",
	"phone_call",
	"chat",
	"physical_store",
	"system_generated",
	"business_messaging",
	"other",
] as const;

export interface MetaSettings {
	pixelId: string;
	accessToken: string;
	/** Plovent's event names to Meta's: `$conversion` is a `Purchase` unless said. */
	eventNames: Record<string, string>;
	/** A server's conversion, or any event without a page and browser: Meta's `website` needs both. */
	actionSource: (typeof META_ACTION_SOURCES)[number];
	phoneCountryCode?: string;
}

/** Meta's error codes for a token or permission refused (`OAuthException` and its kin). */
const AUTH_CODES = new Set([10, 102, 190, 200, 294]);
/** And for a rate limit. */
const LIMIT_CODES = new Set([4, 17, 32, 613, 80004]);

async function hashed(values: readonly (string | null)[]): Promise<string[]> {
	const kept = [...new Set(values.filter((one): one is string => one !== null))];
	return Promise.all(kept.map(sha256Hex));
}

/** Meta's standard events, which its reports and optimisation know by name. */
const META_STANDARD_EVENTS = [
	"AddPaymentInfo",
	"AddToCart",
	"AddToWishlist",
	"CompleteRegistration",
	"Contact",
	"CustomizeProduct",
	"Donate",
	"FindLocation",
	"InitiateCheckout",
	"Lead",
	"Purchase",
	"Schedule",
	"Search",
	"StartTrial",
	"SubmitApplication",
	"Subscribe",
	"ViewContent",
];
const STANDARD_BY_KEY = new Map(META_STANDARD_EVENTS.map((name) => [name.toLowerCase(), name]));

/**
 * The event name Meta is told: the destination's mapping; else `Purchase`
 * for a conversion; else Meta's standard event the name is, however it is
 * cased or spaced (`purchase`, `complete_registration`); else Plovent's own.
 */
export function metaEventName(event: string, mapping: Readonly<Record<string, string>>): string {
	const mapped = mapping[event];
	if (mapped !== undefined) return mapped;
	if (event === "$conversion") return "Purchase";
	const own = event.replace(/^\$/, "");
	return STANDARD_BY_KEY.get(own.toLowerCase().replace(/[\s_-]/g, "")) ?? own;
}

export const metaPlatform: Platform<MetaSettings> = {
	templateId: META_TEMPLATE_ID,
	name: "Meta",
	maxBatch: 1000,
	maxAgeMs: 7 * 86_400_000,
	check: "test_event",
	consentField: false,
	settings(inputs) {
		const pixelId = setting(inputs, "pixel_id");
		if (!pixelId || !/^\d+$/.test(pixelId))
			return "`pixel_id` is the dataset's (pixel's) id: digits";
		const accessToken = setting(inputs, "access_token");
		if (!accessToken) return "`access_token` is not set";
		const source = setting(inputs, "action_source") ?? "system_generated";
		if (!(META_ACTION_SOURCES as readonly string[]).includes(source))
			return `\`action_source\` is one of ${META_ACTION_SOURCES.join(", ")}`;
		const code = setting(inputs, "phone_country_code");
		return {
			pixelId,
			accessToken,
			eventNames: names(inputs, "event_names"),
			actionSource: source as MetaSettings["actionSource"],
			...(code ? { phoneCountryCode: code } : {}),
		};
	},
	async build(conversion: Conversion, settings): Promise<Built> {
		const country = conversion.country ? rules.country(conversion.country) : null;
		const user: Record<string, unknown> = {};
		const em = [...(await hashed(conversion.emails.map(rules.email))), ...conversion.emailHashes];
		if (em.length > 0) user.em = [...new Set(em)];
		const ph = await hashed(
			conversion.phones.map((one) => rules.phone(one, settings.phoneCountryCode)),
		);
		if (ph.length > 0) user.ph = ph;
		const one = async (key: string, value: string | null | undefined) => {
			if (value) user[key] = await sha256Hex(value);
		};
		await one("fn", conversion.firstName && rules.name(conversion.firstName));
		await one("ln", conversion.lastName && rules.name(conversion.lastName));
		await one("ct", conversion.city && rules.city(conversion.city));
		await one("st", conversion.state && rules.state(conversion.state));
		await one("zp", conversion.zip && rules.zip(conversion.zip, country ?? undefined));
		await one("country", country);
		if (conversion.identified) user.external_id = [await sha256Hex(conversion.distinctId)];
		if (conversion.ip) user.client_ip_address = conversion.ip;
		if (conversion.userAgent) user.client_user_agent = conversion.userAgent;
		if (conversion.clicks.fbc) user.fbc = conversion.clicks.fbc;
		if (conversion.clicks.fbp) user.fbp = conversion.clicks.fbp;
		const matchable = ["em", "ph", "external_id", "client_ip_address", "fbc", "fbp"].some(
			(key) => key in user,
		);
		if (!matchable)
			return {
				ok: false,
				reason:
					"it names no one Meta can match: no email, phone, identified person, click (fbclid) or browser address",
			};
		const name = metaEventName(conversion.event, settings.eventNames);
		// Meta's `website` needs the page and the browser; anything else goes as the destination says.
		const website =
			!conversion.server && conversion.url !== undefined && conversion.userAgent !== undefined;
		const custom: Record<string, unknown> = {};
		if (conversion.value !== undefined) custom.value = conversion.value;
		if (conversion.currency !== undefined) custom.currency = conversion.currency;
		if (name === "Purchase" && (custom.value === undefined || custom.currency === undefined))
			return {
				ok: false,
				reason: "Meta's Purchase needs a value and its currency (`revenue` and `currency`)",
			};
		return {
			ok: true,
			name,
			event: {
				event_name: name,
				event_time: Math.floor(conversion.time / 1000),
				event_id: conversion.dedupeKey,
				action_source: website ? "website" : settings.actionSource,
				...(website ? { event_source_url: conversion.url } : {}),
				user_data: user,
				...(Object.keys(custom).length > 0 ? { custom_data: custom } : {}),
			},
		};
	},
	async request(events, settings, deps) {
		return {
			url: `https://graph.facebook.com/${META_API_VERSION}/${settings.pixelId}/events`,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				data: events,
				access_token: settings.accessToken,
				...(deps.test?.testEventCode ? { test_event_code: deps.test.testEventCode } : {}),
			}),
		};
	},
	verdict(status, body, _size, error): Verdict {
		const failed = isObject(body) && isObject(body.error) ? body.error : null;
		const code = typeof failed?.code === "number" ? failed.code : null;
		const message = String(failed?.error_user_msg ?? failed?.message ?? "");
		if (status !== null && status >= 200 && status < 300 && !failed) {
			const warnings =
				isObject(body) && Array.isArray(body.messages) ? body.messages.map(String) : [];
			return { kind: "accepted", rejected: new Map(), warnings };
		}
		if (code !== null && LIMIT_CODES.has(code))
			return { kind: "retry", detail: `Meta's rate limit (${code}): sent again later` };
		// An object that does not exist or cannot be reached (code 100, subcode 33): the pixel's id, not an event.
		const unknownPixel = code === 100 && failed?.error_subcode === 33;
		if (status === 401 || status === 403 || unknownPixel || (code !== null && AUTH_CODES.has(code)))
			return {
				kind: "retry",
				detail: `Meta refused the access token or its permissions (${code ?? status}): ${message}`,
			};
		const passing = transient(status, error, "Meta");
		if (passing) return passing;
		return {
			kind: "invalid",
			rejected: new Map(),
			detail: `Meta: ${message || `status ${status}`}`,
		};
	},
};
