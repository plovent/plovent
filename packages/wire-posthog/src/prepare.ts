/**
 * What PostHog's server does to an event's properties before anything else
 * reads them: folds in top-level `$set`, normalizes `$session_id`, fills `$os`
 * from `$os_name`, and copies device, page and campaign properties onto the
 * person as `$set` and first-touch `$set_once`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/src/common/utils/event.ts         sanitizeEvent, normalizeOsAlias,
 *                                            normalizeEvent
 *   nodejs/src/common/utils/db/utils.ts      personInitialAndUTMProperties
 *   nodejs/src/common/persons/person-property-utils.ts
 *                                            EVENT_TO_PERSON_PROPERTIES,
 *                                            CAMPAIGN_PROPERTIES
 *   nodejs/src/common/utils/utils.ts         normalizeSessionId
 *
 * `oppref`, the OpenAI Ads click id, is from PostHog#103854
 * (8c82f52677763c628695e747a0e1ec9c2b66abcc, merged 2026-10-01).
 *
 * And the step before them, `createEnrichSurveyPersonPropertiesStep`
 * (nodejs/src/ingestion/common/steps/event-preprocessing/
 * enrich-survey-person-properties.ts at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2):
 * a `survey shown` sets `$survey_last_seen_date`, the event's own timestamp,
 * unless its `properties.$set` already does; a top-level `$set` still wins.
 *
 * Not ported: `$sent_at` and `$ip`, which PostHog copies into properties from
 * the request. plovent keeps no IP, and `sent_at` is already applied to
 * the timestamp.
 */

/** Properties PostHog copies from every event onto its person. */
const EVENT_TO_PERSON_PROPERTIES = [
	// mobile
	"$app_build",
	"$app_name",
	"$app_namespace",
	"$app_version",
	// web
	"$browser",
	"$browser_version",
	"$device_type",
	"$current_url",
	"$pathname",
	"$os",
	// Treated as an alias of $os, below.
	"$os_name",
	"$os_version",
	"$referring_domain",
	"$referrer",
	"$screen_height",
	"$screen_width",
	"$viewport_height",
	"$viewport_width",
	"$raw_user_agent",
];

/** Campaign parameters. Kept in sync, in PostHog, with posthog-js's CAMPAIGN_PARAMS. */
const CAMPAIGN_PROPERTIES = [
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_content",
	"utm_name",
	"utm_term",
	"gclid",
	"gad_source",
	"gclsrc",
	"dclid",
	"gbraid",
	"wbraid",
	"fbclid",
	"msclkid",
	"twclid",
	"li_fat_id",
	"mc_cid",
	"igshid",
	"ttclid",
	"rdt_cid",
	"irclid",
	"_kx",
	"epik",
	"qclid",
	"sccid",
	"oppref", // openai ads
];

const LIFTED = [...EVENT_TO_PERSON_PROPERTIES, ...CAMPAIGN_PROPERTIES];
const INITIAL_KEY = new Map(LIFTED.map((key) => [key, `$initial_${key.replace("$", "")}`]));

/** Events whose properties PostHog never lifts onto the person. */
const NOT_LIFTED = new Set(["$snapshot", "$performance_event"]);

const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

type Properties = Record<string, unknown>;

/**
 * PostHog's normalizeEvent, on a copy: `properties` as PostHog's pipeline
 * sees them from here on. `topLevel` carries the `$set` and `$set_once` some
 * SDKs put beside `properties` rather than in it.
 */
export function prepareProperties(
	event: string | undefined,
	properties: Properties,
	topLevel: { $set?: unknown; $set_once?: unknown },
	timestamp?: unknown,
): Properties {
	const out: Properties = { ...properties };
	surveyShown(event, out, timestamp);

	// sanitizeEvent: the top level wins.
	if (topLevel.$set) out.$set = { ...asObject(out.$set), ...asObject(topLevel.$set) };
	if (topLevel.$set_once)
		out.$set_once = { ...asObject(out.$set_once), ...asObject(topLevel.$set_once) };
	if (typeof out.$session_id === "string" && UUID.test(out.$session_id)) {
		out.$session_id = out.$session_id.toLowerCase();
	}

	if (event === undefined || !NOT_LIFTED.has(event)) {
		normalizeOsAlias(out);
		personInitialAndUTMProperties(out);
	}
	return out;
}

/** When a person last saw a survey: the property a `survey shown` sets. */
export const SURVEY_LAST_SEEN_DATE = "$survey_last_seen_date";

/**
 * PostHog's survey enrichment, in place: a `survey shown` whose
 * `properties.$set` does not say when the person last saw a survey says it
 * was the event's timestamp, as sent.
 */
export function surveyShown(
	event: string | undefined,
	properties: Properties,
	timestamp: unknown,
): void {
	if (event !== "survey shown" || timestamp === undefined) return;
	const set = asObject(properties.$set);
	if (Object.hasOwn(set, SURVEY_LAST_SEEN_DATE)) return;
	properties.$set = { ...set, [SURVEY_LAST_SEEN_DATE]: timestamp };
}

/**
 * Some SDKs report `$os_name` instead of `$os`. Fills the event's own `$os`
 * from it, except for a server, whose host OS says nothing about the user.
 */
export function normalizeOsAlias(properties: Properties): void {
	if (properties.$is_server === true) return;
	const osName = properties.$os_name;
	if (osName !== undefined && !("$os" in properties)) properties.$os = osName;
}

/**
 * Copies device, page and campaign properties into `$set` (latest touch) and
 * `$set_once` as `$initial_*` (first touch), without overriding anything the
 * event set explicitly. Mutates `properties`, as PostHog's does.
 */
export function personInitialAndUTMProperties(properties: Properties): Properties {
	// A server SDK's $os is its host's. Lifting it would poison the sticky
	// $initial_os for good.
	const skipServerHostOs = properties.$is_server === true;
	let set: Properties | undefined;
	let setOnce: Properties | undefined;

	for (const key of LIFTED) {
		if (!(key in properties)) continue;
		if (skipServerHostOs && (key === "$os" || key === "$os_version")) continue;
		const value = properties[key];

		if (set === undefined || setOnce === undefined) {
			// Copies, so the caller's objects are never mutated behind its back.
			set = { ...asObject(properties.$set) };
			setOnce = { ...asObject(properties.$set_once) };
		}
		if (!(key in set)) set[key] = value;
		// Never a null first touch: browser SDKs send every absent campaign
		// parameter as null, and a null $initial_* would block the real value
		// forever. $set keeps its nulls: clearing the latest touch is intended.
		const initialKey = INITIAL_KEY.get(key) as string;
		if (value != null && !(initialKey in setOnce)) setOnce[initialKey] = value;
	}

	if (set === undefined || setOnce === undefined) return properties;

	// $os_name is an alias of $os, so for the person it becomes $initial_os and
	// then disappears — except on a server, where it is all there is.
	const osName = properties.$os_name;
	if (osName !== undefined && !skipServerHostOs) {
		if (osName !== null && !("$initial_os" in setOnce)) setOnce.$initial_os = osName;
		delete set.$os_name;
		delete setOnce.$initial_os_name;
	}

	properties.$set = set;
	properties.$set_once = setOnce;
	return properties;
}

function asObject(value: unknown): Properties {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Properties)
		: {};
}
