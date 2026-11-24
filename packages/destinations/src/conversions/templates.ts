/**
 * The templates a conversions destination is made from: one for each ad
 * platform, Plovent's own (PostHog's Meta and Google destinations are
 * Segment's action destinations, or Hog sending one event a request).
 * Each is `native`: the destinations queue's consumer sends its events in
 * batches by the platform's own code (`deliver.ts`), not by its Hog, which
 * only says so. Made hearing `$conversion`, what `POST /v0/conversions`
 * stores unless told another name; its filters choose more (a `purchase`
 * captured in the browser). Credentials are the customer's own, sealed
 * with the deployment's `ENCRYPTION_KEY` as every secret input is.
 */

import type { HogFunctionFilters, HogFunctionTemplate, InputSchema } from "../types.ts";
import { GOOGLE_TEMPLATE_ID } from "./google.ts";
import { META_ACTION_SOURCES, META_TEMPLATE_ID } from "./meta.ts";
import { MICROSOFT_TEMPLATE_ID } from "./microsoft.ts";
import { OPENAI_EVENT_TYPES, OPENAI_TEMPLATE_ID } from "./openai.ts";

/** What a conversions destination's code says: its events are sent by Plovent's sender, not by it. */
export const NATIVE_CODE = `print('Sent in batches by Plovent\\'s conversions sender, not by this code: check it with test_conversion.')`;

const FILTERS: HogFunctionFilters = {
	source: "events",
	events: [{ id: "$conversion", name: "$conversion", type: "events", order: 0 }],
};

const plain = (input: InputSchema): InputSchema => ({ templating: false, secret: false, ...input });

const PHONE_COUNTRY: InputSchema = plain({
	key: "phone_country_code",
	type: "string",
	label: "Phone country code",
	description:
		"The calling code of phones written without one (`1` for the US): such a phone is otherwise not sent, as its country would be a guess.",
	required: false,
});

/** What the site's consent prompt covers of advertising (`conversion.ts`'s `consentOf`). */
const AD_CONSENT: InputSchema = plain({
	key: "ad_consent",
	type: "choice",
	label: "Consent to advertising",
	description:
		"Where the project has an ad destination, Plovent's own consent banner asks about advertising too, as a separate choice left unticked, and every event after the visitor's answer says it (`ad_consent: true` or `false`): a no is sent nowhere, a yes with ad user data granted. Where nothing says (consent asked in the EU, the EEA, the UK, or a country unknown, and no answer to advertising), a yes to measuring the site is no yes to sharing with advertising platforms: no platform is sent anything. In Switzerland, where the law asks only that a visitor can refuse, the banner asks it ticked, and a visitor who accepted cookies is sent unless they unticked it. Expect the platform to report far fewer conversions from those countries than happen, since most visitors leave the box unticked: Plovent's own reports still count them, though not by campaign before a visitor's yes. A site with another consent tool says its prompt covers advertising only where it asks about it in so many words, or sends that tool's answer as `ad_consent`.",
	choices: [
		{ value: "prompt_countries", label: "My prompt asks about measuring the site" },
		{
			value: "covered_by_prompt",
			label: "My prompt asks about sharing with advertising platforms too",
		},
	],
	default: "prompt_countries",
	required: false,
});

const native = (
	template: Omit<
		HogFunctionTemplate,
		| "type"
		| "free"
		| "status"
		| "code"
		| "code_language"
		| "filters"
		| "defaults_on_create"
		| "native"
		| "category"
	>,
): HogFunctionTemplate => ({
	type: "destination",
	status: "beta",
	free: false,
	category: ["Advertisement"],
	code_language: "hog",
	code: NATIVE_CODE,
	filters: FILTERS,
	defaults_on_create: true,
	native: "conversions",
	...template,
});

export const META_TEMPLATE = native({
	id: META_TEMPLATE_ID,
	name: "Meta Conversions API",
	description:
		"Send conversions to Meta's Conversions API with your own token, deduplicated with your pixel by event id. Only visitors who said yes to advertising, or need not be asked.",
	icon_url: "/static/services/meta-ads.png",
	inputs_schema: [
		plain({ key: "pixel_id", type: "string", label: "Dataset (pixel) id", required: true }),
		{
			key: "access_token",
			type: "string",
			label: "Access token",
			description: "A system user's token, or the one Events Manager makes under Conversions API.",
			secret: true,
			required: true,
			templating: false,
		},
		plain({
			key: "event_names",
			type: "dictionary",
			label: "Event names",
			description:
				"Plovent's event names to Meta's, as your pixel names them: `$conversion` is a `Purchase` unless said here, another event keeps its name.",
			default: { $conversion: "Purchase" },
			required: false,
		}),
		plain({
			key: "action_source",
			type: "choice",
			label: "Where server conversions happened",
			description:
				"Meta's `action_source` for an event with no page and browser (a server's conversion): one from a browser page is `website`.",
			choices: META_ACTION_SOURCES.map((value) => ({ value, label: value })),
			default: "system_generated",
			required: false,
		}),
		AD_CONSENT,
		PHONE_COUNTRY,
	],
});

export const GOOGLE_TEMPLATE = native({
	id: GOOGLE_TEMPLATE_ID,
	name: "Google Ads conversions (Data Manager API)",
	description:
		"Send conversions to a Google Ads conversion action through Google's Data Manager API with your own service account, consent sent on every event as the visitor's is. Only visitors who said yes, or need not be asked.",
	icon_url: "/static/services/google-ads.png",
	inputs_schema: [
		{
			key: "service_account_key",
			type: "json",
			label: "Service account key",
			description:
				"The JSON key of a service account granted access in Google Ads, its project holding Service Usage Consumer.",
			secret: true,
			required: true,
			templating: false,
		},
		plain({ key: "customer_id", type: "string", label: "Google Ads account id", required: true }),
		plain({
			key: "login_customer_id",
			type: "string",
			label: "Manager account id",
			description: "Where the service account was granted access through a manager account.",
			required: false,
		}),
		plain({
			key: "conversion_action_id",
			type: "string",
			label: "Conversion action id",
			description: 'An "Import from clicks" conversion action in the account.',
			required: true,
		}),
		plain({
			key: "ad_personalization",
			type: "choice",
			label: "Ad personalization consent",
			description:
				"What a visitor's yes covers of personalised ads. Denied unless your consent prompt asks about advertising, and wherever their ad user data is denied; user data consent is sent on every event as theirs is (Consent to advertising, below).",
			choices: [
				{ value: "CONSENT_DENIED", label: "Denied" },
				{ value: "CONSENT_GRANTED", label: "Granted" },
			],
			default: "CONSENT_DENIED",
			required: false,
		}),
		AD_CONSENT,
		PHONE_COUNTRY,
	],
});

export const OPENAI_TEMPLATE = native({
	id: OPENAI_TEMPLATE_ID,
	name: "OpenAI Conversions API",
	description:
		"Send conversions from ads in ChatGPT to OpenAI's Conversions API with your own key. Only visitors who said yes to advertising, or need not be asked.",
	icon_url: "/static/services/openai.png",
	inputs_schema: [
		plain({ key: "pixel_id", type: "string", label: "Pixel id", required: true }),
		{
			key: "api_key",
			type: "string",
			label: "Conversions API key",
			description: "From Ads Manager's conversions tab.",
			secret: true,
			required: true,
			templating: false,
		},
		plain({
			key: "event_types",
			type: "dictionary",
			label: "Event types",
			description: `Plovent's event names to OpenAI's types (${Object.keys(OPENAI_EVENT_TYPES).join(", ")}): \`$conversion\` is \`order_created\` unless said here, another \`custom\`.`,
			default: { $conversion: "order_created" },
			required: false,
		}),
		AD_CONSENT,
		PHONE_COUNTRY,
	],
});

export const MICROSOFT_TEMPLATE = native({
	id: MICROSOFT_TEMPLATE_ID,
	name: "Microsoft Advertising Conversions API",
	description:
		"Send conversions to Microsoft Advertising's UET Conversions API with your tag's token, ad storage consent sent on every event as the visitor's is. Only visitors who said yes, or need not be asked.",
	icon_url: "/static/services/microsoft-ads.png",
	inputs_schema: [
		plain({ key: "tag_id", type: "string", label: "UET tag id", required: true }),
		{
			key: "api_token",
			type: "string",
			label: "UET tag token",
			description: "The tag's Conversions API token: the UET tag's \"Copy Token\".",
			secret: true,
			required: true,
			templating: false,
		},
		plain({
			key: "event_names",
			type: "dictionary",
			label: "Event actions",
			description:
				"Plovent's event names to the UET event actions your conversion goals match: `$conversion` is `purchase` unless said here, another event keeps its name.",
			default: { $conversion: "purchase" },
			required: false,
		}),
		AD_CONSENT,
		PHONE_COUNTRY,
	],
});

export const CONVERSION_TEMPLATES: readonly HogFunctionTemplate[] = [
	META_TEMPLATE,
	GOOGLE_TEMPLATE,
	OPENAI_TEMPLATE,
	MICROSOFT_TEMPLATE,
];
