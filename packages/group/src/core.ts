/**
 * GroupRecord — one group's properties, and what is waiting to be delivered.
 *
 * Small beside a person: a group never merges, has no distinct ids and no
 * overrides. All it does is take `$group_set` from each `$groupidentify`,
 * merge it in, and keep a version so the table's latest row is the group as it
 * is now.
 *
 * Every method here is synchronous. A Durable Object runs one call at a time
 * and commits what it wrote when the call returns without awaiting, so a merge
 * and the version it produced land together or not at all, whichever of its
 * pool's cells the call is for.
 *
 * PostHog's rules, ported (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `calculateUpdate` in
 * nodejs/src/ingestion/common/groups/group-update.ts and `upsertGroup` in
 * steps/event-processing/process-groups-step.ts.
 */

import { PERSON_PROPERTIES_MAX_BYTES } from "@plovent/ingest";
import { type GroupVersion, type Properties, storedJson, utf8Bytes } from "@plovent/schema";

/** The group, as its cell holds it (`cell.ts`). */
export interface GroupRow {
	project_id: string;
	group_type: string;
	group_key: string;
	/** JSON. */
	properties: string;
	created_at: number;
	version: number;
	/** The highest version a stream has taken. */
	delivered_version: number;
}

export interface GroupStorage {
	read(): GroupRow | null;
	write(row: GroupRow): void;
}

export interface IdentifyResult {
	/** Whether anything changed, and so whether a version was written. */
	changed: boolean;
	version: number;
}

export interface Description {
	group: GroupRow | null;
	pending: GroupVersion | null;
}

export class GroupRecord {
	private readonly storage: GroupStorage;

	constructor(storage: GroupStorage) {
		this.storage = storage;
	}

	/**
	 * Merge one `$groupidentify` in. A key already holding the same value is
	 * not a change: PostHog compares deeply, because an object property arrives
	 * as a fresh parse on every event and comparing references would write a
	 * version for every event a group is named in.
	 */
	identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		setJson: string,
		timestamp: number,
	): IdentifyResult {
		const set = parse(setJson);
		const existing = this.storage.read();
		const properties: Properties = existing ? parse(existing.properties) : {};

		let changed = existing === null;
		for (const [key, value] of Object.entries(set)) {
			if (!(key in properties) || !same(properties[key], value)) {
				properties[key] = value;
				changed = true;
			}
		}

		if (!changed) return { changed: false, version: existing?.version ?? 0 };

		const version = (existing?.version ?? 0) + 1;
		const row: GroupRow = {
			project_id: existing?.project_id ?? projectId,
			group_type: existing?.group_type ?? groupType,
			group_key: existing?.group_key ?? groupKey,
			properties: storedJson(properties),
			// A group is created at the event that first named it, and keeps that
			// time however often it is identified again.
			created_at: existing?.created_at ?? timestamp,
			version,
			delivered_version: existing?.delivered_version ?? 0,
		};
		if (!fits(row, existing)) {
			// Past what it may hold, a group is kept as it was, the identify refused whole, as
			// PostHog rejects a person's update past its limit; a new one is made without the
			// properties.
			if (existing) return { changed: false, version: existing.version };
			row.properties = "{}";
		}
		this.storage.write(row);
		return { changed: true, version };
	}

	/** The version waiting for the `groups` stream, if one is. */
	pending(): GroupVersion | null {
		const row = this.storage.read();
		if (!row || row.version <= row.delivered_version) return null;
		return {
			project_id: row.project_id,
			group_type: row.group_type,
			group_key: row.group_key,
			properties: row.properties,
			created_at: row.created_at,
			version: row.version,
		};
	}

	/** What a stream took. A later version, written since, still waits. */
	delivered(version: number): void {
		const row = this.storage.read();
		if (!row || version <= row.delivered_version) return;
		this.storage.write({ ...row, delivered_version: version });
	}

	describe(): Description {
		return { group: this.storage.read(), pending: this.pending() };
	}
}

/**
 * Whether a group's properties are within what a person's are held to,
 * `PERSON_PROPERTIES_MAX_BYTES`: PostHog's 512 KB for a person's, which a
 * group's grow past as a person's did, one `$group_set` at a time. One that
 * held more before there was a cap keeps it and takes no more: an identify
 * that leaves it no larger than it was is taken, so a shorter value shrinks
 * it. Its row, the properties and a few short columns, is then far within a
 * Durable Object's 2 MB.
 */
function fits(row: GroupRow, was: GroupRow | null): boolean {
	const most = Math.max(PERSON_PROPERTIES_MAX_BYTES, was ? utf8Bytes(was.properties) : 0);
	return utf8Bytes(row.properties) <= most;
}

function parse(json: string): Properties {
	try {
		const value: unknown = JSON.parse(json);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Properties)
			: {};
	} catch {
		return {};
	}
}

/**
 * Deep equality, as PostHog compares a group's properties. Values here are
 * whatever JSON carried, so comparing their serialized form is the same
 * question, and key order is the order the SDK sent — a reordered object
 * counts as a change, which costs a version and loses nothing.
 */
function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}
