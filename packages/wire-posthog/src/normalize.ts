/**
 * Wire event → canonical event, and what the event asks of its person.
 *
 * Splits the PostHog property bag into promoted columns and a JSON remainder,
 * and extracts the person operations the ingest core hands to the person layer.
 * Properties are first prepared as PostHog's server prepares them (see
 * prepare.ts). The rules for which property writes an event carries, and which
 * it keeps, are PostHog's (MIT, (c) PostHog Inc.): `normalizeProcessPerson` in
 * nodejs/src/common/utils/event.ts, and `extractEventOps` in
 * nodejs/src/ingestion/common/persons/person-update.ts. So are the project
 * opt-out, from steps/event-preprocessing/apply-person-processing-restrictions.ts,
 * and when an event moves last-seen, from persons/person-property-service.ts.
 */

import type { Event, MergeKind, PersonOps, PersonStep } from "@plovent/schema";
import { HELD_PROPERTIES, IDENTITY_EVENTS, startOfHour, storedJson } from "@plovent/schema";
import { correctTimestamp } from "./clock.ts";
import { COOKIELESS_MODE_PROPERTY } from "./cookieless.ts";
import { asText, takeElementsChain } from "./elements.ts";
import { prepareProperties, surveyShown } from "./prepare.ts";
import type { WireEvent } from "./types.ts";

/**
 * Properties removed from the JSON remainder because a column already holds
 * them.
 *
 * `$set`, `$set_once` and `$unset` are deliberately **not** here: PostHog keeps
 * them on the stored event whenever the event was processed with a person, and
 * so does this. `$anon_distinct_id` is not here either; on an `$identify` it is
 * the record, in the table itself, of which anonymous visitor became this user.
 */
const PROMOTED = new Set([
	"distinct_id",
	"token",
	// Every property the events model says a column holds (`EVENTS_VIEW`):
	// both forms of the element chain among them, which become one column.
	...HELD_PROPERTIES,
]);

/** Person writes an event carries, which personless events must not keep. */
const PERSON_WRITES = ["$set", "$set_once", "$unset"] as const;

/**
 * Events PostHog processes in their own pipelines, with no ordering against
 * other person updates, so their property writes are refused.
 */
const NO_PERSON_UPDATE_EVENTS = new Set(["$exception", "$$heatmap"]);

/** Events about the person, whose every change is written. PostHog's PERSON_EVENTS. */
const PERSON_EVENTS = new Set(["$identify", "$create_alias", "$merge_dangerously", "$set"]);

/** PostHog truncates here; matching it keeps person ids identical across systems. */
const MAX_DISTINCT_ID_LENGTH = 200;

const NO_GEO = { country: null, region: null, city: null } as const;

export interface NormalizeContext {
	project_id: string;
	sent_at: string | number | null;
	now: number;
	geo: { country: string | null; region: string | null; city: string | null };
	generateId: () => string;
}

/**
 * The canonical event, with its person fields left for the ingest core to
 * fill in: `person_id` empty, `person_properties` `{}` and `person_created_at`
 * null until the person layer has resolved them, and
 * `person_mode` as the event asked — the core may upgrade it.
 *
 * `personless` is the ingest core's decision, which can differ from what the
 * event asked: PostHog can default a `$feature_flag_called` to personless.
 */
export function normalize(
	wire: WireEvent,
	ctx: NormalizeContext,
	personless = isPersonless(wire),
): Event {
	const props = prepared(wire);
	const url = held(props.$current_url);
	// PostHog's GeoIP transformation leaves alone an event that asks it to.
	// Server SDKs ask by default: their requests come from a server, whose
	// location is not the user's; what such an event says of its own is kept.
	// An event sent cookieless is placed in its country alone, as cookieless
	// analytics count visitors by country: never its region or city, which
	// with the day's hash would say more of one visitor. (PostHog places it
	// nowhere, having stripped its address before GeoIP; Cloudflare placed it
	// without one.)
	const geo = props.$geoip_disable
		? {
				country: held(props.$geoip_country_code),
				region: held(props.$geoip_subdivision_1_name),
				city: held(props.$geoip_city_name),
			}
		: props[COOKIELESS_MODE_PROPERTY]
			? { ...NO_GEO, country: ctx.geo.country }
			: ctx.geo;

	return {
		event_id: str(wire.uuid) ?? ctx.generateId(),
		project_id: ctx.project_id,
		event: typeof wire.event === "string" ? wire.event : "$unknown",
		timestamp: correctTimestamp({
			timestamp: wire.timestamp,
			sent_at: ctx.sent_at,
			now: ctx.now,
			ignore_sent_at: props.$ignore_sent_at === true,
		}),
		ingested_at: ctx.now,
		distinct_id: extractDistinctId(wire),
		person_id: "",
		person_key: "",
		session_id: held(props.$session_id),
		window_id: held(props.$window_id),
		properties: storedJson(storedProperties(wire, props, personless)),
		person_properties: "{}",
		person_created_at: null,
		person_mode: personless ? "propertyless" : "full",
		// A personless event belongs to no group either: PostHog deletes its
		// `$group_N` properties in createEvent, which is the same column there.
		groups: storedJson(!personless && isRecord(props.$groups) ? props.$groups : {}),
		elements_chain: takeElementsChain({
			$elements_chain: props.$elements_chain,
			$elements: props.$elements,
		}),
		lib: held(props.$lib),
		lib_version: held(props.$lib_version),
		url,
		host: held(props.$host),
		pathname: held(props.$pathname),
		referrer: held(props.$referrer),
		country: geo.country,
		region: geo.region,
		city: geo.city,
		browser: held(props.$browser),
		os: held(props.$os),
		device_type: held(props.$device_type),
		referring_domain: held(props.$referring_domain),
		utm_source: held(props.utm_source),
		utm_medium: held(props.utm_medium),
		utm_campaign: held(props.utm_campaign),
		utm_term: held(props.utm_term),
		utm_content: held(props.utm_content),
		decision_id: held(props.$plovent_decision_id),
		// Set by ingest where the project samples its visitors, never by what was sent.
		sample_interval: null,
	};
}

/**
 * The event's distinct id, as PostHog's capture extracts it
 * (`extract_distinct_id_checked`, rust/common/types/src/event.rs): the
 * top-level `distinct_id` — where server SDKs put it — or, only when that is
 * absent or null, `properties.distinct_id`, where browser SDKs do. A
 * non-string is serialized rather than refused, NUL becomes U+FFFD, and the
 * result is cut to 200 characters. Empty means the event has none.
 *
 * One deliberate difference: the id is trimmed, where PostHog's current
 * protocol keeps surrounding whitespace. Its v1 protocol trims, so that a
 * padded id and its trimmed form are one person; trimming both keeps the two
 * protocols agreeing on who is who.
 */
export function extractDistinctId(wire: WireEvent): string {
	const props = isRecord(wire.properties) ? wire.properties : {};
	const value = wire.distinct_id ?? props.distinct_id;
	if (value === undefined || value === null) return "";

	// Non-strings are stringified rather than rejected: an SDK sending a numeric
	// user id is common, and dropping those events would be worse than coercing.
	const asString = typeof value === "string" ? value : JSON.stringify(value);
	return cutToCharacters(asString.replaceAll("\0", "\uFFFD").trim(), MAX_DISTINCT_ID_LENGTH);
}

/**
 * The event with any NUL in its name replaced by U+FFFD, as its distinct
 * id's is (`extractDistinctId`); the event itself where its name holds none.
 * Basin SQL is asked nothing that holds a NUL (API.md §3.6), so an event
 * stored under such a name could never be asked for by it. Ingest does this
 * once, before anything reads the name. A departure: PostHog keeps the name
 * as it came.
 */
export function withNameAskable(wire: WireEvent): WireEvent {
	return typeof wire.event === "string" && wire.event.includes("\0")
		? { ...wire, event: wire.event.replaceAll("\0", "\uFFFD") }
		: wire;
}

/** At most `max` characters — code points, never half of a surrogate pair. */
function cutToCharacters(value: string, max: number): string {
	if (value.length <= max) return value;
	const characters = Array.from(value);
	return characters.length <= max ? value : characters.slice(0, max).join("");
}

/**
 * Whether the SDK asked for this event to be processed without a person.
 *
 * posthog-js sets `$process_person_profile: false` on every event from an
 * anonymous visitor under its default `person_profiles: 'identified_only'`, so
 * on a typical site this is most traffic. Such an event creates no person and
 * updates none. Only a boolean `false` counts: PostHog ignores any other value
 * and processes the event with a person.
 */
export function isPersonless(wire: WireEvent): boolean {
	return isRecord(wire.properties) && wire.properties.$process_person_profile === false;
}

/**
 * The event as a project that opted out of person processing sees it: exactly
 * as if the SDK had sent `$process_person_profile: false`, so every rule for
 * personless events applies. PostHog's `applyPersonProcessingRestrictions`
 * (steps/event-preprocessing/apply-person-processing-restrictions.ts), on a
 * copy rather than in place.
 */
export function withoutPersonProcessing(wire: WireEvent): WireEvent {
	const properties = isRecord(wire.properties) ? wire.properties : {};
	return { ...wire, properties: { ...properties, $process_person_profile: false } };
}

/**
 * The event without the person writes it carries — `$set` and `$set_once`,
 * wherever the SDK put them — for an event that only reads its person. PostHog
 * strips them from AI events (strip-person-update-properties-step.ts), so that
 * a stored event does not show writes that were never made. `$unset` stays, as
 * there. A copy; the event is not changed.
 */
export function withoutPersonUpdates(wire: WireEvent): WireEvent {
	const { $set: _set, $set_once: _setOnce, ...rest } = wire;
	if (!isRecord(wire.properties)) return rest;
	const { $set: _pSet, $set_once: _pSetOnce, ...properties } = wire.properties;
	return { ...rest, properties };
}

/**
 * An identity event that also asks for no person. PostHog drops these: an
 * identify or merge without a person is a contradiction, and it cannot tell
 * which half the SDK meant.
 */
export function isContradictoryPersonless(wire: WireEvent): boolean {
	if (!isPersonless(wire)) return false;
	return (
		wire.event === IDENTITY_EVENTS.identify ||
		wire.event === IDENTITY_EVENTS.alias ||
		wire.event === IDENTITY_EVENTS.merge ||
		wire.event === IDENTITY_EVENTS.groupIdentify
	);
}

/**
 * Whether a `$feature_flag_called` may go without a person under PostHog's
 * opt-in default (flag-called-personless.ts): not when the SDK explicitly asked
 * for a person, and not when it carries group keys, which group-aggregated
 * experiments read from the event.
 */
export function isFlagCalledPersonlessCandidate(wire: WireEvent): boolean {
	if (wire.event !== "$feature_flag_called") return false;
	const props = isRecord(wire.properties) ? wire.properties : {};
	if (props.$process_person_profile === true) return false;
	return !(isRecord(props.$groups) && Object.keys(props.$groups).length > 0);
}

export interface PersonStepOptions {
	/**
	 * The project records last-seen: PostHog's
	 * `extra_settings.person_last_seen_at_enabled`.
	 */
	lastSeen?: boolean;
}

/**
 * What a personful event asks of its person, for the person layer. Pass the
 * event as `normalize` produced it, for its uuid and corrected timestamp.
 *
 * In a project that records last-seen, the step also carries the hour of the
 * event, unless the event says `$update_person_last_seen_at: false` — the rule
 * in PostHog's `PersonPropertyService.updatePersonProperties`. Any personful
 * event counts, even one whose property writes are refused.
 */
export function personStep(
	wire: WireEvent,
	event: Event,
	options: PersonStepOptions = {},
): PersonStep {
	const ops = personOps(wire);
	if (options.lastSeen && prepared(wire).$update_person_last_seen_at !== false) {
		ops.last_seen_at = startOfHour(event.timestamp);
	}
	return {
		timestamp: event.timestamp,
		ops,
		merge: mergeOf(wire),
	};
}

/**
 * The property writes an event carries — PostHog's `extractEventOps`, read
 * from the prepared properties, so they include what PostHog's server copies
 * from the event onto the person. `$unset` is a list of names or an object
 * whose keys are the names.
 *
 * A `$exception` or `$$heatmap` keeps its `$set` but is marked `denied`: it
 * writes nothing to the person, yet PostHog still shows what it set in the
 * event's own person snapshot.
 */
export function personOps(wire: WireEvent): PersonOps {
	const event = typeof wire.event === "string" ? wire.event : "";
	// $groupidentify describes a group: PostHog strips any person writes from it.
	if (event === IDENTITY_EVENTS.groupIdentify) {
		return { set: {}, set_once: {}, unset: [], denied: false, force: false };
	}
	const props = prepared(wire);
	const set = isRecord(props.$set) ? { ...props.$set } : {};
	const setOnce: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(isRecord(props.$set_once) ? props.$set_once : {})) {
		// A $set of the same key in the same event wins anyway.
		if (!Object.hasOwn(set, key)) setOnce[key] = value;
	}
	return {
		set,
		set_once: setOnce,
		unset: unsetKeys(props.$unset),
		denied: NO_PERSON_UPDATE_EVENTS.has(event),
		force: PERSON_EVENTS.has(event),
	};
}

/**
 * The merge an event asks for, if any: which other distinct id's person to fold
 * into this event's. PostHog's `handleIdentifyOrAlias`: `$identify` merges when
 * `$anon_distinct_id` is present at all, whatever its value — an illegal value
 * is refused later, not ignored here — and the alias events when `alias` is
 * truthy. One that cannot be written as text is written as any object is
 * (`asText`), `[object Object]`, an illegal id.
 */
export function mergeOf(wire: WireEvent): PersonStep["merge"] {
	const props = isRecord(wire.properties) ? wire.properties : {};
	let kind: MergeKind;
	let other: unknown;
	if (wire.event === IDENTITY_EVENTS.identify) {
		if (!Object.hasOwn(props, "$anon_distinct_id")) return null;
		kind = "identify";
		other = props.$anon_distinct_id;
	} else if (wire.event === IDENTITY_EVENTS.alias || wire.event === IDENTITY_EVENTS.merge) {
		if (!props.alias) return null;
		kind = wire.event === IDENTITY_EVENTS.alias ? "alias" : "merge_dangerously";
		other = props.alias;
	} else {
		return null;
	}
	return { kind, other_distinct_id: asText(other) };
}

/**
 * The event's properties, minus promoted columns, with PostHog's person-write
 * rules applied (`normalizeProcessPerson`): a personless event keeps no `$set`,
 * `$set_once` or `$unset` and records `$process_person_profile: false`; a
 * `$groupidentify` keeps no person writes either; any other personful event
 * keeps them, and drops `$process_person_profile`, which `person_mode` now
 * records.
 *
 * Kept means what the SDK sent. PostHog also stores the copies its server makes
 * of the event's device, page and campaign properties, because it rewrites the
 * event in place to drive the person; they duplicate the event's own
 * properties, and on real posthog-js events made the stored properties 72%
 * larger. They still reach the person, and the event's snapshot.
 */
function storedProperties(
	wire: WireEvent,
	props: Record<string, unknown>,
	personless: boolean,
): Record<string, unknown> {
	const out = remainder(props);
	if (personless || wire.event === IDENTITY_EVENTS.groupIdentify) {
		for (const key of PERSON_WRITES) delete out[key];
	} else {
		const sent = sentPersonWrites(wire);
		for (const key of ["$set", "$set_once"] as const) {
			if (sent[key]) out[key] = sent[key];
			else delete out[key];
		}
	}
	if (personless) out.$process_person_profile = false;
	else delete out.$process_person_profile;
	return out;
}

/**
 * The `$set` and `$set_once` an SDK sent itself: in `properties`, and at the
 * top level where posthog-js puts an identify's, the top level winning as in
 * PostHog's `sanitizeEvent`. Absent when it sent none.
 */
function sentPersonWrites(wire: WireEvent): {
	$set?: Record<string, unknown>;
	$set_once?: Record<string, unknown>;
} {
	const props: Record<string, unknown> = isRecord(wire.properties) ? { ...wire.properties } : {};
	surveyShown(typeof wire.event === "string" ? wire.event : undefined, props, wire.timestamp);
	const out: { $set?: Record<string, unknown>; $set_once?: Record<string, unknown> } = {};
	for (const key of ["$set", "$set_once"] as const) {
		const inProperties = isRecord(props[key]) ? props[key] : undefined;
		const topLevel = isRecord(wire[key]) ? wire[key] : undefined;
		if (inProperties || topLevel) out[key] = { ...inProperties, ...topLevel };
	}
	return out;
}

const preparedCache = new WeakMap<WireEvent, Record<string, unknown>>();

/**
 * The event's properties as PostHog's pipeline sees them after normalizeEvent.
 * Computed once per wire event: `normalize` and `personOps` both read them.
 */
function prepared(wire: WireEvent): Record<string, unknown> {
	let props = preparedCache.get(wire);
	if (!props) {
		props = prepareProperties(
			typeof wire.event === "string" ? wire.event : undefined,
			isRecord(wire.properties) ? wire.properties : {},
			{ $set: wire.$set, $set_once: wire.$set_once },
			wire.timestamp,
		);
		preparedCache.set(wire, props);
	}
	return props;
}

/** A list of names, or an object whose keys are the names. Non-strings dropped. */
function unsetKeys(value: unknown): string[] {
	const keys = Array.isArray(value) ? value : isRecord(value) ? Object.keys(value) : [];
	return keys.filter((key): key is string => typeof key === "string");
}

function remainder(props: Record<string, unknown>): Record<string, unknown> {
	// fromEntries defines own properties, so a property named `__proto__` is
	// kept as data rather than swapping the object's prototype and vanishing.
	return Object.fromEntries(Object.entries(props).filter(([key]) => !PROMOTED.has(key)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
	if (typeof value === "string") return value.length > 0 ? value : null;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}

/**
 * What a property's column keeps of it: text as sent, an empty string
 * included, since PostHog counts one as set; a number as its text. Anything
 * else is not one value a question can compare.
 */
function held(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}
