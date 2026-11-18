/**
 * Discovery: what exists and what it is called, for an agent or a person
 * about to ask. `GET /v0/events`, `/v0/properties`, `/v0/properties/values`
 * and `/v0/schema`. API.md §4.
 *
 * The lists come from the tables (`discovery.ts` in `@plovent/query`),
 * and like any answer they are cached for the roll interval and say what they
 * cost. Paging is over the whole list in hand: a deployment has tens to
 * hundreds of event names and properties, well inside one answer.
 *
 * What people wrote about each (§4.6: a description, tags, verified,
 * hidden, a property's type) is laid over the tables' lists, from the
 * library object through the location's copy (`definitions.ts`): each name
 * the window holds with what was written about it, then those written about
 * that the window has not seen.
 */

import type {
	PropertyKind,
	PropertyOwner,
	StoredEventDefinition,
	StoredPropertyDefinition,
} from "@plovent/library";
import {
	eventNames,
	eventProperties,
	eventPropertyValues,
	groupProperties,
	groupPropertyValues,
	personProperties,
	personPropertyValues,
	promotedProperties,
	type Answered,
	type TimeWindow,
	UTC,
} from "@plovent/query";
import { PROMOTED_PROPERTIES } from "@plovent/schema";
import { invalid, notFound } from "./errors.ts";
import { matches, one, readParams } from "./params.ts";
import { askable } from "./filters.ts";
import { groupTypeAt } from "./groups.ts";
import { type Answering, metaOf, run } from "./question.ts";
import { iso, readTime, windowOf } from "./time.ts";

const DAY_MS = 86_400_000;

function limitOf(params: URLSearchParams): number {
	const given = one(params, "limit", 5);
	if (given === undefined) return 100;
	const limit = Number(given);
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
		throw invalid("invalid_value", "`limit` must be a whole number from 1 to 1000", "limit");
	}
	return limit;
}

function eventsOf(params: URLSearchParams): string[] | undefined {
	const events = params.getAll("event");
	if (events.length === 0) return undefined;
	if (events.length > 50)
		throw invalid("invalid_value", "`event` may be given at most 50 times", "event");
	for (const event of events) {
		if (event.length === 0 || event.length > 400)
			throw invalid("invalid_value", "`event` must be 1 to 400 characters", "event");
	}
	return [...new Set(events)];
}

type Whose = "event" | "person" | "group";

function typeOf(params: URLSearchParams): Whose {
	const type = one(params, "type", 10) ?? "event";
	if (type !== "event" && type !== "person" && type !== "group")
		throw invalid("invalid_value", "`type` must be `event`, `person` or `group`", "type");
	return type;
}

/**
 * A group property's type, by the index `group_type_index` names, as
 * PostHog's group property definitions are asked for; or null for an event's
 * or a person's, which take none.
 */
function groupTypeOf(params: URLSearchParams, type: Whose, answering: Answering): string | null {
	const given = one(params, "group_type_index", 1);
	if (type !== "group") {
		if (given !== undefined) {
			throw invalid(
				"invalid_value",
				"`group_type_index` is for a group's properties, `type=group`",
				"group_type_index",
			);
		}
		return null;
	}
	if (given === undefined) {
		throw invalid(
			"missing_field",
			"`group_type_index` names the group type whose properties to list: `GET /v0/group_types` lists them",
			"group_type_index",
		);
	}
	const index = Number(given);
	if (!/^[0-4]$/.test(given)) {
		throw invalid("invalid_value", "`group_type_index` must be 0 to 4", "group_type_index");
	}
	return groupTypeAt(index, "group_type_index", answering.groupTypes);
}

/** An event's properties are read in a window; people's and groups' as they are now. */
function nowOnly(params: URLSearchParams, type: Whose): void {
	if (type === "event") return;
	for (const name of ["event", "from", "to"]) {
		if (params.has(name))
			throw invalid(
				"invalid_value",
				`\`${name}\` is for event properties; ${type === "person" ? "people" : "groups"} are read as they are now`,
				name,
			);
	}
}

function flagOf(params: URLSearchParams, name: string): boolean {
	const value = one(params, name, 5);
	if (value === undefined || value === "false") return false;
	if (value === "true") return true;
	throw invalid("invalid_value", `\`${name}\` must be \`true\` or \`false\``, name);
}

/** A filter that is `true`, `false`, or not asked. */
function eitherOf(params: URLSearchParams, name: string): boolean | undefined {
	return params.has(name) ? flagOf(params, name) : undefined;
}

// ---------------------------------------------------------------------------
// What people wrote (§4.6), laid over the lists.

/**
 * What people wrote about events and properties, as discovery reads it: the
 * library object's, through the location's copy (`definitions.ts`). Absent
 * where the deployment has no library object, and then every written field
 * is at its default.
 */
export interface WrittenDefinitions {
	events(): Promise<StoredEventDefinition[]>;
	properties(owner: PropertyOwner): Promise<StoredPropertyDefinition[]>;
}

/** What was written about one, as the API answers it: each field at its default where nothing was. */
function writtenJson(written: StoredEventDefinition | StoredPropertyDefinition | undefined) {
	return {
		description: written?.description ?? null,
		tags: written?.tags ?? [],
		verified: written?.verified ?? false,
		verified_at: written?.verified_at == null ? null : iso(written.verified_at),
		verified_by: written?.verified_by ?? null,
		hidden: written?.hidden ?? false,
	};
}

const updatedJson = (written: StoredEventDefinition | StoredPropertyDefinition | undefined) => ({
	updated_at: written ? iso(written.updated_at) : null,
	updated_by: written?.updated_by ?? null,
});

/** An event's written fields, as a write answers them and a list carries them. */
export function eventDefinitionJson(name: string, written: StoredEventDefinition | undefined) {
	return {
		name,
		...writtenJson(written),
		owner: written?.owner ?? null,
		primary_property: written?.primary_property ?? null,
		...updatedJson(written),
	};
}

/** A property's written fields, its type as written: null leaves it to inference. */
export function propertyDefinitionJson(written: StoredPropertyDefinition) {
	return {
		name: written.name,
		type: written.type,
		group_type_index: written.group_type_index,
		property_type: written.property_type,
		...writtenJson(written),
		...updatedJson(written),
	};
}

/** An event as a list carries it: what the window counted, then what was written. */
function eventJson(
	name: string,
	volume: number,
	lastSeen: number | null,
	written: StoredEventDefinition | undefined,
) {
	const { name: _name, ...fields } = eventDefinitionJson(name, written);
	return {
		name,
		volume_30_day: volume,
		last_seen_at: lastSeen === null ? null : iso(lastSeen),
		...fields,
	};
}

/**
 * A property as a list carries it: the type written, else the one the
 * window's values say; `is_numerical` follows it, PostHog's rule
 * (`property_definition_api.py:576-581`). `present` orders the list.
 */
function propertyJson(
	name: string,
	inferred: PropertyType | null,
	present: number,
	written: StoredPropertyDefinition | undefined,
) {
	const property_type = written?.property_type ?? inferred;
	return {
		name,
		property_type,
		is_numerical: property_type === "Numeric",
		...writtenJson(written),
		...updatedJson(written),
		present,
	};
}

/** The tags a list keeps one of, as tags are kept: trimmed, in lower case. */
function tagsAsked(params: URLSearchParams): string[] {
	const tags = params.getAll("tags");
	if (tags.length > 50)
		throw invalid("invalid_value", "`tags` may be given at most 50 times", "tags");
	for (const tag of tags) {
		if (tag.length > 255)
			throw invalid("invalid_value", "each of `tags` is at most 255 characters", "tags");
	}
	return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
}

/**
 * What a list keeps, by what was written: `verified` alone or not,
 * `exclude_hidden` leaving the hidden out, and any of `tags`.
 */
function keeping(
	params: URLSearchParams,
): (item: { verified: boolean; hidden: boolean; tags: readonly string[] }) => boolean {
	const verified = eitherOf(params, "verified");
	const excludeHidden = flagOf(params, "exclude_hidden");
	const tags = tagsAsked(params);
	return (item) =>
		(verified === undefined || item.verified === verified) &&
		!(excludeHidden && item.hidden) &&
		(tags.length === 0 || item.tags.some((tag) => tags.includes(tag)));
}

// ---------------------------------------------------------------------------
// Pages: an offset into the list, bound to the request that made it.

function fingerprint(path: string, params: URLSearchParams): string {
	const canonical = [...params.entries()]
		.filter(([name]) => name !== "cursor" && name !== "limit")
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, value]) => `${name}=${value}`)
		.join("&");
	let hash = 0x811c9dc5;
	for (const char of `${path}?${canonical}`) {
		hash ^= char.charCodeAt(0);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36);
}

function page<T>(
	all: readonly T[],
	path: string,
	params: URLSearchParams,
): { items: T[]; next_cursor: string | null } {
	const limit = limitOf(params);
	const print = fingerprint(path, params);
	let offset = 0;
	const cursor = one(params, "cursor", 200);
	if (cursor !== undefined) {
		let decoded: { o?: unknown; f?: unknown } = {};
		try {
			decoded = JSON.parse(
				atob(cursor.replaceAll("-", "+").replaceAll("_", "/")),
			) as typeof decoded;
		} catch {
			throw invalid("invalid_value", "`cursor` is not one this API gave out", "cursor");
		}
		if (
			decoded.f !== print ||
			typeof decoded.o !== "number" ||
			!Number.isInteger(decoded.o) ||
			decoded.o < 0
		) {
			throw invalid(
				"invalid_value",
				"`cursor` belongs to a different request: pass it with the same parameters",
				"cursor",
			);
		}
		offset = decoded.o;
	}
	const items = all.slice(offset, offset + limit);
	const next = offset + limit < all.length ? offset + limit : null;
	const next_cursor =
		next === null
			? null
			: btoa(JSON.stringify({ o: next, f: print }))
					.replaceAll("+", "-")
					.replaceAll("/", "_")
					.replace(/=+$/, "");
	return { items, next_cursor };
}

/** One answer's worth of `meta` for an answer that took several queries. */
function metaOfAll(answers: readonly Answered[]): Record<string, unknown> {
	const metas = answers.map(metaOf);
	const first = metas[0] ?? {};
	const sum = (field: string) =>
		metas.some((meta) => meta[field] !== undefined)
			? metas.reduce((total, meta) => total + Number(meta[field] ?? 0), 0)
			: undefined;
	const computed = metas
		.map((meta) => meta.computed_at)
		.filter((at): at is string => typeof at === "string")
		.sort();
	const scanned = sum("scanned_bytes");
	const files = sum("files_scanned");
	return {
		...first,
		cached: metas.every((meta) => meta.cached === true),
		...(computed[0] ? { computed_at: computed[0] } : {}),
		...(scanned === undefined ? {} : { scanned_bytes: scanned }),
		...(files === undefined ? {} : { files_scanned: files }),
		sql: metas.map((meta) => meta.sql).join(";\n\n"),
	};
}

// ---------------------------------------------------------------------------
// GET /v0/events

/**
 * Every event name of the last 30 days, or of the window `from` and `to`
 * say, busiest first, then those written about that the window has not
 * seen, by name: each with what was written. `volume_30_day`, PostHog's
 * name, counts the window asked.
 */
export async function listEvents(
	url: URL,
	answering: Answering,
	written?: WrittenDefinitions,
): Promise<unknown> {
	const params = readParams(url, [
		"search",
		"verified",
		"exclude_hidden",
		"tags",
		"from",
		"to",
		"limit",
		"cursor",
		"refresh",
	]);
	const search = one(params, "search", 200);
	const kept = keeping(params);
	const from = one(params, "from", 40);
	const to = one(params, "to", 40);
	const window =
		from === undefined && to === undefined
			? undefined
			: windowOf({ from, to }, "-30d", { now: answering.now(), weekStart: answering.weekStart });
	const { events, meta } = await knownEvents(answering, flagOf(params, "refresh"), written, window);
	const listed = events.filter((event) => matches(event.name, search) && kept(event));
	const { items, next_cursor } = page(listed, url.pathname, params);
	return { events: items, next_cursor, meta };
}

/**
 * The events of the last 30 days, or of `asked`, busiest first, each with
 * what was written about it; then those written about that the window has
 * not seen, by name, none counted.
 */
async function knownEvents(
	answering: Answering,
	refresh: boolean,
	written: WrittenDefinitions | undefined,
	asked?: TimeWindow,
) {
	const now = answering.now();
	const window: TimeWindow = asked ?? { from: new Date(now - 30 * DAY_MS), to: new Date(now) };
	const [answered, definitions] = await Promise.all([
		run((given) => eventNames({ window }, given), window, { raw: true, refresh }, answering),
		written ? written.events() : [],
	]);
	const byName = new Map(definitions.map((definition) => [definition.name, definition]));
	const seen = answered.result.rows
		.map((row) => {
			const name = String(row.event);
			return eventJson(name, Number(row.events ?? 0), readTime(row.last_seen), byName.get(name));
		})
		.sort((a, b) => b.volume_30_day - a.volume_30_day || a.name.localeCompare(b.name));
	const names = new Set(seen.map((event) => event.name));
	const unseen = definitions
		.filter((definition) => !names.has(definition.name))
		.map((definition) => eventJson(definition.name, 0, null, definition))
		.sort((a, b) => a.name.localeCompare(b.name));
	return { events: [...seen, ...unseen], meta: metaOf(answered) };
}

/** An event's name, from a path: 1 to 400 characters, as `event` takes one. */
export function eventNameOf(name: string): string {
	if (name.length === 0 || name.length > 400)
		throw invalid("invalid_value", "an event's name is 1 to 400 characters", "name");
	return name;
}

/**
 * `GET /v0/events/{name}`: one event as the list carries it, read by the
 * list's own query, so one asked after the list costs nothing; one written
 * about but not seen in 30 days with none counted. 404 for neither.
 */
export async function eventDefinition(
	url: URL,
	name: string,
	answering: Answering,
	written?: WrittenDefinitions,
): Promise<unknown> {
	const params = readParams(url, ["refresh"]);
	eventNameOf(name);
	const { events, meta } = await knownEvents(answering, flagOf(params, "refresh"), written);
	const found = events.find((event) => event.name === name);
	if (!found)
		throw notFound(
			`there is no event \`${name}\`: none in the last 30 days, and nothing written about it`,
		);
	return { ...found, meta };
}

// ---------------------------------------------------------------------------
// GET /v0/properties

export type PropertyType = "String" | "Numeric" | "Boolean" | "DateTime";

/** Not event properties, as PostHog's own definitions leave them out. */
const NOT_EVENT_PROPERTIES = new Set([
	"$set",
	"$set_once",
	"$unset",
	"$groups",
	"$group_type",
	"$group_key",
	"$group_set",
	"$group_0",
	"$group_1",
	"$group_2",
	"$group_3",
	"$group_4",
	"distinct_id",
	"$initial_referrer",
	"$initial_referring_domain",
]);

/**
 * The 31 `$session_entry_*` event properties of PostHog's taxonomy, which
 * its definitions leave out: the session properties stand for them
 * (`ALWAYS_EXCLUDED_EVENT_PROPERTIES`, `property_definition_api.py:522-528`).
 */
const SESSION_ENTRY = new Set(
	[
		"_kx",
		"dclid",
		"epik",
		"fbclid",
		"gad_source",
		"gbraid",
		"gclid",
		"gclsrc",
		"host",
		"igshid",
		"irclid",
		"li_fat_id",
		"mc_cid",
		"msclkid",
		"oppref",
		"pathname",
		"ph_keyword",
		"qclid",
		"rdt_cid",
		"referrer",
		"referring_domain",
		"sccid",
		"search_engine",
		"ttclid",
		"twclid",
		"url",
		"utm_campaign",
		"utm_content",
		"utm_medium",
		"utm_source",
		"utm_term",
		"wbraid",
	].map((key) => `$session_entry_${key}`),
);

/**
 * Person properties PostHog's ingestion never defines: a push subscription
 * is one per device, its key naming the device (`types.rs:82-86`).
 */
const PUSH_SUBSCRIPTION = "$device_push_subscription_";

/**
 * Why discovery leaves a property out, as PostHog's definitions leave it
 * out, or null where it lists it: nothing can be written about one left out.
 */
export function leftOut(type: PropertyKind, name: string): string | null {
	if (type === "person")
		return name.startsWith(PUSH_SUBSCRIPTION)
			? `\`${name}\` names one device's push subscription: PostHog defines no \`${PUSH_SUBSCRIPTION}*\` person property, and discovery lists none`
			: null;
	if (type !== "event") return null;
	if (SESSION_ENTRY.has(name))
		return `\`${name}\` is a session's entry property kept on its events: PostHog leaves \`$session_entry_*\` out of event properties for the session's own (§5.12), and so does discovery`;
	if (!NOT_EVENT_PROPERTIES.has(name)) return null;
	if (["$set", "$set_once", "$unset"].includes(name))
		return `\`${name}\` carries a person's properties for ingest to apply: it is no event property, as PostHog leaves it out, and discovery lists none`;
	if (name === "distinct_id")
		return "`distinct_id` is in some SDKs' event properties and not others', so PostHog leaves it out of event properties, and so does discovery: SQL reads the event's own";
	if (name.startsWith("$initial_"))
		return `\`${name}\` is a person property posthog-js once sent on events too: PostHog leaves it out of event properties, and so does discovery; \`type=person\` has it`;
	return `\`${name}\` names the event's groups: it is no event property, as PostHog leaves it out, and discovery lists none`;
}

/**
 * PostHog's date-like text (`is_likely_date_string`, `types.rs:97-108,
 * 522-532`): a date either way round, with a time to the second and
 * anything after it; or RFC 3339; or RFC 2822.
 */
const DATE_PREFIX =
	/^(([0-9]{4}[/-][0-2][0-9][/-][0-3][0-9])|([0-2][0-9][/-][0-3][0-9][/-][0-9]{4}))([ T][0-2][0-9]:[0-6][0-9]:[0-6][0-9].*)?$/;
const RFC_3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const RFC_2822 =
	/^(?:[a-z]{3},\s*)?\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{2,4}\s+\d{2}:\d{2}(?::\d{2})?\s*(?:[+-]\d{4}|ut|gmt|[ecmp][sd]t|[a-ik-z])$/i;
const dateLike = (text: string): boolean =>
	DATE_PREFIX.test(text) || RFC_3339.test(text) || RFC_2822.test(text);
/** Keys PostHog always types as `String`, whatever their case (`types.rs:446-484`). */
const ALWAYS_TEXT =
	/^(utm_|\$initial_utm_|\$feature\/|\$feature_flag_response$|\$mcp_protocol_version$|\$survey_response)/;
/** Keys whose recent unix times PostHog types as `DateTime`: any holding one of its keywords (`types.rs:88-90`). */
const TIME_NAMED = /time|date|_at|-at|createdat|updatedat/;
/** PostHog's six months, in seconds (`SIX_MONTHS_AGO_SECS`). */
const SIX_MONTHS_S = 15_768_000;

/**
 * A property's type, the way PostHog's ingestion decides it
 * (`detect_property_type`, `rust/property-defs-rs/src/types.rs:430-545`):
 * numbers are `Numeric`, a recent whole number of seconds under a
 * time-like name `DateTime`; a JSON boolean or the text `true`, `false`,
 * `TRUE` or `FALSE` is `Boolean`; a date-like string `DateTime`; anything
 * else `String`. Here it is decided from every value in the window rather
 * than the first one seen.
 */
export function propertyType(key: string, row: Record<string, unknown>, now: number): PropertyType {
	const name = key.toLowerCase();
	if (ALWAYS_TEXT.test(name)) return "String";
	const nonnull = Number(row.nonnull ?? 0);
	const numbers = Number(row.numbers ?? 0);
	const sample = row.sample === null || row.sample === undefined ? "" : String(row.sample).trim();
	if (nonnull > 0 && numbers === nonnull) {
		// PostHog's `as_u64`: a whole number of seconds, within six months.
		if (
			TIME_NAMED.test(name) &&
			/^\d+$/.test(sample) &&
			Number(sample) >= now / 1000 - SIX_MONTHS_S
		)
			return "DateTime";
		return "Numeric";
	}
	// `boolean_like` counts the text too; an answer cached before it was read has `booleans`.
	if (nonnull > 0 && Number(row.boolean_like ?? row.booleans ?? 0) === nonnull) return "Boolean";
	if (dateLike(sample)) return "DateTime";
	return "String";
}

/** What PostHog's numerical list leaves out, whatever its type (`property_definition_api.py:253-260`). */
const NEVER_NUMERICAL = new Set(["distinct_id", "timestamp"]);

/**
 * Property names, their types, and how often they were set: the team's
 * verified first, then the commonest. Those written about that the window
 * has not seen come too, counting none, unless `event` asks only for those
 * seen on events.
 */
export async function listProperties(
	url: URL,
	answering: Answering,
	written?: WrittenDefinitions,
): Promise<unknown> {
	const params = readParams(url, [
		"type",
		"group_type_index",
		"event",
		"search",
		"verified",
		"exclude_hidden",
		"tags",
		"is_numerical",
		"from",
		"to",
		"limit",
		"cursor",
		"refresh",
	]);
	const type = typeOf(params);
	const search = one(params, "search", 200);
	const kept = keeping(params);
	const numerical = eitherOf(params, "is_numerical");
	const { properties, meta } = await knownProperties(params, type, answering, written);
	const listed = properties
		.filter(
			(property) =>
				matches(property.name, search) &&
				kept(property) &&
				(numerical === undefined ||
					(numerical
						? property.is_numerical && !NEVER_NUMERICAL.has(property.name)
						: !property.is_numerical)),
		)
		.map(({ present: _present, ...property }) => property);
	const { items, next_cursor } = page(listed, url.pathname, params);
	return { properties: items, next_cursor, meta };
}

/**
 * One type's properties: those the window's events hold, or the people or
 * groups as they are now, each with what was written about it; then those
 * written about that the tables have not shown, unless `event` asks only
 * for those seen on events. The team's verified first, then the commonest,
 * then by name. Discovery's left-out properties are left out of both.
 */
async function knownProperties(
	params: URLSearchParams,
	type: Whose,
	answering: Answering,
	written: WrittenDefinitions | undefined,
) {
	const group = groupTypeOf(params, type, answering);
	nowOnly(params, type);
	const owner: PropertyOwner = {
		type,
		group_type_index: group === null ? null : Number(params.get("group_type_index")),
	};
	const events = type === "event" ? eventsOf(params) : undefined;
	const [{ found, meta }, definitions] = await Promise.all([
		type === "event"
			? eventKeys(params, events, answering)
			: ownersKeys(group, flagOf(params, "refresh"), answering),
		written ? written.properties(owner) : [],
	]);
	const byName = new Map(definitions.map((definition) => [definition.name, definition]));
	const seen = found
		.filter((property) => leftOut(type, property.name) === null)
		.map((property) =>
			propertyJson(property.name, property.inferred, property.present, byName.get(property.name)),
		);
	const names = new Set(seen.map((property) => property.name));
	const unseen = events
		? []
		: definitions
				.filter(
					(definition) => !names.has(definition.name) && leftOut(type, definition.name) === null,
				)
				.map((definition) => propertyJson(definition.name, null, 0, definition));
	const properties = [...seen, ...unseen].sort(
		(a, b) =>
			Number(b.verified) - Number(a.verified) ||
			b.present - a.present ||
			a.name.localeCompare(b.name),
	);
	return { properties, meta: withoutUndefined(meta) };
}

type Keyed = { name: string; inferred: PropertyType; present: number };

/** The window's event property keys, each inferred, and the promoted ones that held a value. */
async function eventKeys(
	params: URLSearchParams,
	events: string[] | undefined,
	answering: Answering,
): Promise<{ found: Keyed[]; meta: Record<string, unknown> }> {
	const refresh = flagOf(params, "refresh");
	const now = answering.now();
	const window = windowOf({ from: one(params, "from", 40), to: one(params, "to", 40) }, "-7d", {
		now,
		weekStart: answering.weekStart,
	});
	const spec = { window, ...(events ? { events } : {}) };
	const keyed = await run(
		(given) => eventProperties(spec, given),
		window,
		{ raw: true, refresh },
		answering,
	);
	const promoted = await run(
		(given) => promotedProperties(spec, given),
		window,
		{ raw: true, refresh },
		answering,
	);
	const row = promoted.result.rows[0] ?? {};
	const { keyRows, unlisted } = keysAndUnlisted(keyed.result.rows);
	const found = keyRows.map((keyRow) => described(String(keyRow.key), keyRow, now));
	const byKey = new Map(found.map((property) => [property.name, property]));
	for (const [name, column] of Object.entries(PROMOTED_PROPERTIES)) {
		const present = Number(row[`${column}_present`] ?? 0);
		if (present === 0) continue;
		// Events from before ingest promoted it hold it in the JSON too: listed once.
		const held = byKey.get(name);
		if (held) held.present = Math.max(held.present, present);
		else found.push({ name, inferred: "String", present });
	}
	return { found, meta: { ...metaOfAll([keyed, promoted]), ...unlisted } };
}

/**
 * The keys discovery listed, and how many documents it could not: those
 * over Basin SQL's 2,000-byte cap on JSON functions whose members cannot be
 * read apart, a member nested more than ten deep among them, come back as a
 * row of their own under a null key (`keyStats` in `@plovent/query`).
 */
function keysAndUnlisted(rows: ReadonlyArray<Record<string, unknown>>): {
	keyRows: Array<Record<string, unknown>>;
	unlisted: { unlisted?: number };
} {
	const keyRows = rows.filter((row) => row.key !== null && row.key !== undefined);
	const left = rows.find((row) => row.key === null || row.key === undefined);
	const count = Number(left?.present ?? 0);
	return { keyRows, unlisted: count > 0 ? { unlisted: count } : {} };
}

/** People's property keys, or a group type's, as they are now, each inferred. */
async function ownersKeys(
	group: string | null,
	refresh: boolean,
	answering: Answering,
): Promise<{ found: Keyed[]; meta: Record<string, unknown> }> {
	const now = answering.now();
	const window = { from: new Date(now - DAY_MS), to: new Date(now) };
	const answered = await run(
		(given) => (group === null ? personProperties(given) : groupProperties(group, given)),
		window,
		{ raw: true, refresh },
		answering,
	);
	const { keyRows, unlisted } = keysAndUnlisted(answered.result.rows);
	return {
		found: keyRows.map((row) => described(String(row.key), row, now)),
		meta: { ...metaOf(answered), window: undefined, ...unlisted },
	};
}

function described(name: string, row: Record<string, unknown>, now: number): Keyed {
	return { name, inferred: propertyType(name, row, now), present: Number(row.present ?? 0) };
}

/** Whose properties a path names: `event`, `person` or `group`; a session's are fixed (§5.12). */
export function propertyKindOf(type: string): Whose {
	if (type === "event" || type === "person" || type === "group") return type;
	if (type === "session")
		throw invalid(
			"invalid_value",
			"session properties are fixed, as §5.12 lists them: there is nothing to write about one, and `GET /v0/properties` lists none",
			"type",
		);
	throw invalid("invalid_value", "`type` must be `event`, `person` or `group`", "type");
}

/**
 * A property's name, from a path: 1 to 400 characters, and one discovery
 * lists, saying why where it does not; for an event's, one a question
 * reads (§5.2).
 */
export function propertyNameOf(type: Whose, key: string): string {
	if (key.length === 0 || key.length > 400)
		throw invalid("invalid_value", "a property's name is 1 to 400 characters", "key");
	const why = leftOut(type, key);
	if (why !== null) throw invalid("invalid_value", why, "key");
	askable({ type, key }, "key");
	return key;
}

/**
 * `GET /v0/properties/{type}/{key}`: one property as the list carries it,
 * read by the list's own queries, with whose it is; one written about but
 * not in the window with none counted. 404 for neither.
 */
export async function propertyDefinition(
	url: URL,
	kind: string,
	key: string,
	answering: Answering,
	written?: WrittenDefinitions,
): Promise<unknown> {
	const params = readParams(url, ["group_type_index", "from", "to", "refresh"]);
	const type = propertyKindOf(kind);
	propertyNameOf(type, key);
	const { properties, meta } = await knownProperties(params, type, answering, written);
	const found = properties.find((property) => property.name === key);
	if (!found)
		throw notFound(
			type === "event"
				? `there is no event property \`${key}\`: none in the window, and nothing written about it`
				: `there is no ${type} property \`${key}\`: none has it now, and nothing is written about it`,
		);
	const { present: _present, name, ...fields } = found;
	return {
		name,
		type,
		group_type_index: type === "group" ? Number(params.get("group_type_index")) : null,
		...fields,
		meta,
	};
}

function withoutUndefined(meta: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(meta).filter(([, value]) => value !== undefined));
}

// ---------------------------------------------------------------------------
// GET /v0/properties/values

/** The type of property these values are for: whose scope they need. */
export function valuesType(url: URL): Whose {
	return typeOf(url.searchParams);
}

/**
 * A property's commonest values, with how many events or people had each.
 * A hidden event property's are none, read from nothing, as PostHog answers
 * them (`posthog/api/event.py:470-472`); people's and groups' are not
 * hidden, as in PostHog.
 */
export async function propertyValues(
	url: URL,
	answering: Answering,
	written?: WrittenDefinitions,
): Promise<unknown> {
	const params = readParams(url, [
		"key",
		"type",
		"group_type_index",
		"event",
		"search",
		"from",
		"to",
		"limit",
		"refresh",
	]);
	const key = one(params, "key");
	if (key === undefined)
		throw invalid("missing_field", "`key` is required: the property whose values to count", "key");
	const type = typeOf(params);
	const group = groupTypeOf(params, type, answering);
	nowOnly(params, type);
	askable({ type, key }, "key");
	const search = one(params, "search", 200);
	const limit = limitOf(params);
	const refresh = flagOf(params, "refresh");
	const now = answering.now();

	if (type !== "event") {
		const window = { from: new Date(now - DAY_MS), to: new Date(now) };
		const spec = { key, limit, ...(search ? { search } : {}) };
		const answered = await run(
			(given) =>
				group === null
					? personPropertyValues(spec, given)
					: groupPropertyValues(group, spec, given),
			window,
			{ raw: true, refresh },
			answering,
		);
		return {
			key,
			type,
			...(group === null ? {} : { group_type_index: Number(params.get("group_type_index")) }),
			values: valuesOf(answered),
			meta: withoutUndefined({ ...metaOf(answered), window: undefined }),
		};
	}
	const window = windowOf({ from: one(params, "from", 40), to: one(params, "to", 40) }, "-7d", {
		now,
		weekStart: answering.weekStart,
	});
	const events = eventsOf(params);
	const hidden = written
		? (await written.properties({ type: "event", group_type_index: null })).some(
				(definition) => definition.name === key && definition.hidden,
			)
		: false;
	if (hidden) {
		return {
			key,
			type,
			values: [],
			hidden: true,
			meta: {
				window: { from: UTC.iso(window.from.getTime()), to: UTC.iso(window.to.getTime()) },
				timezone: UTC.name,
				source: "raw",
				cached: false,
				scanned_bytes: 0,
			},
		};
	}
	const spec = { window, key, limit, ...(events ? { events } : {}), ...(search ? { search } : {}) };
	const answered = await run(
		(given) => eventPropertyValues(spec, given),
		window,
		{ raw: true, refresh },
		answering,
	);
	return { key, type, values: valuesOf(answered), meta: metaOf(answered) };
}

function valuesOf(answered: Answered): Array<{ value: string | null; count: number }> {
	return answered.result.rows.map((row) => ({
		value: row.value === null || row.value === undefined ? null : String(row.value),
		count: Number(row.n ?? 0),
	}));
}
