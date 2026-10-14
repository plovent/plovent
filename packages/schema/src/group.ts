/**
 * Groups, PostHog's way: a company, a workspace, an account — something a
 * person belongs to, whose properties events are grouped and filtered by.
 *
 * A group is named by a type and a key (`company`, `acme-inc`), and only
 * `$groupidentify` writes one: its `$group_set` merges into the group's
 * properties, last value wins, and a value that has not changed writes
 * nothing. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `upsertGroup` and
 * `validateGroupSet` in nodejs/src/ingestion/common/steps/event-processing/
 * process-groups-step.ts, `calculateUpdate` in ingestion/common/groups/
 * group-update.ts, and the table of posthog/models/group/sql.py.
 */

import type { Properties } from "./person.ts";

/** What one `$groupidentify` asks of its group. */
export interface GroupStep {
	/** The event's timestamp, epoch ms: a new group is created at it. */
	timestamp: number;
	/** `$group_set`: overwrite, key by key. */
	set: Properties;
}

/** A group as the `groups` table holds it, one row per version. */
export interface GroupVersion {
	project_id: string;
	/** `$group_type`: `company`, `workspace`, whatever the SDK called it. */
	group_type: string;
	/** `$group_key`: the group's id within its type. */
	group_key: string;
	/** JSON. The group's properties as of this version. */
	properties: string;
	/** Epoch ms: the first `$groupidentify` that named it. */
	created_at: number;
	/** Highest version for a type and key is the group as it is now. */
	version: number;
}

/**
 * A group key as PostHog stores it: whatever was sent, as a string, with NUL
 * replaced (`sanitizeString`, nodejs/src/common/utils/db/utils.ts). Empty
 * means the event named no group, and nothing is written.
 */
export function groupKeyOf(value: unknown): string {
	if (value === null || value === undefined) return "";
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return (text ?? "").replaceAll("\u0000", "�");
}

/**
 * Whether `$group_set` is something a group can be updated from. PostHog drops
 * the event when it is present and not a plain object — an array or a string
 * would reach its Postgres as invalid JSON — and treats absent as empty.
 */
export function isGroupSet(value: unknown): value is Properties {
	return (
		value === null || value === undefined || (typeof value === "object" && !Array.isArray(value))
	);
}
