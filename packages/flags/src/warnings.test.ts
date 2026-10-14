/**
 * A project's ingestion warnings as its flags object keeps and lists them
 * (`warnings.ts`), on its SQLite (here `node:sqlite`, held to a Durable
 * Object's limits) and in memory alike. First PostHog's own cases, from
 * `posthog/api/test/test_ingestion_warnings.py` at 019dfc5109, with its
 * types, details and times: a type's count past its 50 examples, its days,
 * the 30-day window, and `q` by type and by an id in the details. Then what
 * keeping only what that list reads means: a type's 51st warning counted and
 * not kept, the window forgetting, and the bounds on types and details.
 *
 * Times are this API's RFC 3339 (§3.4), with milliseconds, where PostHog's
 * answer leaves them out when they are zero; and days come oldest first,
 * where PostHog's come in ClickHouse's order.
 */

import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { objectDatabase } from "../../destinations/src/sql.fixture.ts";
import {
	type IngestionWarningSummary,
	listWarnings,
	MemoryWarnings,
	recordWarnings,
	WARNING_DETAILS,
	WARNING_EXAMPLES,
	WARNING_TYPES,
	WARNING_WINDOW_MS,
} from "./warnings.ts";

/** A Durable Object's SQL on `node:sqlite`: a read's rows, a write's count. */
function nodeSql(): SqlStorage {
	const db = objectDatabase();
	return {
		exec(query: string, ...bindings: unknown[]) {
			const values = bindings as SQLInputValue[];
			if (/^\s*SELECT\b/i.test(query)) {
				const rows = db.prepare(query).all(...values);
				return { toArray: () => rows, rowsWritten: 0 };
			}
			if (bindings.length === 0) {
				db.exec(query);
				return { toArray: () => [], rowsWritten: 0 };
			}
			const { changes } = db.prepare(query).run(...values);
			return { toArray: () => [], rowsWritten: Number(changes) };
		},
	} as unknown as SqlStorage;
}

interface Store {
	record(
		warnings: Array<{ type: string; details: unknown; at: string | number }>,
		now: number,
	): number;
	list(q: string | null, now: number): IngestionWarningSummary[];
}

const ms = (at: string | number) => (typeof at === "number" ? at : Date.parse(at));
const warningsOf = (warnings: Array<{ type: string; details: unknown; at: string | number }>) =>
	warnings.map((w) => ({
		type: w.type,
		source: "test",
		details: typeof w.details === "string" ? w.details : JSON.stringify(w.details),
		timestamp: ms(w.at),
	}));

const STORES: Array<[string, () => Store]> = [
	[
		"in its SQLite",
		() => {
			const sql = nodeSql();
			return {
				record: (warnings, now) => recordWarnings(sql, warningsOf(warnings), now),
				list: (q, now) => listWarnings(sql, q, now),
			};
		},
	],
	[
		"in memory",
		() => {
			const memory = new MemoryWarnings();
			return {
				record: (warnings, now) => memory.record(warningsOf(warnings), now),
				list: (q, now) => memory.list(q, now),
			};
		},
	],
];

/** PostHog's fixture: `setUp`'s warnings, the test team's. */
function posthogs(store: Store, now: number): string[] {
	const many: string[] = [];
	// "it is 59 here so that timestamp creation can be naive": more than the 50 shown.
	for (let i = 0; i < 59; i++) {
		const seconds = String(i).padStart(2, "0");
		const minutes = String(Math.floor(i / 10)).padStart(2, "0");
		const day = String((i % 5) + 1).padStart(2, "0");
		many.unshift(`2021-12-${day}T13:${minutes}:${seconds}Z`);
	}
	store.record(
		[
			...many.map((at) => ({ type: "replay_timestamp_too_far", details: {}, at })),
			{
				type: "cannot_merge_already_identified",
				details: {
					sourcePerson: "x-uuid",
					sourcePersonDistinctId: "Alice",
					targetPerson: "y-uuid",
					targetPersonDistinctId: "Bob",
				},
				at: "2021-12-03T00:00:00Z",
			},
			{ type: "cannot_merge_already_identified", details: {}, at: "2021-12-02T00:00:00Z" },
			{ type: "another_type", details: {}, at: "2021-11-15T00:00:00Z" },
			{ type: "too_old", details: {}, at: "2021-11-01T00:00:00Z" },
		],
		now,
	);
	return many;
}

/** PostHog's `time_machine.travel("2021-12-04T19:20:00Z")`. */
const TRAVEL = Date.parse("2021-12-04T19:20:00Z");
const iso = (at: string) => new Date(at).toISOString();

for (const [where, make] of STORES) {
	describe(`ingestion warnings, ${where}`, () => {
		it("lists PostHog's: each type's count past its 50 examples, its days, newest type first", () => {
			const store = make();
			const many = posthogs(store, TRAVEL);
			// Another team's, in its own object, as each project has one.
			make().record([{ type: "too_old", details: {}, at: "2021-12-01T00:00:00Z" }], TRAVEL);
			expect(store.list(null, TRAVEL)).toEqual([
				{
					type: "replay_timestamp_too_far",
					// count is correct and not limited like the examples are
					count: 59,
					lastSeen: iso("2021-12-05T13:05:54Z"),
					sparkline: [
						[12, "2021-12-01"],
						[12, "2021-12-02"],
						[12, "2021-12-03"],
						[12, "2021-12-04"],
						[11, "2021-12-05"],
					],
					warnings: [...many]
						.sort()
						.reverse()
						.slice(0, 50)
						.map((at) => ({ type: "replay_timestamp_too_far", timestamp: iso(at), details: {} })),
				},
				{
					type: "cannot_merge_already_identified",
					count: 2,
					lastSeen: iso("2021-12-03T00:00:00Z"),
					sparkline: [
						[1, "2021-12-02"],
						[1, "2021-12-03"],
					],
					warnings: [
						{
							type: "cannot_merge_already_identified",
							timestamp: iso("2021-12-03T00:00:00Z"),
							details: {
								sourcePerson: "x-uuid",
								sourcePersonDistinctId: "Alice",
								targetPerson: "y-uuid",
								targetPersonDistinctId: "Bob",
							},
						},
						{
							type: "cannot_merge_already_identified",
							timestamp: iso("2021-12-02T00:00:00Z"),
							details: {},
						},
					],
				},
				{
					type: "another_type",
					count: 1,
					lastSeen: iso("2021-11-15T00:00:00Z"),
					sparkline: [[1, "2021-11-15"]],
					warnings: [{ type: "another_type", timestamp: iso("2021-11-15T00:00:00Z"), details: {} }],
				},
			]);
		});

		it("searches by type, as PostHog's `q` does", () => {
			const store = make();
			posthogs(store, TRAVEL);
			expect(store.list("another_type", TRAVEL)).toEqual([
				{
					type: "another_type",
					count: 1,
					lastSeen: iso("2021-11-15T00:00:00Z"),
					sparkline: [[1, "2021-11-15"]],
					warnings: [{ type: "another_type", timestamp: iso("2021-11-15T00:00:00Z"), details: {} }],
				},
			]);
			// Part of a name takes every type holding it, as `positionUTF8` finds it; and case counts.
			expect(store.list("_type", TRAVEL).map((s) => s.type)).toEqual(["another_type"]);
			expect(store.list("ANOTHER", TRAVEL)).toEqual([]);
		});

		it("searches by an id in the details, as PostHog's `q` does", () => {
			const store = make();
			posthogs(store, TRAVEL);
			expect(store.list("x-uuid", TRAVEL)).toEqual([
				{
					type: "cannot_merge_already_identified",
					count: 1,
					lastSeen: iso("2021-12-03T00:00:00Z"),
					sparkline: [[1, "2021-12-03"]],
					warnings: [
						{
							type: "cannot_merge_already_identified",
							timestamp: iso("2021-12-03T00:00:00Z"),
							details: {
								sourcePerson: "x-uuid",
								sourcePersonDistinctId: "Alice",
								targetPerson: "y-uuid",
								targetPersonDistinctId: "Bob",
							},
						},
					],
				},
			]);
			// A blank one is none.
			expect(store.list("", TRAVEL)).toEqual(store.list(null, TRAVEL));
		});

		it("keeps a type's 50 newest, and counts the rest", () => {
			const store = make();
			const now = Date.parse("2026-10-07T12:00:00Z");
			const at = (i: number) => now - (WARNING_EXAMPLES + 1 - i) * 60_000;
			const counted = store.record(
				Array.from({ length: WARNING_EXAMPLES + 1 }, (_, i) => ({
					type: "person_properties_size_violation",
					details: { personId: `p${i}` },
					at: at(i),
				})),
				now,
			);
			expect(counted).toBe(WARNING_EXAMPLES + 1);
			const [summary] = store.list(null, now);
			expect(summary?.count).toBe(WARNING_EXAMPLES + 1);
			expect(summary?.warnings).toHaveLength(WARNING_EXAMPLES);
			// The oldest is the one forgotten: a search finds only what is kept.
			expect(summary?.warnings.at(-1)?.details).toEqual({ personId: "p1" });
			expect(store.list('"p0"', now)).toEqual([]);
			expect(store.list('"p1"', now).map((s) => s.count)).toEqual([1]);
		});

		it("forgets what passes 30 days, to the hour, and keeps nothing older", () => {
			const store = make();
			const now = Date.parse("2026-10-07T12:30:00Z");
			store.record(
				[
					{ type: "person_tally_size_violation", details: { key: "a" }, at: now - 1000 },
					{ type: "person_tally_size_violation", details: { key: "b" }, at: now - 86_400_000 },
				],
				now,
			);
			// Already past the window: neither kept nor counted.
			expect(
				store.record(
					[{ type: "person_tally_size_violation", details: {}, at: now - WARNING_WINDOW_MS }],
					now,
				),
			).toBe(0);
			expect(store.list(null, now)[0]?.count).toBe(2);
			// A day before the second's 30 are up, both; an hour after them, the newer alone.
			const later = now - 86_400_000 + WARNING_WINDOW_MS;
			expect(store.list(null, later - 1)[0]?.count).toBe(2);
			// A write then forgets nothing the window still reaches: the older one's hour is its first.
			store.record([], later - 1);
			expect(store.list(null, later - 1)[0]?.count).toBe(2);
			expect(store.list(null, later + 3_600_000)[0]).toMatchObject({
				count: 1,
				warnings: [{ details: { key: "a" } }],
			});
			// And a write after the window forgets what it passed, both its examples and its hours.
			store.record([], now + WARNING_WINDOW_MS + 3_600_000);
			expect(store.list(null, now + 1)).toEqual([]);
		});

		it("bounds types and details, and keeps only names PostHog would give", () => {
			const store = make();
			const now = Date.parse("2026-10-07T12:00:00Z");
			const types = Array.from({ length: WARNING_TYPES + 1 }, (_, i) => `type_${i}`);
			const counted = store.record(
				types.map((type) => ({ type, details: {}, at: now - 1000 })),
				now,
			);
			expect(counted).toBe(WARNING_TYPES);
			expect(store.list(null, now)).toHaveLength(WARNING_TYPES);
			expect(store.list(`type_${WARNING_TYPES}`, now)).toEqual([]);

			const other = make();
			// Details of exactly the most kept, and of one character more: `{"t":"…"}`.
			const details = (length: number) => JSON.stringify({ t: "x".repeat(length - 8) });
			expect(details(WARNING_DETAILS)).toHaveLength(WARNING_DETAILS);
			expect(
				other.record(
					[
						{ type: "Not A Type", details: {}, at: now - 1000 },
						{ type: "drop'); --", details: {}, at: now - 1000 },
						{ type: "fits", details: details(WARNING_DETAILS), at: now - 1000 },
						// Too large to keep, and not an object: counted, with no example.
						{ type: "big", details: details(WARNING_DETAILS + 1), at: now - 1000 },
						{ type: "listed", details: "[1, 2]", at: now - 1000 },
					],
					now,
				),
			).toBe(3);
			// One with no example kept was last seen in its hour, its newest time not kept either.
			expect(other.list(null, now).map((s) => [s.type, s.count, s.warnings.length])).toEqual([
				["fits", 1, 1],
				["big", 1, 0],
				["listed", 1, 0],
			]);
		});
	});
}
