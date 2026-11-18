/**
 * Google Ads conversions through Google's Data Manager API, which new
 * offline conversion and enhanced-conversions-for-leads implementations
 * must use since 2026-06-15, as its documentation read on 2026-11-18 says
 * ([`events.ingest`](https://developers.google.com/data-manager/api/reference/rest/v1/events/ingest),
 * [offline send](https://developers.google.com/data-manager/api/devguides/events/google-ads/offline/send-events),
 * [formatting](https://developers.google.com/data-manager/api/devguides/concepts/formatting),
 * [consent](https://developers.google.com/data-manager/api/reference/rest/v1/Consent)):
 *
 * - `POST https://datamanager.googleapis.com/v1/events:ingest`, at most
 *   2,000 events, a `GOOGLE_ADS` operating account and the conversion
 *   action (`productDestinationId`, an "Import from clicks" action), with
 *   the customer's own service account (`google-auth.ts`).
 * - Each event: `transactionId` (the dedupe key: the first counts, later
 *   ones are adjustments), `eventTimestamp`, `conversionValue` and
 *   `currency`, `eventSource`, one click id of `gclid`, `gbraid`, `wbraid`,
 *   and `userData` hashed as `normalize.ts`' Google rules say, `HEX`.
 * - **Consent per event, always**, as the visitor's is (`conversion.ts`'s
 *   `consentOf`): `adUserData` granted or denied, and `adPersonalization` as
 *   the destination says (denied unless it says granted, since Plovent's
 *   consent prompt asks about measuring the site), denied wherever ad user
 *   data is. Denied, the event goes with its click id and no `userData`.
 * - Fast-fail: "if any event fails validation, the entire request fails";
 *   a refusal that names `events[N]` has those rejected and the rest sent
 *   again, else the batch is halved. `validateOnly` checks without
 *   ingesting: `test_conversion`'s true dry run.
 */

import { type Conversion } from "./conversion.ts";
import { googleAccessToken, type ServiceAccountKey, serviceAccountKeyOf } from "./google-auth.ts";
import { google as rules, sha256Hex } from "./normalize.ts";
import {
	type Built,
	indexesIn,
	isObject,
	type Platform,
	setting,
	transient,
	type Verdict,
} from "./platform.ts";

export const GOOGLE_TEMPLATE_ID = "template-google-conversions";
export const DATA_MANAGER_URL = "https://datamanager.googleapis.com/v1/events:ingest";

export type GoogleConsent = "CONSENT_GRANTED" | "CONSENT_DENIED";

export interface GoogleSettings {
	key: ServiceAccountKey;
	customerId: string;
	loginCustomerId?: string;
	conversionActionId: string;
	adPersonalization: GoogleConsent;
	phoneCountryCode?: string;
}

/** A Google Ads customer id as Google writes it in requests: its ten digits, no dashes. */
const customerIdOf = (value: string | undefined) => value?.replace(/-/g, "");

export const googlePlatform: Platform<GoogleSettings> = {
	templateId: GOOGLE_TEMPLATE_ID,
	name: "Google Ads",
	maxBatch: 2000,
	check: "validate_only",
	consentField: true,
	settings(inputs) {
		const key = serviceAccountKeyOf(inputs.service_account_key);
		if (typeof key === "string") return key;
		const customerId = customerIdOf(setting(inputs, "customer_id"));
		if (!customerId || !/^\d{10}$/.test(customerId))
			return "`customer_id` is the Google Ads account's id: ten digits, `123-456-7890`";
		const login = customerIdOf(setting(inputs, "login_customer_id"));
		if (login !== undefined && !/^\d{10}$/.test(login))
			return "`login_customer_id` is the manager account's id: ten digits";
		const conversionActionId = setting(inputs, "conversion_action_id");
		if (!conversionActionId || !/^\d+$/.test(conversionActionId))
			return "`conversion_action_id` is the conversion action's id: digits";
		const personalization = setting(inputs, "ad_personalization") ?? "CONSENT_DENIED";
		if (personalization !== "CONSENT_GRANTED" && personalization !== "CONSENT_DENIED")
			return "`ad_personalization` is `CONSENT_GRANTED` or `CONSENT_DENIED`";
		const code = setting(inputs, "phone_country_code");
		return {
			key,
			customerId,
			...(login ? { loginCustomerId: login } : {}),
			conversionActionId,
			adPersonalization: personalization,
			...(code ? { phoneCountryCode: code } : {}),
		};
	},
	async build(conversion: Conversion, settings): Promise<Built> {
		const identifiers: Record<string, unknown>[] = [];
		const emails = new Set(
			conversion.emails.map(rules.email).filter((one): one is string => one !== null),
		);
		for (const email of emails) identifiers.push({ emailAddress: await sha256Hex(email) });
		const phones = new Set(
			conversion.phones
				.map((one) => rules.phone(one, settings.phoneCountryCode))
				.filter((one): one is string => one !== null),
		);
		for (const phone of phones) identifiers.push({ phoneNumber: await sha256Hex(phone) });
		const given = conversion.firstName ? rules.name(conversion.firstName) : null;
		const family = conversion.lastName ? rules.name(conversion.lastName) : null;
		const region = conversion.country ? rules.region(conversion.country) : null;
		const postal = conversion.zip ? rules.postal(conversion.zip) : null;
		// An address is all four, or none.
		if (given && family && region && postal)
			identifiers.push({
				address: {
					givenName: await sha256Hex(given),
					familyName: await sha256Hex(family),
					regionCode: region,
					postalCode: postal,
				},
			});
		const { gclid, gbraid, wbraid } = conversion.clicks;
		// One click id: the most precise the visit has.
		const click = gclid ? { gclid } : gbraid ? { gbraid } : wbraid ? { wbraid } : null;
		if (!click && identifiers.length === 0)
			return {
				ok: false,
				reason:
					"it names no click (gclid, gbraid, wbraid) and no one Google can match (email, phone, address)",
			};
		if (conversion.value !== undefined && conversion.currency === undefined)
			return { ok: false, reason: "its value has no currency" };
		return {
			ok: true,
			name: settings.conversionActionId,
			event: {
				transactionId: conversion.dedupeKey,
				eventTimestamp: new Date(conversion.time).toISOString(),
				eventSource: conversion.server ? "OTHER" : "WEB",
				...(click ? { adIdentifiers: click } : {}),
				...(identifiers.length > 0
					? { userData: { userIdentifiers: identifiers.slice(0, 10) } }
					: {}),
				...(conversion.value !== undefined
					? { conversionValue: conversion.value, currency: conversion.currency }
					: {}),
				consent:
					conversion.adUserData === "granted"
						? { adUserData: "CONSENT_GRANTED", adPersonalization: settings.adPersonalization }
						: { adUserData: "CONSENT_DENIED", adPersonalization: "CONSENT_DENIED" },
			},
		};
	},
	async request(events, settings, deps) {
		const token = await googleAccessToken(settings.key, deps);
		if ("error" in token) return { retry: token.error };
		const account = (id: string) => ({ accountType: "GOOGLE_ADS", accountId: id });
		return {
			url: DATA_MANAGER_URL,
			headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				destinations: [
					{
						operatingAccount: account(settings.customerId),
						...(settings.loginCustomerId
							? { loginAccount: account(settings.loginCustomerId) }
							: {}),
						productDestinationId: settings.conversionActionId,
					},
				],
				encoding: "HEX",
				events,
				...(deps.test?.validateOnly ? { validateOnly: true } : {}),
			}),
		};
	},
	verdict(status, body, size, error): Verdict {
		if (status !== null && status >= 200 && status < 300) {
			const warnings =
				isObject(body) && Array.isArray(body.fieldWarnings)
					? body.fieldWarnings.map((one) => JSON.stringify(one))
					: [];
			return { kind: "accepted", rejected: new Map(), warnings };
		}
		const failed = isObject(body) && isObject(body.error) ? body.error : null;
		const message = String(failed?.message ?? "");
		if (status === 401 || status === 403 || status === 404)
			return {
				kind: "retry",
				detail: `Google refused the account or its access (${status}): ${message}`,
			};
		const passing = transient(status, error, "Google");
		if (passing) return passing;
		// A bad request's field violations name the event by its index, where they do.
		const rejected = new Map<number, string>();
		const violations = Array.isArray(failed?.details)
			? failed.details.flatMap((detail) =>
					isObject(detail) && Array.isArray(detail.fieldViolations) ? detail.fieldViolations : [],
				)
			: [];
		for (const violation of violations) {
			if (!isObject(violation)) continue;
			const field = String(violation.field ?? "");
			for (const index of indexesIn(field, "events", size))
				rejected.set(index, `Google: ${String(violation.description ?? message)} (${field})`);
		}
		return { kind: "invalid", rejected, detail: `Google: ${message || `status ${status}`}` };
	},
};
