/**
 * What the conversions tests share: a stored event's globals, an RSA
 * service account key, and fake platform endpoints that answer as each
 * platform's documentation says it does, keeping what each would store.
 */

import type { InvocationGlobals } from "../types.ts";

export const NOW = Date.UTC(2026, 10, 18, 12);

let made = 0;

/** A stored event's globals: a browser purchase from a kept, identified visitor in the US (asked no consent) unless told. */
export function globalsOf(
	options: {
		uuid?: string;
		event?: string;
		distinctId?: string;
		at?: number;
		properties?: Record<string, unknown>;
		person?: Record<string, unknown>;
	} = {},
): InvocationGlobals {
	made++;
	const uuid = options.uuid ?? `0199a3c1-0000-7000-8000-${String(made).padStart(12, "0")}`;
	return {
		project: { id: "p", name: "Project", url: "https://plovent.example/project/p" },
		event: {
			uuid,
			event: options.event ?? "purchase",
			distinct_id: options.distinctId ?? "ada",
			properties: {
				$current_url: "https://shop.example/thanks",
				$raw_user_agent: "Mozilla/5.0 (Macintosh)",
				$ip: "203.0.113.7",
				$geoip_country_code: "US",
				$is_identified: true,
				email: "ada@example.com",
				revenue: 42,
				currency: "USD",
				...options.properties,
			},
			elements_chain: "",
			timestamp: new Date(options.at ?? NOW - 60_000).toISOString(),
			url: "",
		},
		...(options.person
			? { person: { id: "person", properties: options.person, name: "Ada", url: "" } }
			: {}),
	};
}

/** A server's conversion, as `POST /v0/conversions` stores it: its person, read, first seen in the US. */
export function serverConversion(
	eventId: string,
	more: Record<string, unknown> = {},
	person: Record<string, unknown> = { $initial_geoip_country_code: "US" },
) {
	return globalsOf({
		event: "$conversion",
		person,
		properties: {
			$current_url: undefined,
			$raw_user_agent: undefined,
			$ip: undefined,
			$geoip_country_code: undefined,
			$is_identified: undefined,
			$lib: "plovent-conversions",
			$conversion_event_id: eventId,
			$conversion_source: "stripe",
			$conversion_matched_by: "distinct_id",
			$process_person_profile: false,
			...more,
		},
	});
}

/** A service account's JSON key, made fresh: its PEM and the public key that checks it. */
export async function serviceAccount(): Promise<{
	json: string;
	publicKey: CryptoKey;
}> {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	const base64 = btoa(String.fromCharCode(...pkcs8));
	const pem = `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;
	return {
		json: JSON.stringify({
			type: "service_account",
			client_email: "plovent@ads-project.iam.gserviceaccount.com",
			private_key: pem,
			token_uri: "https://evil.example/token",
		}),
		publicKey: pair.publicKey,
	};
}

export interface Call {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown> | string;
}

/** A fetch that answers each URL with `answer`, keeping what it was asked. */
export function fakeFetch(
	answer: (
		call: Call,
	) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>,
) {
	const calls: Call[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const text = typeof init.body === "string" ? init.body : "";
		let body: Record<string, unknown> | string = text;
		try {
			body = JSON.parse(text) as Record<string, unknown>;
		} catch {
			// A form, as the token endpoint takes.
		}
		const call: Call = { url, headers: (init.headers ?? {}) as Record<string, string>, body };
		calls.push(call);
		const answered = await answer(call);
		return new Response(
			typeof answered.body === "string" ? answered.body : JSON.stringify(answered.body),
			{ status: answered.status },
		);
	};
	return { fetch, calls };
}

/** The events a call carried, by the field each platform names them. */
export const eventsOf = (call: Call): Record<string, unknown>[] => {
	const body = call.body as Record<string, unknown>;
	return (body.data ?? body.events ?? []) as Record<string, unknown>[];
};
