/**
 * Event and property definitions (API.md §4.6): what people write about the
 * events and properties discovery finds. A description, tags, whether the
 * team vouches for one (`verified`) or keeps it out of pickers (`hidden`);
 * an event's owner and primary property; a property's type. These are the
 * fields of PostHog's `EventDefinition` and `PropertyDefinition` and of
 * their enterprise children (`products/event_definitions/backend/models/`,
 * `posthog/api/event_definition.py` and
 * `posthog/taxonomy/property_definition_api.py`, at `019dfc5109`), kept as
 * plovent's own: nothing here is PostHog's enterprise code, which was never
 * read.
 *
 * Keyed by name, as questions name them: an event by its name; a property
 * by whose it is (an event's, a person's, or a group type's by its index)
 * and its name, PostHog's unique key. A row holds only what was written.
 * The tables stay the source of names, volumes and inferred types, and
 * discovery lays these over them.
 *
 * PostHog's rules, kept: `verified` and `hidden` exclude each other (both
 * sent true is refused in PostHog's words; setting one clears the other);
 * verifying stamps who and when, and unverifying clears both.
 */

import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

/** The definitions' tables, as the ninth migration makes them. */
export const DEFINITION_TABLES: readonly string[] = [
	`CREATE TABLE event_definitions (
		name TEXT PRIMARY KEY,
		description TEXT,
		tags TEXT NOT NULL DEFAULT '[]',
		verified INTEGER NOT NULL DEFAULT 0,
		verified_at INTEGER,
		verified_by TEXT,
		hidden INTEGER NOT NULL DEFAULT 0,
		owner TEXT,
		primary_property TEXT,
		updated_at INTEGER NOT NULL,
		updated_by TEXT
	)`,
	// A group's property by its type's index; -1 for an event's or a person's, as PostHog keys them.
	`CREATE TABLE property_definitions (
		type TEXT NOT NULL,
		group_type_index INTEGER NOT NULL,
		name TEXT NOT NULL,
		property_type TEXT,
		description TEXT,
		tags TEXT NOT NULL DEFAULT '[]',
		verified INTEGER NOT NULL DEFAULT 0,
		verified_at INTEGER,
		verified_by TEXT,
		hidden INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL,
		updated_by TEXT,
		PRIMARY KEY (type, group_type_index, name)
	)`,
];

/** PostHog's five property types (`products/event_definitions/backend/property_type.py`). */
export const DEFINITION_PROPERTY_TYPES = [
	"DateTime",
	"String",
	"Numeric",
	"Boolean",
	"Duration",
] as const;
export type DefinitionPropertyType = (typeof DEFINITION_PROPERTY_TYPES)[number];

/** Whose properties: PostHog's `PropertyDefinition.Type`, less `session`, whose are fixed. */
export const PROPERTY_KINDS = ["event", "person", "group"] as const;
export type PropertyKind = (typeof PROPERTY_KINDS)[number];

/** Whose a property is: an event's, a person's, or a group type's, by its index. */
export interface PropertyOwner {
	type: PropertyKind;
	/** A group type's index, 0 to 4; null for an event's or a person's. */
	group_type_index: number | null;
}

/**
 * The most definitions of a kind a project keeps written: every list reads
 * its kind's whole set, so it is bounded.
 */
export const MAX_DEFINITIONS = 10_000;

/** What both kinds hold. */
interface WrittenFields {
	description: string | null;
	/** Trimmed, in lower case, each once, sorted. */
	tags: string[];
	verified: boolean;
	/** Epoch ms; null unless verified. */
	verified_at: number | null;
	/** The token's id, or `oauth:<id>`; null unless verified. */
	verified_by: string | null;
	hidden: boolean;
	/** Epoch ms of the last write. */
	updated_at: number;
	updated_by: string | null;
}

export interface StoredEventDefinition extends WrittenFields {
	name: string;
	/** Who answers for the event, as free text. */
	owner: string | null;
	/** The one property a client shows beside the event, PostHog's `primary_property`. */
	primary_property: string | null;
}

export interface StoredPropertyDefinition extends WrittenFields, PropertyOwner {
	name: string;
	/** The type written; null leaves it to what discovery infers. */
	property_type: DefinitionPropertyType | null;
}

/** A write: each field sent, and only those. */
export interface EventDefinitionChange extends Writer {
	description?: string | null;
	tags?: string[];
	verified?: boolean;
	hidden?: boolean;
	owner?: string | null;
	primary_property?: string | null;
}

export interface PropertyDefinitionChange extends Writer {
	description?: string | null;
	tags?: string[];
	verified?: boolean;
	hidden?: boolean;
	property_type?: DefinitionPropertyType | null;
}

/** A write's outcome: the definition as written, and as it was before, null where none was (API.md §5.45's record). */
export type EventDefinitionOutcome = Outcome<{
	definition: StoredEventDefinition;
	before: StoredEventDefinition | null;
}>;
export type PropertyDefinitionOutcome = Outcome<{
	definition: StoredPropertyDefinition;
	before: StoredPropertyDefinition | null;
}>;

interface WrittenRow extends Record<string, SqlStorageValue> {
	description: string | null;
	tags: string;
	verified: number;
	verified_at: number | null;
	verified_by: string | null;
	hidden: number;
	updated_at: number;
	updated_by: string | null;
}

interface EventRow extends WrittenRow {
	name: string;
	owner: string | null;
	primary_property: string | null;
}

interface PropertyRow extends WrittenRow {
	type: string;
	group_type_index: number;
	name: string;
	property_type: string | null;
}

const fieldsOf = (row: WrittenRow): WrittenFields => ({
	description: row.description,
	tags: parsed<string[]>(row.tags, []),
	verified: row.verified === 1,
	verified_at: row.verified_at,
	verified_by: row.verified_by,
	hidden: row.hidden === 1,
	updated_at: row.updated_at,
	updated_by: row.updated_by,
});

const eventOf = (row: EventRow): StoredEventDefinition => ({
	name: row.name,
	...fieldsOf(row),
	owner: row.owner,
	primary_property: row.primary_property,
});

const propertyOf = (row: PropertyRow): StoredPropertyDefinition => ({
	type: row.type as PropertyKind,
	group_type_index: row.group_type_index < 0 ? null : row.group_type_index,
	name: row.name,
	property_type: row.property_type as DefinitionPropertyType | null,
	...fieldsOf(row),
});

/** The index a property is kept under: -1 for an event's or a person's. */
const indexOf = (owner: PropertyOwner): number =>
	owner.type === "group" ? (owner.group_type_index ?? -1) : -1;

/** A field of a change, sent: `undefined` is not sent; `null` clears. */
const sent = <T>(value: T | undefined, current: T): T => (value === undefined ? current : value);

/**
 * PostHog's rules for `verified` and `hidden` over what is written now and
 * what is sent: both sent true refused, as its serializers refuse it
 * (`event_definition.py:280-282`, `property_definition_api.py:557-559`);
 * hiding unverifies and verifying unhides (`property_definition_api.py:
 * 565-569`); verifying stamps who and when, unverifying clears both
 * (`event_definition.py:933-940`). A definition already verified keeps its
 * stamps when it is verified again.
 */
function vouched(
	current: WrittenFields | null,
	change: { verified?: boolean; hidden?: boolean } & Writer,
	what: "event" | "property",
): Pick<WrittenFields, "verified" | "verified_at" | "verified_by" | "hidden"> {
	if (change.hidden === true && change.verified === true)
		throw refuse(
			400,
			"invalid_value",
			`A${what === "event" ? "n" : ""} ${what} cannot be both hidden and verified`,
		);
	let verified = sent(change.verified, current?.verified ?? false);
	let hidden = sent(change.hidden, current?.hidden ?? false);
	if (change.hidden === true) verified = false;
	else if (change.verified === true) hidden = false;
	if (!verified) return { verified, verified_at: null, verified_by: null, hidden };
	if (current?.verified)
		return { verified, verified_at: current.verified_at, verified_by: current.verified_by, hidden };
	return { verified, verified_at: change.now, verified_by: change.by, hidden };
}

const tagsText = (tags: readonly string[]): string => JSON.stringify(tags);

/**
 * The definitions' reads and writes, over the object's SQL: each write one
 * transaction.
 */
export class Definitions {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	// ---- Events --------------------------------------------------------------

	/** Every event definition written, by name. */
	events(): StoredEventDefinition[] {
		return this.sql
			.exec<EventRow>("SELECT * FROM event_definitions ORDER BY name")
			.toArray()
			.map(eventOf);
	}

	event(name: string): StoredEventDefinition | null {
		const row = this.sql
			.exec<EventRow>("SELECT * FROM event_definitions WHERE name = ?", name)
			.toArray()[0];
		return row ? eventOf(row) : null;
	}

	/**
	 * The fields sent, written over what is written about the event: the
	 * definition made if nothing was, PostHog's create and update in one.
	 */
	writeEvent(name: string, change: EventDefinitionChange): EventDefinitionOutcome {
		return written(this.transact, () => {
			const current = this.event(name);
			if (!current) this.room("event_definitions", "event", "DELETE /v0/events/{name}");
			const next: StoredEventDefinition = {
				name,
				description: sent(change.description, current?.description ?? null),
				tags: sent(change.tags, current?.tags ?? []),
				...vouched(current, change, "event"),
				owner: sent(change.owner, current?.owner ?? null),
				primary_property: sent(change.primary_property, current?.primary_property ?? null),
				updated_at: change.now,
				updated_by: change.by,
			};
			this.sql.exec(
				`INSERT INTO event_definitions (name, description, tags, verified, verified_at,
					verified_by, hidden, owner, primary_property, updated_at, updated_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (name) DO UPDATE SET description = excluded.description,
					tags = excluded.tags, verified = excluded.verified,
					verified_at = excluded.verified_at, verified_by = excluded.verified_by,
					hidden = excluded.hidden, owner = excluded.owner,
					primary_property = excluded.primary_property, updated_at = excluded.updated_at,
					updated_by = excluded.updated_by`,
				name,
				next.description,
				tagsText(next.tags),
				next.verified ? 1 : 0,
				next.verified_at,
				next.verified_by,
				next.hidden ? 1 : 0,
				next.owner,
				next.primary_property,
				next.updated_at,
				next.updated_by,
			);
			return { definition: this.event(name) as StoredEventDefinition, before: current };
		});
	}

	/** What was written about the event forgotten: what it was, or null where nothing was. */
	forgetEvent(name: string): StoredEventDefinition | null {
		return this.transact(() => {
			const had = this.event(name);
			if (had) this.sql.exec("DELETE FROM event_definitions WHERE name = ?", name);
			return had;
		});
	}

	// ---- Properties ----------------------------------------------------------

	/** Every property definition written of one owner's, by name. */
	properties(owner: PropertyOwner): StoredPropertyDefinition[] {
		return this.sql
			.exec<PropertyRow>(
				"SELECT * FROM property_definitions WHERE type = ? AND group_type_index = ? ORDER BY name",
				owner.type,
				indexOf(owner),
			)
			.toArray()
			.map(propertyOf);
	}

	property(owner: PropertyOwner, name: string): StoredPropertyDefinition | null {
		const row = this.sql
			.exec<PropertyRow>(
				"SELECT * FROM property_definitions WHERE type = ? AND group_type_index = ? AND name = ?",
				owner.type,
				indexOf(owner),
				name,
			)
			.toArray()[0];
		return row ? propertyOf(row) : null;
	}

	/** The fields sent, written over what is written about the property, made if nothing was. */
	writeProperty(
		owner: PropertyOwner,
		name: string,
		change: PropertyDefinitionChange,
	): PropertyDefinitionOutcome {
		return written(this.transact, () => {
			const current = this.property(owner, name);
			if (!current)
				this.room("property_definitions", "property", "DELETE /v0/properties/{type}/{key}");
			const next = {
				property_type: sent(change.property_type, current?.property_type ?? null),
				description: sent(change.description, current?.description ?? null),
				tags: sent(change.tags, current?.tags ?? []),
				...vouched(current, change, "property"),
			};
			this.sql.exec(
				`INSERT INTO property_definitions (type, group_type_index, name, property_type,
					description, tags, verified, verified_at, verified_by, hidden, updated_at, updated_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (type, group_type_index, name) DO UPDATE SET
					property_type = excluded.property_type, description = excluded.description,
					tags = excluded.tags, verified = excluded.verified,
					verified_at = excluded.verified_at, verified_by = excluded.verified_by,
					hidden = excluded.hidden, updated_at = excluded.updated_at,
					updated_by = excluded.updated_by`,
				owner.type,
				indexOf(owner),
				name,
				next.property_type,
				next.description,
				tagsText(next.tags),
				next.verified ? 1 : 0,
				next.verified_at,
				next.verified_by,
				next.hidden ? 1 : 0,
				change.now,
				change.by,
			);
			return {
				definition: this.property(owner, name) as StoredPropertyDefinition,
				before: current,
			};
		});
	}

	/** What was written about the property forgotten: what it was, or null where nothing was. */
	forgetProperty(owner: PropertyOwner, name: string): StoredPropertyDefinition | null {
		return this.transact(() => {
			const had = this.property(owner, name);
			if (had)
				this.sql.exec(
					"DELETE FROM property_definitions WHERE type = ? AND group_type_index = ? AND name = ?",
					owner.type,
					indexOf(owner),
					name,
				);
			return had;
		});
	}

	/** Room for one more of a kind, or the refusal that says how to make some. */
	private room(table: string, what: string, forget: string): void {
		const count =
			this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).toArray()[0]?.n ?? 0;
		if (count >= MAX_DEFINITIONS)
			throw refuse(
				400,
				"invalid_value",
				`this project keeps at most ${MAX_DEFINITIONS.toLocaleString("en-US")} written ${what} definitions: forget one first, with \`${forget}\``,
			);
	}
}
