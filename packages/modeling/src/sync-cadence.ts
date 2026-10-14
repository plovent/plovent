/**
 * A view's `sync_frequency`, as PostHog's saved-query API reads and writes
 * it (`products/data_warehouse/backend/presentation/views/saved_query/
 * sync_cadence.py` at `938cae8f0d`, MIT, and the frequencies of
 * `products/warehouse_sources/backend/models/external_data_schema.py`): its
 * choices, their intervals, and the `sync_frequency_bounds` a picker
 * renders, each option allowed or blocked by a named source or consumer.
 *
 * PostHog still reads `1min` and `5min` from old callers, as `15min`;
 * nothing sends them here, so they are no choice.
 */

import type { BlockedBy } from "./freshness.ts";
import { humanizeCadence } from "./freshness.ts";
import type { ViewFrequencyBounds } from "./node-frequency.ts";
import { pythonTimedelta } from "./python.ts";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The cadences a view may be set to; `never` stops its refreshes. */
export const SYNC_FREQUENCY_CHOICES = [
	"never",
	"15min",
	"30min",
	"1hour",
	"6hour",
	"12hour",
	"24hour",
	"7day",
	"30day",
] as const;

export type SyncFrequency = (typeof SYNC_FREQUENCY_CHOICES)[number];

/** `materialize`'s choices: materializing starts the refreshes, so `never` means nothing there. */
export const MATERIALIZE_SYNC_FREQUENCY_CHOICES: readonly Exclude<SyncFrequency, "never">[] =
	SYNC_FREQUENCY_CHOICES.filter((choice) => choice !== "never");

/** What `materialize` refreshes at when not told. */
export const DEFAULT_MATERIALIZE_SYNC_FREQUENCY = "24hour";

/** Each cadence's interval, seconds. */
export const SYNC_FREQUENCY_SECONDS: Readonly<Record<Exclude<SyncFrequency, "never">, number>> = {
	"15min": 15 * MINUTE,
	"30min": 30 * MINUTE,
	"1hour": HOUR,
	"6hour": 6 * HOUR,
	"12hour": 12 * HOUR,
	"24hour": DAY,
	"7day": 7 * DAY,
	"30day": 30 * DAY,
};

const isCadence = (frequency: string): frequency is keyof typeof SYNC_FREQUENCY_SECONDS =>
	Object.hasOwn(SYNC_FREQUENCY_SECONDS, frequency);

/** A cadence's interval in seconds, null for `never` (`sync_frequency_to_sync_frequency_interval`). */
export function syncFrequencyToSeconds(frequency: string): number | null {
	if (frequency === "never") return null;
	if (!isCadence(frequency)) throw new Error(`Frequency ${frequency} is not supported`);
	return SYNC_FREQUENCY_SECONDS[frequency];
}

/** An interval's cadence, null for none (`sync_frequency_interval_to_sync_frequency`). */
export function secondsToSyncFrequency(seconds: number | null): string | null {
	if (seconds === null) return null;
	const frequency = Object.keys(SYNC_FREQUENCY_SECONDS).find(
		(key) => isCadence(key) && SYNC_FREQUENCY_SECONDS[key] === seconds,
	);
	if (frequency === undefined) {
		throw new Error(`Frequency interval ${pythonTimedelta(seconds)} is not supported`);
	}
	return frequency;
}

/** The node holding a cadence back, named so a refusal points at something to open. */
export interface SyncFrequencyBlocker {
	id: string;
	name: string;
}

/** A bound in plain English, the refusal's words, and the node that set it. */
export interface SyncFrequencyBound {
	label: string;
	blocker: SyncFrequencyBlocker | null;
}

export interface SyncFrequencyOption {
	cadence: string;
	/** False when writing this cadence would be refused. */
	allowed: boolean;
	blocked_by: BlockedBy | null;
	/** Null when allowed, and when the blocker may not be named. */
	blocker: SyncFrequencyBlocker | null;
}

/** What governs a view's cadence, and every cadence a picker may show. */
export interface SyncFrequencyBounds {
	frequency_mode: "tiered" | "managed_viewset" | "no_node";
	/** Finest first; empty outside `tiered`. */
	options: SyncFrequencyOption[];
	floor: SyncFrequencyBound | null;
	ceiling: SyncFrequencyBound | null;
	/** Upstream sources that do not sync on a schedule, so the floor is a guess. */
	best_effort_sources: SyncFrequencyBlocker[];
	/** True when one of those may not be named, so the list is incomplete. */
	best_effort_sources_withheld: boolean;
}

/** The bounds of a view whose cadence no lineage governs (`_unbounded_frequency_payload`). */
export function unboundedSyncFrequencyBounds(
	mode: "managed_viewset" | "no_node",
): SyncFrequencyBounds {
	return {
		frequency_mode: mode,
		options: [],
		floor: null,
		ceiling: null,
		best_effort_sources: [],
		best_effort_sources_withheld: false,
	};
}

/**
 * A view's `sync_frequency_bounds` (`_frequency_bounds_payload`). Only the
 * nodes in `visibleNames` are named; any other blocker goes unnamed, its
 * id withheld too, since an id alone says something upstream exists.
 */
export function syncFrequencyBounds(
	resolved: ViewFrequencyBounds,
	visibleNames: ReadonlyMap<string, string>,
): SyncFrequencyBounds {
	const blocker = (nodeId: string | null): SyncFrequencyBlocker | null => {
		const name = nodeId === null ? undefined : visibleNames.get(nodeId);
		return nodeId === null || name === undefined ? null : { id: nodeId, name };
	};
	const bound = (value: { value: number; blocker: string | null } | null) =>
		value === null
			? null
			: { label: humanizeCadence(value.value), blocker: blocker(value.blocker) };
	const bestEffort = [...resolved.bestEffortSourceIds].sort();
	return {
		frequency_mode: "tiered",
		options: resolved.bounds.options.map((option) => ({
			cadence: secondsToSyncFrequency(option.value) as string,
			allowed: option.allowed,
			blocked_by: option.blockedBy,
			blocker: blocker(option.blocker),
		})),
		floor: bound(resolved.bounds.floor),
		ceiling: bound(resolved.bounds.ceiling),
		best_effort_sources: bestEffort.flatMap((nodeId) => {
			const named = blocker(nodeId);
			return named ? [named] : [];
		}),
		best_effort_sources_withheld: bestEffort.some((nodeId) => !visibleNames.has(nodeId)),
	};
}
