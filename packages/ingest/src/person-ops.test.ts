/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/src/ingestion/common/persons/person-update.test.ts
 *   nodejs/src/ingestion/common/persons/batch-writing-person-store.test.ts
 *     ('property filtering at batch level', and its last_seen_at tests)
 */

import type { PersonOps } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	applyPersonOps,
	applyPersonSteps,
	initialProperties,
	latest,
	mergeProperties,
	PERSON_PROPERTIES_MAX_BYTES,
	propertiesBytes,
} from "./person-ops.ts";

function ops(partial: Partial<PersonOps>): PersonOps {
	return { set: {}, set_once: {}, unset: [], denied: false, force: false, ...partial };
}

describe("applyPersonOps", () => {
	// 'should compute updates when custom properties are updated'
	it("overwrites with $set", () => {
		const result = applyPersonOps(ops({ set: { plan: "pro" } }), { plan: "free", name: "Ada" });
		expect(result).toEqual({ properties: { plan: "pro", name: "Ada" }, changed: true });
	});

	// 'should compute updates when properties are unset'
	it("removes with $unset", () => {
		const result = applyPersonOps(ops({ unset: ["plan"] }), { plan: "free", name: "Ada" });
		expect(result).toEqual({ properties: { name: "Ada" }, changed: true });
	});

	// 'should compute updates when $set_once sets a property that does not exist'
	it("fills an absent key with $set_once", () => {
		const result = applyPersonOps(ops({ set_once: { source: "hn" } }), { name: "Ada" });
		expect(result).toEqual({ properties: { name: "Ada", source: "hn" }, changed: true });
	});

	// 'should return no changes when $set_once property already exists'
	it("never overwrites with $set_once, even over null", () => {
		expect(applyPersonOps(ops({ set_once: { source: "hn" } }), { source: "ads" }).changed).toBe(
			false,
		);
		expect(applyPersonOps(ops({ set_once: { source: "hn" } }), { source: null }).changed).toBe(
			false,
		);
	});

	// 'should return no changes when all properties have the same value'
	it("is not a change to $set the value already there", () => {
		expect(applyPersonOps(ops({ set: { plan: "pro" } }), { plan: "pro" }).changed).toBe(false);
	});

	// 'should return no changes when trying to unset non-existent property'
	it("is not a change to $unset a key that is not there", () => {
		expect(applyPersonOps(ops({ unset: ["plan"] }), { name: "Ada" }).changed).toBe(false);
	});

	// 'should return no changes when no properties are provided'
	it("is not a change to send nothing", () => {
		expect(applyPersonOps(ops({}), { name: "Ada" }).changed).toBe(false);
	});

	// 'should skip updates for $exception events regardless of properties' and
	// the $$heatmap equivalent.
	it("writes nothing for a denied event", () => {
		const result = applyPersonOps(ops({ set: { plan: "pro" }, unset: ["name"], denied: true }), {
			name: "Ada",
		});
		expect(result).toEqual({ properties: { name: "Ada" }, changed: false });
	});

	it("judges set and unset of one key against the properties before the event", () => {
		// Present before: the unset wins, because sets apply first.
		expect(applyPersonOps(ops({ set: { k: 1 }, unset: ["k"] }), { k: 0 }).properties).toEqual({});
		// Absent before: the unset is not a change, so the value lands.
		expect(applyPersonOps(ops({ set: { k: 1 }, unset: ["k"] }), {}).properties).toEqual({ k: 1 });
	});

	it("keeps null as a value, as PostHog does", () => {
		expect(applyPersonOps(ops({ set: { email: null } }), { email: "a@b.c" }).properties).toEqual({
			email: null,
		});
	});

	// PostHog's 'updates person properties' test sets a `toString` key; the
	// same hazard with `__proto__` would silently swap the object's prototype.
	it("treats toString and __proto__ as ordinary property names", () => {
		const set = JSON.parse('{"toString": 1, "__proto__": {"polluted": true}}') as Record<
			string,
			unknown
		>;
		const result = applyPersonOps(ops({ set }), JSON.parse('{"toString": {}}'));
		expect(JSON.parse(JSON.stringify(result.properties))).toEqual(
			JSON.parse('{"toString": 1, "__proto__": {"polluted": true}}'),
		);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("does not modify the properties it was given", () => {
		const current = { plan: "free" };
		applyPersonOps(ops({ set: { plan: "pro" } }), current);
		expect(current).toEqual({ plan: "free" });
	});
});

describe("initialProperties", () => {
	// 'creates person with properties': $set_once {a:1,b:2}, $set {b:3,c:4}.
	// PostHog's person also gets $creator_event_uuid, which is not kept here.
	it("lets $set win over $set_once on a new person", () => {
		const props = initialProperties(ops({ set_once: { a: 1, b: 2 }, set: { b: 3, c: 4 } }));
		expect({ ...props }).toEqual({ a: 1, b: 3, c: 4 });
	});

	it("takes nothing from a denied event", () => {
		expect({ ...initialProperties(ops({ set: { a: 1 }, denied: true })) }).toEqual({});
	});
});

describe("mergeProperties", () => {
	// 'merge into distinct_id person and updates properties with $set/$set_once':
	// source {a:1,b:2}, target {b:3,c:4,d:5}.
	it("lets the target win every conflict", () => {
		expect({ ...mergeProperties({ a: 1, b: 2 }, { b: 3, c: 4, d: 5 }) }).toEqual({
			a: 1,
			b: 3,
			c: 4,
			d: 5,
		});
	});
});

describe("applyPersonSteps: property filtering at batch level", () => {
	const written = (stored: Record<string, unknown>, ...steps: PersonOps[]) =>
		applyPersonSteps(steps, stored).write;

	it("should skip database write when only filtered properties are updated", () => {
		const result = applyPersonSteps(
			[ops({ set: { $current_url: "https://new.com", $pathname: "/new" } })],
			{ $current_url: "https://old.com", $pathname: "/old" },
		);
		expect(result.write).toBe(false);
		// Still what the event is stamped with.
		expect(result.snapshots[0]).toEqual({ $current_url: "https://new.com", $pathname: "/new" });
	});

	it("should skip database write when only blocked $geoip_* properties are updated", () => {
		expect(
			written(
				{ $geoip_latitude: 40.7128, $geoip_longitude: -74.006 },
				ops({ set: { $geoip_latitude: 37.7749, $geoip_longitude: -74.006 } }),
			),
		).toBe(false);
	});

	it("should write to database when filtered properties are NEW (not in existing properties)", () => {
		expect(written({ name: "John" }, ops({ set: { $browser: "Chrome" } }))).toBe(true);
	});

	it("should write to database when mixing filtered and non-filtered properties", () => {
		expect(
			written(
				{ $browser: "Firefox", name: "Jane" },
				ops({ set: { $browser: "Chrome", name: "John" } }),
			),
		).toBe(true);
	});

	it("should write to database when unsetting any property", () => {
		expect(written({ $browser: "Chrome" }, ops({ unset: ["$browser"] }))).toBe(true);
	});

	it("should write to database when force_update is set even with only filtered properties", () => {
		expect(
			written(
				{ $current_url: "https://old.com", $pathname: "/old" },
				ops({ set: { $current_url: "https://new.com", $pathname: "/new" }, force: true }),
			),
		).toBe(true);
	});

	it("integration: multiple events with only filtered properties should not trigger database write", () => {
		expect(
			written(
				{ $current_url: "https://old.com", $pathname: "/old", $geoip_latitude: 40.7128 },
				ops({ set: { $current_url: "https://new.com" } }),
				ops({ set: { $pathname: "/new" } }),
				ops({ set: { $geoip_latitude: 37.7749 } }),
			),
		).toBe(false);
	});

	it("should write to database when allowed geoip property ($geoip_country_name) is updated alongside blocked ones", () => {
		const result = applyPersonSteps(
			[
				ops({
					set: {
						$geoip_country_name: "United States",
						$geoip_city_name: "San Francisco",
						$geoip_latitude: 37.7749,
						$geoip_longitude: -122.4194,
					},
				}),
			],
			{
				$geoip_country_name: "Canada",
				$geoip_city_name: "Toronto",
				$geoip_latitude: 43.6532,
				$geoip_longitude: -79.3832,
			},
		);
		expect(result.write).toBe(true);
		expect({ ...result.properties }).toEqual({
			$geoip_country_name: "United States",
			$geoip_city_name: "San Francisco",
			$geoip_latitude: 37.7749,
			$geoip_longitude: -122.4194,
		});
	});

	it("integration: filtered properties then non-filtered property should trigger database write", () => {
		const result = applyPersonSteps(
			[
				ops({ set: { $browser: "Chrome" } }),
				ops({ set: { $app_build: "200" } }),
				ops({ set: { name: "John" } }),
				ops({ set: { $os: "macOS" } }),
			],
			{ $browser: "Firefox", $app_build: "100", $os: "Windows", name: "Jane" },
		);
		expect(result.write).toBe(true);
		expect({ ...result.properties }).toEqual({
			$browser: "Chrome",
			$app_build: "200",
			$os: "macOS",
			name: "John",
		});
	});

	it("integration: normal events for regression - custom properties always trigger writes", () => {
		expect(
			written(
				{},
				ops({ set: { plan: "premium" } }),
				ops({ set: { subscription_status: "active" } }),
			),
		).toBe(true);
	});

	it("integration: chain of events - normal event (ignored), $identify event (forces update), then normal event (also written)", () => {
		const result = applyPersonSteps(
			[
				ops({ set: { $browser: "Chrome", utm_source: "google" } }),
				ops({ set: { $geoip_city_name: "San Francisco", $browser: "Safari" }, force: true }),
				ops({ set: { utm_source: "facebook" } }),
			],
			{ $browser: "Firefox", utm_source: "twitter", $geoip_city_name: "New York" },
		);
		expect(result.write).toBe(true);
		expect({ ...result.properties }).toEqual({
			$browser: "Safari",
			utm_source: "facebook",
			$geoip_city_name: "San Francisco",
		});
	});

	it("integration: chain without $identify/$set should not trigger update", () => {
		expect(
			written(
				{ $current_url: "https://old.com", $pathname: "/old" },
				ops({ set: { $current_url: "https://new.com" } }),
				ops({ set: { $pathname: "/new" } }),
				ops({ set: { $current_url: "https://another.com" } }),
			),
		).toBe(false);
	});
});

// PostHog's createEvent: `{ ...person.properties, ...properties.$set }`.
describe("applyPersonSteps: snapshots", () => {
	it("stamps a refused event with what it set, though nothing was written", () => {
		const result = applyPersonSteps([ops({ set: { plan: "pro" }, denied: true })], {
			plan: "free",
		});
		expect(result).toMatchObject({ write: false, snapshots: [{ plan: "pro" }] });
		expect({ ...result.properties }).toEqual({ plan: "free" });
	});

	it("stamps each event as of that event", () => {
		const result = applyPersonSteps(
			[
				ops({ set: { plan: "free" } }),
				ops({ set_once: { source: "hn" } }),
				ops({ unset: ["plan"] }),
			],
			{},
		);
		expect(result.snapshots.map((s) => ({ ...s }))).toEqual([
			{ plan: "free" },
			{ plan: "free", source: "hn" },
			{ source: "hn" },
		]);
	});
});

// PostHog's last-seen scalar: computeOpsScalarUpdates and foldOps in
// person-update.test.ts, and the batch store's write decision.
// Plovent's own, to PostHog's figure: its docs cap a person's properties at 512 KB
// in total, reject the update that would pass it whole, and store its event.
describe("applyPersonSteps: a person's properties held to 512 KB", () => {
	/** `{"a":"…"}`, as many bytes as kept. */
	const holding = (bytes: number) => ({ a: "x".repeat(bytes - 8) });

	it("takes a change to the cap exactly, and refuses the one a byte past it, whole", () => {
		const stored = { plan: "pro" };
		const fits = applyPersonSteps(
			[ops({ set: holding(PERSON_PROPERTIES_MAX_BYTES - 13) })],
			stored,
		);
		expect(propertiesBytes(fits.properties)).toBe(PERSON_PROPERTIES_MAX_BYTES);
		expect(fits).toMatchObject({ refused: 0, write: true });

		const over = applyPersonSteps(
			[ops({ set: holding(PERSON_PROPERTIES_MAX_BYTES - 12) })],
			stored,
		);
		expect(over).toMatchObject({ refused: 1, write: false });
		expect(over.properties).toBe(stored);
		// Stamped with the person as they were, the very object: no copy, nothing laid over.
		expect(over.snapshots).toEqual([stored]);
		expect(over.snapshots[0]).toBe(stored);

		// Nothing of a refused event: not the small key beside the large one, nor its unset.
		const whole = applyPersonSteps(
			[
				ops({
					set: { ...holding(PERSON_PROPERTIES_MAX_BYTES), other: 1 },
					set_once: { once: 1 },
					unset: ["plan"],
				}),
			],
			stored,
		);
		expect(whole).toMatchObject({ refused: 1, write: false });
		expect(whole.properties).toBe(stored);
	});

	it("judges each event by itself: one refused, the ones around it taken", () => {
		const applied = applyPersonSteps(
			[
				ops({ set: { first: 1 } }),
				ops({ set: { blob: "x".repeat(600_000) }, force: true }),
				ops({ set: { last: 1 } }),
			],
			{ plan: "pro" },
		);
		expect(applied.refused).toBe(1);
		expect(applied.properties).toEqual({ plan: "pro", first: 1, last: 1 });
		expect(applied.snapshots).toEqual([
			{ plan: "pro", first: 1 },
			{ plan: "pro", first: 1 },
			{ plan: "pro", first: 1, last: 1 },
		]);
		expect(applied.snapshots[1]).toBe(applied.snapshots[0]);
	});

	it("counts bytes as kept, in UTF-8, by the stored size given or measured", () => {
		const stored = { ...holding(PERSON_PROPERTIES_MAX_BYTES - 13), plan: "max" };
		expect(propertiesBytes(stored)).toBe(PERSON_PROPERTIES_MAX_BYTES);
		for (const bytes of [undefined, PERSON_PROPERTIES_MAX_BYTES]) {
			const euro = (count: number) => ops({ set: { plan: "\u20ac".repeat(count) } });
			// One character of three bytes for three of one: the same size. Two of them: three past.
			expect(applyPersonSteps([euro(1)], stored, null, bytes).refused).toBe(0);
			expect(applyPersonSteps([euro(2)], stored, null, bytes).refused).toBe(1);
		}
	});

	it("lets one who held more keep it and shrink, and take no growth", () => {
		const stored = { old: "x".repeat(1_000_000), older: "y".repeat(500_000) };
		const more = applyPersonSteps([ops({ set: { more: 1 } })], stored);
		expect(more).toMatchObject({ refused: 1, write: false });
		// No larger than they were: replaced by as much, by less, or unset.
		const same = applyPersonSteps([ops({ set: { older: "z".repeat(500_000) } })], stored);
		expect(same).toMatchObject({ refused: 0, write: true });
		const less = applyPersonSteps(
			[ops({ set: { older: "short" } }), ops({ set: { added: "z".repeat(400_000) } })],
			stored,
		);
		// What one event gave up, a later one of the same call may take, to what they held: no more.
		expect(less.refused).toBe(0);
		expect(Object.keys(less.properties)).toEqual(["old", "older", "added"]);
		const unset = applyPersonSteps(
			[ops({ unset: ["old"] }), ops({ set: { added: "z".repeat(900_000) } })],
			stored,
		);
		expect(Object.keys(unset.properties)).toEqual(["older", "added"]);
		expect(propertiesBytes(unset.properties)).toBeLessThan(propertiesBytes(stored));
		// Under the cap by the next call, held to it as anyone.
		const small = { older: "y".repeat(500_000) };
		expect(applyPersonSteps([ops({ set: { added: "z".repeat(100_000) } })], small).refused).toBe(1);
	});

	it("lays what a denied event set over the person only where the two are within it", () => {
		const stored = { plan: "pro" };
		const denied = applyPersonSteps(
			[
				ops({ set: { blob: "x".repeat(600_000) }, denied: true }),
				ops({ set: { seen: 1 }, denied: true }),
			],
			stored,
		);
		expect(denied).toMatchObject({ refused: 0, write: false });
		expect(denied.snapshots).toEqual([{ plan: "pro" }, { plan: "pro", seen: 1 }]);
	});
});

describe("applyPersonSteps: one snapshot for the events a person was the same after", () => {
	it("stamps them with one object, the stored one where nothing changed, never a copy an event", () => {
		const stored = { plan: "pro", $current_url: "/a" };
		const applied = applyPersonSteps(
			[
				ops({}),
				ops({ set: { plan: "pro" } }),
				ops({ set: { $current_url: "/b" } }),
				ops({}),
				ops({ set_once: { plan: "free" } }),
			],
			stored,
		);
		expect(applied.snapshots[0]).toBe(stored);
		expect(applied.snapshots[1]).toBe(stored);
		expect(applied.snapshots[2]).toEqual({ plan: "pro", $current_url: "/b" });
		expect(applied.snapshots[3]).toBe(applied.snapshots[2]);
		expect(applied.snapshots[4]).toBe(applied.snapshots[2]);
		expect(applied.properties).toBe(applied.snapshots[2]);
		// A hundred events that change nothing: one object, and no size counted.
		const many = applyPersonSteps(
			Array.from({ length: 100 }, () => ops({})),
			stored,
		);
		expect(new Set(many.snapshots)).toEqual(new Set([stored]));
	});
});

describe("applyPersonSteps: last_seen_at", () => {
	const hour = (iso: string) => Date.parse(iso);

	// 'advances last_seen_at only forward'
	it("advances last_seen_at only forward", () => {
		expect(applyPersonSteps([ops({ last_seen_at: 7_200_000 })], {}, 3_600_000)).toMatchObject({
			last_seen_at: 7_200_000,
			write: true,
		});
		expect(applyPersonSteps([ops({ last_seen_at: 3_600_000 })], {}, 7_200_000)).toMatchObject({
			last_seen_at: 7_200_000,
			write: false,
		});
	});

	// 'denied ops still contribute their scalars': the denylist gates property
	// writes only.
	it("moves last_seen_at for an event whose property writes are refused", () => {
		const result = applyPersonSteps(
			[ops({ denied: true, set: { a: "1" }, last_seen_at: 3_600_000 })],
			{},
			null,
		);
		expect(result).toMatchObject({ last_seen_at: 3_600_000, write: true });
		expect({ ...result.properties }).toEqual({});
	});

	// 'identity ORs and last-seen max-merges, mirroring the leader'
	it("keeps the latest hour across a batch, whatever the order", () => {
		const result = applyPersonSteps(
			[ops({ last_seen_at: 7_200_000 }), ops({ last_seen_at: 3_600_000 })],
			{},
			null,
		);
		expect(result.last_seen_at).toBe(7_200_000);
	});

	// 'a denied event still contributes its identity and last-seen scalars'
	it("takes a refused event's hour alongside another event's properties", () => {
		const result = applyPersonSteps(
			[ops({ set: { b: "2" } }), ops({ denied: true, set: { a: "1" }, last_seen_at: 7_200_000 })],
			{},
			null,
		);
		expect({ ...result.properties }).toEqual({ b: "2" });
		expect(result.last_seen_at).toBe(7_200_000);
	});

	// 'should write to database when last_seen_at changes'
	it("writes a new hour on its own, with no property changed", () => {
		const result = applyPersonSteps(
			[ops({ last_seen_at: hour("2024-01-01T11:00:00Z") })],
			{},
			hour("2024-01-01T10:00:00Z"),
		);
		expect(result).toMatchObject({ last_seen_at: hour("2024-01-01T11:00:00Z"), write: true });
	});

	// 'should NOT write to database when last_seen_at is unchanged'
	it("does not write the hour it already has", () => {
		const result = applyPersonSteps(
			[ops({ last_seen_at: hour("2024-01-01T10:00:00Z") })],
			{},
			hour("2024-01-01T10:00:00Z"),
		);
		expect(result.write).toBe(false);
	});

	// 'should take the newer last_seen_at when multiple updates occur'
	it("writes the newer of two new hours", () => {
		const result = applyPersonSteps(
			[
				ops({ last_seen_at: hour("2024-01-01T12:00:00Z") }),
				ops({ last_seen_at: hour("2024-01-01T11:00:00Z") }),
			],
			{},
			hour("2024-01-01T10:00:00Z"),
		);
		expect(result).toMatchObject({ last_seen_at: hour("2024-01-01T12:00:00Z"), write: true });
	});

	// 'should write to database when last_seen_at changes from null'
	it("writes a first hour for a person that had none", () => {
		const result = applyPersonSteps(
			[ops({ last_seen_at: hour("2024-01-01T10:00:00Z") })],
			{},
			null,
		);
		expect(result).toMatchObject({ last_seen_at: hour("2024-01-01T10:00:00Z"), write: true });
	});

	it("leaves last_seen_at alone for events that carry none", () => {
		const result = applyPersonSteps(
			[ops({ set: { $current_url: "/b" } })],
			{ $current_url: "/a" },
			5,
		);
		expect(result).toMatchObject({ last_seen_at: 5, write: false });
	});

	// PostHog's mergeLastSeenMs.
	it.each([
		[null, null, null],
		[null, 5, 5],
		[5, undefined, 5],
		[5, 3, 5],
		[3, 5, 5],
	] as const)("latest(%s, %s) is %s", (a, b, expected) => {
		expect(latest(a, b)).toBe(expected);
	});
});
