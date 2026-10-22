/**
 * Event and property definitions, written (API.md §4.6): what people say
 * about the events and properties discovery finds, kept in the project's
 * library object (`@plovent/library`) and laid over discovery's lists
 * (`discovery.ts`).
 *
 * A write is PostHog's create and update in one (`PATCH`), keyed by name,
 * its fields read as PostHog's serializers read theirs where they have them
 * (`posthog/api/event_definition.py`, `posthog/taxonomy/
 * property_definition_api.py` at `019dfc5109`), and its tags as
 * `posthog/models/tag.py` keeps them. PostHog's enterprise fields —
 * `description`, `verified`, `hidden`, `owner` — are ordinary fields here.
 *
 * What was written is read by every list, so each location keeps a copy of
 * a kind's whole set for a minute, as it keeps endpoints' definitions
 * (§5.36), and a write drops its location's copy: a change is seen there at
 * once, and elsewhere within the minute.
 *
 * Each change, whoever makes it, is kept in the activity record (§5.45) as
 * an `EventDefinition` or a `PropertyDefinition`, the definition before and
 * after, as a share link's change is: the record is the flags object's and
 * the definition the library's, so the entry is written after the change, and
 * one not written is logged. A change can be put back.
 */

import type { ActivityDraft, ActivityEntry, ActivityNote, ActivityScope } from "@plovent/flags";
import {
	DEFINITION_PROPERTY_TYPES,
	type EventDefinitionChange,
	isRefused,
	type LibraryClient,
	type PropertyDefinitionChange,
	type PropertyKind,
	type PropertyOwner,
	type StoredEventDefinition,
	type StoredPropertyDefinition,
	type Writer,
} from "@plovent/library";
import { tagsOf } from "./actions.ts";
import {
	eventDefinitionJson,
	eventNameOf,
	propertyDefinitionJson,
	propertyKindOf,
	propertyNameOf,
	type WrittenDefinitions,
} from "./discovery.ts";
import {
	booleanField,
	charField,
	choiceField,
	codePoints,
	DRF,
	objectBody,
	onlyFields,
	pythonType,
	refusalError,
} from "./drf.ts";
import type { EndpointCache } from "./endpoints.ts";
import { invalid } from "./errors.ts";
import { one, readParams } from "./params.ts";

/** How long a location keeps what was written: a minute, as it keeps endpoints' definitions. */
export const DEFINITIONS_CACHE_SECONDS = 60;

/** A description's most, in characters as Python counts them. */
export const MAX_DESCRIPTION = 2000;
/** An owner's most: free text naming who answers for an event. */
export const MAX_OWNER = 200;
/** PostHog's `primary_property`: a `CharField(max_length=400)`. */
export const MAX_PRIMARY_PROPERTY = 400;
/** The most tags one definition keeps. */
export const MAX_TAGS = 50;
/** PostHog's `Tag.name`: a `CharField(max_length=255)`, which a tag must fit once normalized. */
export const MAX_TAG = 255;

const eventsKey = (project: string) => `definitions:${project}:events`;
const propertiesKey = (project: string, owner: PropertyOwner) =>
	`definitions:${project}:properties:${owner.type}:${owner.group_type_index ?? -1}`;

/** A kind's whole set, from the location's copy where it has one, else read and kept. */
async function kept<T>(
	cache: EndpointCache | undefined,
	key: string,
	read: () => Promise<T>,
): Promise<T> {
	const copy = cache ? await cache.get(key) : null;
	if (copy !== null && copy !== undefined) return copy as T;
	const fresh = await read();
	await cache?.put(key, fresh, DEFINITIONS_CACHE_SECONDS);
	return fresh;
}

/** What discovery reads of what was written: the library object's, kept a minute by the location. */
export function writtenDefinitions(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
): WrittenDefinitions {
	return {
		events: () => kept(cache, eventsKey(project), () => store.eventDefinitions()),
		properties: (owner) =>
			kept(cache, propertiesKey(project, owner), () => store.propertyDefinitions(owner)),
	};
}

// ---------------------------------------------------------------------------
// The record of changes.

/** Where a definition's change is recorded (§5.45): who made it, and the flags object's record. */
export interface DefinitionRecord {
	/** Who made the change, as the record keeps it; null where the deployment keeps no record. */
	note: ActivityNote | null;
	record?(draft: ActivityDraft): Promise<unknown>;
}

type Stored = StoredEventDefinition | StoredPropertyDefinition;

/**
 * A definition as the record keeps it: what was written, never when or by
 * whom it was last written, which the entry itself says.
 */
function snapshotOf(definition: Stored | null): Record<string, unknown> | null {
	if (!definition) return null;
	const { updated_at: _at, updated_by: _by, ...kept } = definition;
	return kept;
}

/** An event's definition's place in the record: its name. */
const eventItem = (name: string) => ({ scope: "EventDefinition" as const, item_id: name });

/** A property's: whose it is, and its name, `event/$browser`, `group/0/plan`. */
const propertyItem = (owner: PropertyOwner, name: string) => ({
	scope: "PropertyDefinition" as const,
	item_id:
		owner.type === "group" ? `group/${owner.group_type_index}/${name}` : `${owner.type}/${name}`,
});

/**
 * A definition's change kept in the activity record: nothing where nothing
 * changed. The record is the flags object's, the definition the library's:
 * two writes, so a record that fails is logged, and the change stands. The
 * entry's id, where one was made.
 */
async function recorded(
	record: DefinitionRecord | undefined,
	item: { scope: ActivityScope; item_id: string },
	key: string,
	before: Stored | null,
	after: Stored | null,
	now: number,
	reverts?: number,
): Promise<number | null> {
	if (!record?.record || !record.note) return null;
	const was = snapshotOf(before);
	const is = snapshotOf(after);
	if (JSON.stringify(was) === JSON.stringify(is)) return null;
	try {
		const entry = (await record.record({
			at: now,
			...item,
			item_key: key,
			activity: reverts !== undefined ? "reverted" : !was ? "created" : !is ? "deleted" : "updated",
			note: reverts === undefined ? record.note : { ...record.note, reverts },
			before: was,
			after: is,
			before_version: null,
			after_version: null,
			experiment_id: null,
			exposure: "none",
		})) as { id?: unknown } | null | undefined;
		return typeof entry?.id === "number" ? entry.id : null;
	} catch (error) {
		console.error(
			"a definition's change was not recorded",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		return null;
	}
}

// ---------------------------------------------------------------------------
// Reading a write.

/** What PostHog's definitions hold that a write here does not take, each named when sent. */
const NOT_WRITTEN: Record<string, string> = {
	id: "a definition is found by its name, in its path: leave `id` out",
	name: "a definition is named by its path, and a name is not changed: leave `name` out",
	verified_at: "`verified_at` is stamped when `verified` becomes true: leave it out",
	verified_by: "`verified_by` is stamped when `verified` becomes true: leave it out",
	updated_at: "`updated_at` is read only: leave it out",
	updated_by: "`updated_by` is read only: leave it out",
	created_at: "a definition here has no `created_at`: leave it out",
	last_seen_at: "`last_seen_at` is read from the events: leave it out",
	volume_30_day: "`volume_30_day` is counted from the events: leave it out",
	query_usage_30_day: "PostHog's `query_usage_30_day` is deprecated, and not kept here",
	enforcement_mode:
		"events' schemas and their enforcement are not built (§4.6): `enforcement_mode` is not taken",
	is_action: "an action is its own (`/v0/actions`)",
	post_to_slack: "`post_to_slack` is an action's, and actions are their own (`/v0/actions`)",
};

const EVENT_NOT_WRITTEN: Record<string, string> = {
	...NOT_WRITTEN,
	property_type: "an event has no type: its properties do (`PATCH /v0/properties/event/{key}`)",
	is_numerical: "an event is not numerical: its properties may be",
};

const PROPERTY_NOT_WRITTEN: Record<string, string> = {
	...NOT_WRITTEN,
	is_numerical:
		'`is_numerical` follows `property_type`, as PostHog sets it: send `"property_type": "Numeric"`',
	type: "whose property it is, `event`, `person` or `group`, is in its path",
	group_type_index: "a group's property names its group type as `?group_type_index=`",
	owner: "a property has no owner here: its event may (`PATCH /v0/events/{name}`)",
	primary_property: "`primary_property` is an event's (`PATCH /v0/events/{name}`)",
	warehouse_origin: "`warehouse_origin` is read only in PostHog, and not kept here",
};

/**
 * Tags as PostHog keeps them (`tagify`, `normalize_tag_names`): trimmed, in
 * lower case, each once, and none blank; each must fit `Tag.name`'s 255
 * characters once normalized, which lower case can grow past
 * (`services/mcp/tests/unit/event-definition-tag-length.test.ts`).
 */
function tagsField(value: unknown): string[] {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			"tags",
		);
	if (value.length > MAX_TAGS)
		throw invalid("max_length", `Ensure this field has no more than ${MAX_TAGS} elements.`, "tags");
	for (const [i, tag] of value.entries()) {
		if (typeof tag !== "string") throw invalid("invalid", DRF.string, `tags[${i}]`);
		if (codePoints(tag.trim().toLowerCase()) > MAX_TAG)
			throw invalid(
				"max_length",
				`Ensure this field has no more than ${MAX_TAG} characters, trimmed and in lower case.`,
				`tags[${i}]`,
			);
	}
	return tagsOf(value as string[]);
}

/** Text that may be cleared: trimmed, at most `max`, and blank or null as none. */
const clearable = (value: unknown, attr: string, max: number): string | null =>
	charField(value, attr, { max, allowNull: true, allowBlank: true }) || null;

/** The fields both kinds take, as sent. */
function readShared(body: Record<string, unknown>) {
	return {
		...("description" in body
			? { description: clearable(body.description, "description", MAX_DESCRIPTION) }
			: {}),
		...("tags" in body ? { tags: tagsField(body.tags) } : {}),
		...("verified" in body ? { verified: booleanField(body.verified, "verified") as boolean } : {}),
		...("hidden" in body ? { hidden: booleanField(body.hidden, "hidden") as boolean } : {}),
	};
}

/** A change to an event's definition: each field sent, read as PostHog reads it. */
export function readEventChange(raw: unknown): Omit<EventDefinitionChange, keyof Writer> {
	const body = objectBody(raw === undefined ? {} : raw);
	onlyFields(
		body,
		["description", "tags", "verified", "hidden", "owner", "primary_property"],
		"an event's definition",
		EVENT_NOT_WRITTEN,
	);
	return {
		...readShared(body),
		...("owner" in body ? { owner: clearable(body.owner, "owner", MAX_OWNER) } : {}),
		// PostHog's: not blank, null clears (`event_definition.py:227-237`).
		...("primary_property" in body
			? {
					primary_property: charField(body.primary_property, "primary_property", {
						max: MAX_PRIMARY_PROPERTY,
						allowNull: true,
					}),
				}
			: {}),
	};
}

/** A change to a property's definition: each field sent; a type, or null to leave it to inference. */
export function readPropertyChange(raw: unknown): Omit<PropertyDefinitionChange, keyof Writer> {
	const body = objectBody(raw === undefined ? {} : raw);
	onlyFields(
		body,
		["description", "tags", "verified", "hidden", "property_type"],
		"a property's definition",
		PROPERTY_NOT_WRITTEN,
	);
	return {
		...readShared(body),
		...("property_type" in body
			? {
					property_type:
						body.property_type === null
							? null
							: choiceField(body.property_type, DEFINITION_PROPERTY_TYPES, "property_type"),
				}
			: {}),
	};
}

// ---------------------------------------------------------------------------
// Events.

/**
 * `PATCH /v0/events/{name}`: the fields sent written over what is written
 * about the event, the definition made if nothing was, as PostHog's create
 * and update would. What is written answers, without the tables' counts.
 */
export async function writeEventDefinition(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
	name: string,
	raw: unknown,
	writer: Writer,
	record?: DefinitionRecord,
) {
	eventNameOf(name);
	const change = readEventChange(raw);
	const outcome = await store.writeEventDefinition(name, { ...change, ...writer });
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	await cache?.drop(eventsKey(project));
	await recorded(record, eventItem(name), name, outcome.before, outcome.definition, writer.now);
	return eventDefinitionJson(name, outcome.definition);
}

/**
 * `DELETE /v0/events/{name}`: what was written about the event forgotten,
 * whether or not anything was. The name stays listed while events carry it.
 */
export async function forgetEventDefinition(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
	name: string,
	record?: DefinitionRecord & { now: number },
): Promise<void> {
	eventNameOf(name);
	const forgotten = await store.forgetEventDefinition(name);
	await cache?.drop(eventsKey(project));
	if (record) await recorded(record, eventItem(name), name, forgotten, null, record.now);
}

// ---------------------------------------------------------------------------
// Properties.

/**
 * Whose property a path and its query name: an event's, a person's, or a
 * group type's, by `group_type_index`, 0 to 4, which only a group's takes.
 */
export function ownerOf(url: URL, kind: string): PropertyOwner {
	const params = readParams(url, ["group_type_index"]);
	const type: PropertyKind = propertyKindOf(kind);
	const given = one(params, "group_type_index", 1);
	if (type !== "group") {
		if (given !== undefined)
			throw invalid(
				"invalid_value",
				"`group_type_index` is for a group's properties, `group`",
				"group_type_index",
			);
		return { type, group_type_index: null };
	}
	if (given === undefined)
		throw invalid(
			"missing_field",
			"`group_type_index` names the group type whose property this is: `GET /v0/group_types` lists them",
			"group_type_index",
		);
	if (!/^[0-4]$/.test(given))
		throw invalid("invalid_value", "`group_type_index` must be 0 to 4", "group_type_index");
	return { type, group_type_index: Number(given) };
}

/**
 * `PATCH /v0/properties/{type}/{key}`: the fields sent written over what is
 * written about the property, made if nothing was. Its type, written, is
 * what discovery says and what `is_numerical` follows; what a question
 * counts it does not change (§4.6).
 */
export async function writePropertyDefinition(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
	owner: PropertyOwner,
	key: string,
	raw: unknown,
	writer: Writer,
	record?: DefinitionRecord,
) {
	propertyNameOf(owner.type, key);
	const change = readPropertyChange(raw);
	const outcome = await store.writePropertyDefinition(owner, key, { ...change, ...writer });
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	await cache?.drop(propertiesKey(project, owner));
	await recorded(
		record,
		propertyItem(owner, key),
		key,
		outcome.before,
		outcome.definition,
		writer.now,
	);
	return propertyDefinitionJson(outcome.definition);
}

/** `DELETE /v0/properties/{type}/{key}`: what was written about the property forgotten. */
export async function forgetPropertyDefinition(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
	owner: PropertyOwner,
	key: string,
	record?: DefinitionRecord & { now: number },
): Promise<void> {
	propertyNameOf(owner.type, key);
	const forgotten = await store.forgetPropertyDefinition(owner, key);
	await cache?.drop(propertiesKey(project, owner));
	if (record) await recorded(record, propertyItem(owner, key), key, forgotten, null, record.now);
}

// ---------------------------------------------------------------------------
// Putting a change back.

/** What putting a definition's change back is given: the library, and who puts it back. */
export interface DefinitionRevert {
	store: LibraryClient;
	cache: EndpointCache | undefined;
	project: string;
	writer: Writer;
	record: DefinitionRecord;
}

/** Whose property an entry's snapshot is. */
function ownerIn(entry: ActivityEntry): PropertyOwner {
	const was = (entry.before ?? entry.after) as Partial<StoredPropertyDefinition> | null;
	const type = was?.type ?? "event";
	return { type, group_type_index: type === "group" ? (was?.group_type_index ?? 0) : null };
}

/** The definition an entry is of, as it is written now: null where nothing is. */
async function currentOf(store: LibraryClient, entry: ActivityEntry): Promise<Stored | null> {
	const listed =
		entry.scope === "EventDefinition"
			? await store.eventDefinitions()
			: await store.propertyDefinitions(ownerIn(entry));
	return listed.find((one) => one.name === entry.item_key) ?? null;
}

/**
 * Whether an entry's definition was written since, as the record would say
 * it: what putting it back is refused for, unless forced.
 */
export async function definitionChangedSince(
	store: LibraryClient,
	entry: ActivityEntry,
): Promise<boolean> {
	const now = JSON.stringify(snapshotOf(await currentOf(store, entry)));
	return now !== JSON.stringify(entry.after ?? null);
}

/** The fields a write takes back from a snapshot: what was written, never its stamps. */
function fieldsOf(scope: ActivityScope, was: Record<string, unknown>) {
	const shared = {
		description: (was.description as string | null | undefined) ?? null,
		tags: (was.tags as string[] | undefined) ?? [],
		verified: was.verified === true,
		hidden: was.hidden === true,
	};
	return scope === "EventDefinition"
		? {
				...shared,
				owner: (was.owner as string | null | undefined) ?? null,
				primary_property: (was.primary_property as string | null | undefined) ?? null,
			}
		: {
				...shared,
				property_type:
					(was.property_type as StoredPropertyDefinition["property_type"] | undefined) ?? null,
			};
}

/**
 * An entry's definition written back as it was before: one it made is
 * forgotten, one it forgot written again, a change written back field by
 * field. A verification put back is stamped as the reverter's, as any
 * verifying write is. What it is after, and the entry it made, where the
 * record kept one.
 */
export async function restoreDefinition(
	r: DefinitionRevert,
	entry: ActivityEntry,
): Promise<{ after: Record<string, unknown> | null; entry: number | null }> {
	const owner = ownerIn(entry);
	const event = entry.scope === "EventDefinition";
	const item = event ? eventItem(entry.item_key) : propertyItem(owner, entry.item_key);
	const forget = () =>
		r.cache?.drop(event ? eventsKey(r.project) : propertiesKey(r.project, owner));
	const before = entry.before ?? null;
	if (before === null) {
		const forgotten = event
			? await r.store.forgetEventDefinition(entry.item_key)
			: await r.store.forgetPropertyDefinition(owner, entry.item_key);
		await forget();
		const made = await recorded(
			r.record,
			item,
			entry.item_key,
			forgotten,
			null,
			r.writer.now,
			entry.id,
		);
		return { after: null, entry: made };
	}
	const outcome = event
		? await r.store.writeEventDefinition(entry.item_key, {
				...fieldsOf(entry.scope, before),
				...r.writer,
			})
		: await r.store.writePropertyDefinition(owner, entry.item_key, {
				...fieldsOf(entry.scope, before),
				...r.writer,
			});
	if (isRefused(outcome)) throw refusalError(outcome.refused);
	await forget();
	const made = await recorded(
		r.record,
		item,
		entry.item_key,
		outcome.before,
		outcome.definition,
		r.writer.now,
		entry.id,
	);
	return { after: snapshotOf(outcome.definition), entry: made };
}
