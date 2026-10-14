/**
 * What an event's `$set`, `$set_once` and `$unset` do to a person's properties,
 * and whether the result is worth writing.
 *
 * PostHog's semantics, ported from `refineEventOps` and
 * `applyEventPropertyUpdates` in nodejs/src/ingestion/common/persons/
 * person-update.ts, with `computeOpsScalarUpdates` and `mergeLastSeenMs` for
 * last-seen, `getPersonUpdateOutcome` in batch-writing-person-store.ts,
 * `FILTERED_PERSON_UPDATE_PROPERTIES` in nodejs/src/common/persons/
 * person-property-utils.ts, and the snapshot in `createEvent`
 * (steps/event-processing/create-event.ts) — MIT, (c) PostHog Inc., commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   - `$set_once` applies only where the key is absent. A key present with a
 *     `null` value is present.
 *   - `$set` overwrites. A value equal to the current one is not a change.
 *   - `$unset` removes, and only counts as a change for a key that exists.
 *   - All three are judged against the properties *before* the event, then
 *     applied sets first, unsets second. So an event that both sets and unsets
 *     a key removes it if it was there, and leaves the new value if it was not.
 *
 * ## Not every change is worth a write
 *
 * The server copies `$current_url`, `$browser` and the like onto the person
 * from every event (see wire-posthog's prepare.ts). Written every time, that
 * would make every event a Durable Object write. So, as PostHog does, a change
 * to one of those "filtered" properties is only written when something else
 * is: a new property, a changed unfiltered one, an unset, a change of
 * identity or of `last_seen_at`, or any change at all from an event about the
 * person (`$identify`, `$set` …). Otherwise it reaches the event's snapshot
 * and goes no further.
 *
 * `last_seen_at` is the other half of PostHog's `computeOpsScalarUpdates`: it
 * moves forward to the latest hour any event saw, never back, and a move is
 * always written. That is why it has an hour's resolution.
 */

import type { PersonOps, Properties } from "@plovent/schema";

/**
 * Properties that change often and are not worth a write on their own. PostHog's
 * list, unchanged; `$geoip_country_name` and `$geoip_city_name` are deliberately
 * absent, so a user moving country is still recorded.
 */
export const FILTERED_PERSON_UPDATE_PROPERTIES: ReadonlySet<string> = new Set([
	// URL and navigation: change on every page view.
	"$current_url",
	"$pathname",
	"$referring_domain",
	"$referrer",
	// Screen and viewport: change on window resize.
	"$screen_height",
	"$screen_width",
	"$viewport_height",
	"$viewport_width",
	// Browser and device.
	"$browser",
	"$browser_version",
	"$device_type",
	"$raw_user_agent",
	"$os",
	"$os_name",
	"$os_version",
	// GeoIP detail.
	"$geoip_postal_code",
	"$geoip_time_zone",
	"$geoip_latitude",
	"$geoip_longitude",
	"$geoip_accuracy_radius",
	"$geoip_subdivision_1_code",
	"$geoip_subdivision_1_name",
	"$geoip_subdivision_2_code",
	"$geoip_subdivision_2_name",
	"$geoip_subdivision_3_code",
	"$geoip_subdivision_3_name",
	"$geoip_city_confidence",
	"$geoip_country_confidence",
	"$geoip_postal_code_confidence",
	"$geoip_subdivision_1_confidence",
	"$geoip_subdivision_2_confidence",
]);

export interface AppliedSteps {
	/** The properties each event is stamped with, in order. */
	snapshots: Properties[];
	/** Properties after every event, written or not. */
	properties: Properties;
	/** `last_seen_at` after every event: the latest hour any of them saw. */
	last_seen_at: number | null;
	/** Whether the changes are worth writing. PostHog's `getPersonUpdateOutcome`. */
	write: boolean;
}

/**
 * One distinct id's events against its person's stored properties and
 * `last_seen_at`, in order. Each is judged against the properties as the
 * previous one left them, as PostHog's batch store does; whether to write is
 * judged once, against what is stored, over everything the events changed.
 */
export function applyPersonSteps(
	steps: PersonOps[],
	stored: Properties,
	storedLastSeenAt: number | null = null,
): AppliedSteps {
	let current = stored;
	let lastSeenAt = storedLastSeenAt;
	const toSet = new Map<string, unknown>();
	const toUnset = new Set<string>();
	let force = false;
	const snapshots: Properties[] = [];

	for (const ops of steps) {
		lastSeenAt = latest(lastSeenAt, ops.last_seen_at);
		const refined = refine(ops, current);
		if (refined) {
			current = refined.properties;
			for (const [key, value] of refined.toSet) {
				toSet.set(key, value);
				toUnset.delete(key);
			}
			for (const key of refined.toUnset) {
				toUnset.add(key);
				toSet.delete(key);
			}
		}
		force ||= ops.force;
		snapshots.push(snapshot(current, ops));
	}

	return {
		snapshots,
		properties: current,
		last_seen_at: lastSeenAt,
		// A new last-seen hour is a change of the person, not of a property, so
		// no filter applies to it.
		write: lastSeenAt !== storedLastSeenAt || worthWriting(stored, toSet, toUnset, force),
	};
}

/**
 * The later of two `last_seen_at` values, either of which may be absent:
 * PostHog's `mergeLastSeenMs`, which only ever moves forward.
 */
export function latest(a: number | null | undefined, b: number | null | undefined): number | null {
	if (a == null) return b ?? null;
	if (b == null) return a;
	return Math.max(a, b);
}

/**
 * The properties an event is stamped with. PostHog's createEvent: the person's
 * properties after the event, overlaid with the event's own `$set` — so an
 * event always shows what it set, even when that was refused or not written.
 */
export function snapshot(properties: Properties, ops: PersonOps): Properties {
	return { ...properties, ...ops.set };
}

export interface AppliedOps {
	properties: Properties;
	changed: boolean;
}

export function applyPersonOps(ops: PersonOps, current: Properties): AppliedOps {
	const refined = refine(ops, current);
	return refined
		? { properties: refined.properties, changed: true }
		: { properties: current, changed: false };
}

interface Refined {
	toSet: Array<[string, unknown]>;
	toUnset: string[];
	properties: Properties;
}

/** PostHog's refineEventOps and applyEventPropertyUpdates. Null when nothing changes. */
function refine(ops: PersonOps, current: Properties): Refined | null {
	if (ops.denied) return null;

	const toSet: Array<[string, unknown]> = [];
	for (const [key, value] of Object.entries(ops.set_once)) {
		if (!hasOwn(current, key) || current[key] === undefined) toSet.push([key, value]);
	}
	for (const [key, value] of Object.entries(ops.set)) {
		if (!hasOwn(current, key) || current[key] !== value) toSet.push([key, value]);
	}
	const toUnset = ops.unset.filter((key) => hasOwn(current, key));

	if (toSet.length === 0 && toUnset.length === 0) return null;

	const next = copy(current);
	for (const [key, value] of toSet) define(next, key, value);
	for (const key of toUnset) delete next[key];
	return { toSet, toUnset, properties: next };
}

/** PostHog's getPersonUpdateOutcome, for property changes: 'changed' or not. */
function worthWriting(
	stored: Properties,
	toSet: Map<string, unknown>,
	toUnset: Set<string>,
	force: boolean,
): boolean {
	if (toSet.size === 0 && toUnset.size === 0) return false;
	if (force || toUnset.size > 0) return true;
	for (const [key, value] of toSet) {
		if (hasOwn(stored, key) && stored[key] === value) continue;
		// A property the person does not have yet is always worth writing.
		if (!hasOwn(stored, key)) return true;
		if (!FILTERED_PERSON_UPDATE_PROPERTIES.has(key)) return true;
	}
	return false;
}

/**
 * A person's first properties: PostHog's `createPerson`, `{...$set_once, ...$set}`.
 * PostHog also records `$creator_event_uuid`, a debugging aid nothing reads
 * that would sit in every snapshot of the person; it is not kept here.
 */
export function initialProperties(ops: PersonOps): Properties {
	const properties = nullPrototype();
	if (!ops.denied) {
		for (const [key, value] of Object.entries(ops.set_once)) define(properties, key, value);
		for (const [key, value] of Object.entries(ops.set)) define(properties, key, value);
	}
	return properties;
}

/**
 * Two persons' properties when one is merged into the other: the target wins
 * every conflict. PostHog's `{ ...otherPerson.properties, ...mergeInto.properties }`.
 */
export function mergeProperties(source: Properties, target: Properties): Properties {
	const merged = copy(source);
	for (const [key, value] of Object.entries(target)) define(merged, key, value);
	return merged;
}

// Property names are user data, so `__proto__` and `toString` are ordinary
// keys. Plain assignment of `__proto__` would change an object's prototype
// instead of storing it, so every write here defines an own property on an
// object with no prototype at all.

function nullPrototype(): Properties {
	return Object.create(null) as Properties;
}

function copy(source: Properties): Properties {
	const out = nullPrototype();
	for (const [key, value] of Object.entries(source)) define(out, key, value);
	return out;
}

function define(target: Properties, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function hasOwn(target: Properties, key: string): boolean {
	return Object.hasOwn(target, key);
}
