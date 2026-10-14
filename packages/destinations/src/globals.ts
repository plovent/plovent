/**
 * The globals a destination reads, built from a stored event as PostHog
 * builds them from a ClickHouse row (`nodejs/src/cdp/utils.ts`,
 * `convertToHogFunctionInvocationGlobals`), and the row-shaped globals its
 * filters read (`nodejs/src/cdp/utils/hog-function-filtering.ts`,
 * `convertToHogFunctionFilterGlobal`), both at `6e7cc9f`.
 *
 * A stored event is not PostHog's row: ingest moves some properties into
 * columns (`EVENTS_VIEW`). They are put back here, so a template reading
 * `event.properties.$current_url` reads what the SDK sent.
 */

import { EVENTS_VIEW, type Event } from "@plovent/schema";
import type { GroupGlobals, InvocationGlobals, PersonGlobals } from "./types.ts";

/** PostHog's default person display name properties (`PERSON_DEFAULT_DISPLAY_NAME_PROPERTIES`). */
export const PERSON_DISPLAY_NAME_PROPERTIES = ["email", "name", "username"];

/** A person's display name: the first of the display properties set, else the distinct id. */
export function personDisplayName(distinctId: string, properties: Record<string, unknown>): string {
	const key = PERSON_DISPLAY_NAME_PROPERTIES.find((name) => properties?.[name]);
	const value = key === undefined ? undefined : properties[key];
	const identifier = typeof value !== "string" ? JSON.stringify(value) : value;
	return (identifier || String(distinctId)).trim();
}

function parseObject(text: string | null | undefined): Record<string, unknown> {
	if (!text) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/**
 * An event's properties as the SDK sent them: the stored JSON with each
 * property ingest moved into a column put back. The element chain is not a
 * property here, as PostHog's ingestion removes it from them too.
 */
export function wireProperties(event: Event): Record<string, unknown> {
	const properties = parseObject(event.properties);
	for (const column of EVENTS_VIEW) {
		const name = column.holds?.[0];
		if (name === undefined || column.stored === "elements_chain") continue;
		const value = event[column.stored];
		if (value === null || value === undefined) continue;
		properties[name] = column.stored === "groups" ? parseObject(value as string) : value;
	}
	return properties;
}

export interface GlobalsContext {
	project: { id: string; name: string };
	/** Where links in the globals point: the deployment's public origin. */
	siteUrl: string;
	/** The event's groups, with their types' indexes and their properties, where known. */
	groups?: Record<string, GroupGlobals>;
}

/** A stored event as the globals a function reads. */
export function invocationGlobals(event: Event, context: GlobalsContext): InvocationGlobals {
	const projectUrl = `${context.siteUrl}/project/${context.project.id}`;
	const timestamp = new Date(event.timestamp).toISOString();
	let person: PersonGlobals | undefined;
	if (event.person_id) {
		const properties = parseObject(event.person_properties);
		person = {
			id: event.person_id,
			properties,
			name: personDisplayName(event.distinct_id, properties),
			url: `${projectUrl}/person/${encodeURIComponent(event.distinct_id)}`,
		};
	}
	const globals: InvocationGlobals = {
		project: { id: context.project.id, name: context.project.name, url: projectUrl },
		event: {
			uuid: event.event_id,
			event: event.event,
			elements_chain: event.elements_chain ?? "",
			distinct_id: event.distinct_id,
			properties: wireProperties(event),
			timestamp,
			captured_at: new Date(event.ingested_at).toISOString(),
			url: `${projectUrl}/events/${encodeURIComponent(event.event_id)}/${encodeURIComponent(timestamp)}`,
		},
	};
	if (person) globals.person = person;
	if (context.groups && Object.keys(context.groups).length > 0) globals.groups = context.groups;
	return globals;
}

/** Each group of an event, as the globals name it, from its `{type: key}` map and the types' indexes. */
export function groupGlobals(
	groups: Record<string, unknown>,
	groupTypes: Record<string, string>,
	projectUrl: string,
	properties: (type: string, key: string) => Record<string, unknown> = () => ({}),
): Record<string, GroupGlobals> {
	const indexOf = new Map(Object.entries(groupTypes).map(([index, type]) => [type, Number(index)]));
	const out: Record<string, GroupGlobals> = {};
	for (const [type, key] of Object.entries(groups)) {
		const index = indexOf.get(type);
		if (index === undefined || typeof key !== "string" || key === "") continue;
		out[type] = {
			id: key,
			type,
			index,
			url: `${projectUrl}/groups/${index}/${encodeURIComponent(key)}`,
			properties: properties(type, key),
		};
	}
	return out;
}

/** What a destination's filters read: an event as a ClickHouse row (`HogFunctionFilterGlobals`). */
export interface FilterGlobals {
	event: string;
	uuid: string;
	timestamp: string;
	elements_chain: string;
	elements_chain_href: string;
	elements_chain_texts: string[];
	elements_chain_ids: string[];
	elements_chain_elements: string[];
	properties: Record<string, unknown>;
	distinct_id: string;
	person: { id: string; properties: Record<string, unknown> } | null;
	pdi: {
		distinct_id: string;
		person_id: string;
		person: { id: string; properties: Record<string, unknown> };
	} | null;
	$group_0: string | null;
	$group_1: string | null;
	$group_2: string | null;
	$group_3: string | null;
	$group_4: string | null;
	group_0: { properties: Record<string, unknown> };
	group_1: { properties: Record<string, unknown> };
	group_2: { properties: Record<string, unknown> };
	group_3: { properties: Record<string, unknown> };
	group_4: { properties: Record<string, unknown> };
	variables: Record<string, unknown>;
}

// The element chain's materialized columns, as ClickHouse derives them.
const HREF = /(?::|")href="(.*?)"/;
const TEXT = /(?::|")text="(.*?)"/g;
const ATTR_ID = /(?::|")attr_id="(.*?)"/g;
const ELEMENT = /(?:^|;)(a|button|form|input|select|textarea|label)(?:\.|$|:)/g;

function distinctMatches(pattern: RegExp, text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(pattern)) found.add(match[1] ?? "");
	return [...found];
}

/** The globals as a filter reads them (`convertToHogFunctionFilterGlobal`). */
export function filterGlobals(
	globals: Pick<InvocationGlobals, "event" | "person" | "groups">,
): FilterGlobals {
	const properties = globals.event.properties ?? {};
	const elementsChain = globals.event.elements_chain ?? (properties.$elements_chain as string);
	const person = globals.person
		? { id: globals.person.id, properties: globals.person.properties }
		: null;
	const response: FilterGlobals = {
		event: globals.event.event,
		uuid: globals.event.uuid,
		elements_chain: elementsChain,
		elements_chain_href: "",
		elements_chain_texts: [],
		elements_chain_ids: [],
		elements_chain_elements: [],
		timestamp: globals.event.timestamp,
		properties,
		person,
		pdi: person
			? { distinct_id: globals.event.distinct_id, person_id: person.id, person: { ...person } }
			: null,
		distinct_id: globals.event.distinct_id,
		$group_0: null,
		$group_1: null,
		$group_2: null,
		$group_3: null,
		$group_4: null,
		group_0: { properties: {} },
		group_1: { properties: {} },
		group_2: { properties: {} },
		group_3: { properties: {} },
		group_4: { properties: {} },
		variables: {},
	};
	const slots = response as unknown as Record<string, unknown>;
	for (const group of Object.values(globals.groups ?? {})) {
		if (`group_${group.index}` in response)
			slots[`group_${group.index}`] = { properties: group.properties };
		if (`$group_${group.index}` in response) slots[`$group_${group.index}`] = group.id;
	}
	if (elementsChain) {
		// Worked out when a filter first reads them, as PostHog's are.
		const cache: Partial<Record<string, unknown>> = {};
		const lazy = (key: string, compute: () => unknown) => ({
			get: () => {
				if (!(key in cache)) cache[key] = compute();
				return cache[key];
			},
			enumerable: true,
		});
		Object.defineProperties(response, {
			elements_chain_href: lazy("href", () => HREF.exec(elementsChain)?.[1] ?? ""),
			elements_chain_texts: lazy("texts", () => distinctMatches(TEXT, elementsChain)),
			elements_chain_ids: lazy("ids", () => distinctMatches(ATTR_ID, elementsChain)),
			elements_chain_elements: lazy("elements", () => distinctMatches(ELEMENT, elementsChain)),
		});
	}
	return response;
}
