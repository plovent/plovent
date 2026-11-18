/**
 * Microsoft Advertising's Conversions API (UET CAPI), as its documentation
 * read on 2026-11-18 (updated 2026-10-29) says
 * ([UET Conversions API](https://learn.microsoft.com/en-us/advertising/guides/uet-conversion-api-integration)):
 *
 * - `POST https://capi.uet.microsoft.com/v1/{tagId}/events`, a bearer UET
 *   tag token, at most 1,000 events, `eventTime` in seconds within the last
 *   90 days.
 * - Dedupe: `eventId` with `eventName`, as UET's `event_id` and action.
 * - **Consent**: `adStorageConsent`, `G` or `D`, which defaults to granted;
 *   so it is always sent, as the visitor's consent to advertising is
 *   (`conversion.ts`'s `consentOf`): `D` where it is denied, and then the
 *   event goes with its click id alone.
 * - Sent with `continueOnValidationError: true`, so a batch's valid events
 *   are processed and the invalid named by `index` (only the first ten
 *   errors and warnings are shown): those named are rejected, and where it
 *   took fewer than it named no fault in, the rest are sent once more. A
 *   400 that names indexes has the named rejected and the rest sent again;
 *   one that names none, halved. No validate-only mode: `test_conversion`
 *   checks with Plovent's own validation only.
 */

import type { Conversion } from "./conversion.ts";
import { microsoft as rules, sha256Hex } from "./normalize.ts";
import {
	type Built,
	isObject,
	names,
	type Platform,
	setting,
	transient,
	type Verdict,
} from "./platform.ts";

export const MICROSOFT_TEMPLATE_ID = "template-microsoft-conversions";

export interface MicrosoftSettings {
	tagId: string;
	token: string;
	/** Plovent's event names to the UET event action Microsoft's goals match: `$conversion` is `purchase` unless said. */
	eventNames: Record<string, string>;
	phoneCountryCode?: string;
}

/** Each validation detail an answer lists: its event's index, whether a warning, and what it says. */
function detailsOf(body: unknown): { index: number; warning: boolean; message: string }[] {
	const holder = isObject(body) && isObject(body.error) ? body.error : body;
	const list = isObject(holder) && Array.isArray(holder.details) ? holder.details : [];
	return list.flatMap((detail) =>
		isObject(detail) && typeof detail.index === "number"
			? [
					{
						index: detail.index,
						warning: detail.isWarning === true,
						message: `${String(detail.propertyName ?? "")}: ${String(detail.errorMessage ?? detail.errorCode ?? "")}`,
					},
				]
			: [],
	);
}

export const microsoftPlatform: Platform<MicrosoftSettings> = {
	templateId: MICROSOFT_TEMPLATE_ID,
	name: "Microsoft Advertising",
	maxBatch: 1000,
	maxAgeMs: 90 * 86_400_000,
	check: "local",
	consentField: true,
	settings(inputs) {
		const tagId = setting(inputs, "tag_id");
		if (!tagId || !/^\d+$/.test(tagId)) return "`tag_id` is the UET tag's id: digits";
		const token = setting(inputs, "api_token");
		if (!token) return "`api_token` is not set";
		const code = setting(inputs, "phone_country_code");
		return {
			tagId,
			token,
			eventNames: names(inputs, "event_names"),
			...(code ? { phoneCountryCode: code } : {}),
		};
	},
	async build(conversion: Conversion, settings): Promise<Built> {
		const user: Record<string, unknown> = {};
		const email = conversion.emails.map(rules.email).find((one) => one !== null);
		if (email) user.em = await sha256Hex(email);
		const phone = conversion.phones
			.map((one) => rules.phone(one, settings.phoneCountryCode))
			.find((one) => one !== null);
		if (phone) user.ph = await sha256Hex(phone);
		const click = conversion.clicks.msclkid ? rules.clickId(conversion.clicks.msclkid) : null;
		if (click) user.msclkid = click;
		if (conversion.identified) user.externalId = await sha256Hex(conversion.distinctId);
		if (conversion.ip) user.clientIpAddress = conversion.ip;
		if (conversion.userAgent) user.clientUserAgent = conversion.userAgent;
		if (!["em", "ph", "msclkid", "externalId"].some((key) => key in user))
			return {
				ok: false,
				reason:
					"it names no click (msclkid) and no one Microsoft can match (email, phone, identified person)",
			};
		const name =
			settings.eventNames[conversion.event] ??
			(conversion.event === "$conversion" ? "purchase" : conversion.event.replace(/^\$/, ""));
		const custom: Record<string, unknown> = {};
		if (conversion.value !== undefined) {
			if (conversion.currency === undefined)
				return { ok: false, reason: "its value has no currency" };
			custom.value = conversion.value;
			custom.currency = conversion.currency;
		}
		if (conversion.server) custom.transactionId = conversion.dedupeKey;
		return {
			ok: true,
			name,
			event: {
				eventType: "custom",
				eventId: conversion.dedupeKey,
				eventName: name,
				eventTime: Math.floor(conversion.time / 1000),
				...(!conversion.server && conversion.url ? { eventSourceUrl: conversion.url } : {}),
				adStorageConsent: conversion.adUserData === "granted" ? "G" : "D",
				userData: user,
				...(Object.keys(custom).length > 0 ? { customData: custom } : {}),
			},
		};
	},
	async request(events, settings) {
		return {
			url: `https://capi.uet.microsoft.com/v1/${settings.tagId}/events`,
			headers: { Authorization: `Bearer ${settings.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				data: events,
				continueOnValidationError: true,
				dataProvider: "plovent",
			}),
		};
	},
	verdict(status, body, size, error): Verdict {
		const details = detailsOf(body).filter((one) => one.index >= 0 && one.index < size);
		const rejected = new Map<number, string>();
		for (const one of details.filter((detail) => !detail.warning))
			rejected.set(
				one.index,
				`${rejected.has(one.index) ? `${rejected.get(one.index)}; ` : ""}${one.message}`,
			);
		if (status !== null && status >= 200 && status < 300) {
			const warnings = details
				.filter((one) => one.warning)
				.map((one) => `event ${one.index}: ${one.message}`);
			const received =
				isObject(body) && typeof body.eventsReceived === "number" ? body.eventsReceived : null;
			return {
				kind: "accepted",
				rejected,
				warnings,
				...(received !== null && received < size - rejected.size ? { resend: true as const } : {}),
			};
		}
		if (status === 401 || status === 403)
			return { kind: "retry", detail: `Microsoft refused the UET tag token (${status})` };
		const passing = transient(status, error, "Microsoft");
		if (passing) return passing;
		const message =
			isObject(body) && isObject(body.error)
				? String(body.error.message ?? "")
				: `status ${status}`;
		return { kind: "invalid", rejected, detail: `Microsoft: ${message}` };
	},
};
