/**
 * OpenAI's Conversions API for ads in ChatGPT, as its documentation read
 * on 2026-11-18 says ([Conversions API](https://developers.openai.com/ads/conversions-api.md),
 * [supported events](https://developers.openai.com/ads/supported-events.md)):
 *
 * - `POST https://bzr.openai.com/v1/events?pid=<pixel>`, a bearer
 *   Conversions API key from Ads Manager, at most 1,000 events,
 *   `integration_source` naming the sender on every request.
 * - Each event: `id` (deduped with the pixel and the event's type, the
 *   first kept), `type` from OpenAI's list, `timestamp_ms` within the last
 *   7 days and at most 10 minutes ahead, `data` whose `type` the event's
 *   requires, `amount` in the currency's minor unit; `user` hashed by
 *   OpenAI's rules, at most three values a field.
 * - "If one event in the batch fails, the full batch fails", naming none
 *   the documentation shows: halved. `validate_only` checks without saving:
 *   `test_conversion`'s true dry run.
 * - No consent field: `opt_out` and not sending; nothing without a yes is
 *   sent (`conversion.ts`), so every event sent is `opt_out: false`.
 */

import { type Conversion, minorUnits } from "./conversion.ts";
import { openai as rules, sha256Hex } from "./normalize.ts";
import {
	type Built,
	indexesIn,
	names,
	type Platform,
	setting,
	transient,
	type Verdict,
} from "./platform.ts";

export const OPENAI_TEMPLATE_ID = "template-openai-conversions";
export const OPENAI_EVENTS_URL = "https://bzr.openai.com/v1/events";

/** OpenAI's event types and the `data.type` each requires. */
export const OPENAI_EVENT_TYPES: Readonly<Record<string, string>> = {
	appointment_scheduled: "customer_action",
	checkout_started: "contents",
	contents_viewed: "contents",
	custom: "custom",
	items_added: "contents",
	lead_created: "customer_action",
	order_created: "contents",
	page_viewed: "contents",
	registration_completed: "customer_action",
	subscription_created: "plan_enrollment",
	trial_started: "plan_enrollment",
};

export interface OpenAISettings {
	pixelId: string;
	apiKey: string;
	/** Plovent's event names to OpenAI's types: `$conversion` is an `order_created` unless said; another is `custom`. */
	eventTypes: Record<string, string>;
	phoneCountryCode?: string;
}

const three = (values: readonly string[]) => [...new Set(values)].slice(0, 3);

export const openaiPlatform: Platform<OpenAISettings> = {
	templateId: OPENAI_TEMPLATE_ID,
	name: "OpenAI",
	maxBatch: 1000,
	maxAgeMs: 7 * 86_400_000,
	maxAheadMs: 10 * 60_000,
	check: "validate_only",
	consentField: false,
	settings(inputs) {
		const pixelId = setting(inputs, "pixel_id");
		if (!pixelId) return "`pixel_id` is not set";
		const apiKey = setting(inputs, "api_key");
		if (!apiKey) return "`api_key` is not set";
		const eventTypes = names(inputs, "event_types");
		const unknown = Object.values(eventTypes).filter((one) => !(one in OPENAI_EVENT_TYPES));
		if (unknown.length > 0)
			return `\`event_types\` names OpenAI's types: ${Object.keys(OPENAI_EVENT_TYPES).join(", ")}`;
		const code = setting(inputs, "phone_country_code");
		return { pixelId, apiKey, eventTypes, ...(code ? { phoneCountryCode: code } : {}) };
	},
	async build(conversion: Conversion, settings): Promise<Built> {
		const type =
			settings.eventTypes[conversion.event] ??
			(conversion.event === "$conversion" ? "order_created" : "custom");
		const dataType = OPENAI_EVENT_TYPES[type] ?? "custom";
		const user: Record<string, unknown> = {};
		const hashedAll = async (values: readonly (string | null)[]) =>
			three(
				await Promise.all(
					[...new Set(values.filter((one): one is string => one !== null))].map(sha256Hex),
				),
			);
		const emails = three([
			...(await hashedAll(conversion.emails.map(rules.email))),
			...conversion.emailHashes,
		]);
		if (emails.length > 0) user.emails_sha256 = emails;
		const phones = await hashedAll(
			conversion.phones.map((one) => rules.phone(one, settings.phoneCountryCode)),
		);
		if (phones.length > 0) user.phone_numbers_sha256 = phones;
		const first = await hashedAll([conversion.firstName ? rules.name(conversion.firstName) : null]);
		if (first.length > 0) user.first_names_sha256 = first;
		const last = await hashedAll([conversion.lastName ? rules.name(conversion.lastName) : null]);
		if (last.length > 0) user.last_names_sha256 = last;
		if (conversion.identified)
			user.external_ids_sha256 = [await sha256Hex(conversion.distinctId.trim())];
		if (conversion.country) user.countries = [conversion.country.toUpperCase()];
		if (conversion.ip) user.ip_address = conversion.ip;
		if (conversion.userAgent) user.user_agent = conversion.userAgent;
		if (conversion.clicks.obref) user.obref = conversion.clicks.obref;
		const oppref = conversion.clicks.oppref;
		if (!oppref && Object.keys(user).every((key) => key === "countries" || key === "user_agent"))
			return {
				ok: false,
				reason:
					"it names no click (oppref) and no one OpenAI can match (email, phone, person, address)",
			};
		const data: Record<string, unknown> = { type: dataType };
		if (conversion.value !== undefined && dataType !== "customer_action") {
			if (conversion.currency === undefined)
				return { ok: false, reason: "its value has no currency" };
			data.amount = minorUnits(conversion.value, conversion.currency);
			data.currency = conversion.currency;
		}
		const web = !conversion.server && conversion.url !== undefined;
		return {
			ok: true,
			name: type,
			event: {
				id: conversion.dedupeKey,
				type,
				...(type === "custom"
					? { custom_event_name: conversion.event.replace(/^\$/, "").slice(0, 64) }
					: {}),
				timestamp_ms: conversion.time,
				...(oppref ? { oppref } : {}),
				action_source: web ? "web" : "offline",
				...(web ? { source_url: conversion.url } : {}),
				...(Object.keys(user).length > 0 ? { user } : {}),
				opt_out: false,
				data,
			},
		};
	},
	async request(events, settings, deps) {
		return {
			url: `${OPENAI_EVENTS_URL}?pid=${encodeURIComponent(settings.pixelId)}`,
			headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				...(deps.test?.validateOnly ? { validate_only: true } : {}),
				integration_source: "plovent",
				events,
			}),
		};
	},
	verdict(status, body, size, error): Verdict {
		if (status !== null && status >= 200 && status < 300)
			return { kind: "accepted", rejected: new Map(), warnings: [] };
		const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
		if (status === 401 || status === 403 || status === 404)
			return {
				kind: "retry",
				detail: `OpenAI refused the key or pixel (${status}): ${text.slice(0, 300)}`,
			};
		const passing = transient(status, error, "OpenAI");
		if (passing) return passing;
		const rejected = new Map<number, string>();
		for (const index of indexesIn(text, "events", size))
			rejected.set(index, `OpenAI: ${text.slice(0, 300)}`);
		return {
			kind: "invalid",
			rejected,
			detail: `OpenAI: ${text.slice(0, 300) || `status ${status}`}`,
		};
	},
};
