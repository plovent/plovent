/**
 * Weights, held to copies: a project that samples its visitors past its
 * budget keeps one in `n` of them, each of their events weighted `n`
 * (`sample_interval`, API.md §3.10). So every question over a weighted
 * project must answer what it would over the project those visitors stand
 * for: each kept person `n` times.
 *
 * That is exact, and checkable without a sampler: `weighted` gives each
 * person of a fixture a weight, and `cloned` makes that many copies of them
 * instead, under keys, ids and sessions of their own, every copy's events,
 * versions, merges and distinct ids alike. A question asked of both must
 * answer the same:
 *
 * - counts and sums of events, of people and of sessions, as `n` copies of
 *   each are `n` of them;
 * - what copies share, they share once: groups, event names, pages and
 *   other values counted distinct;
 * - averages, ratios and conversion rates, as copies change none of them;
 * - medians and other quantiles, as each copy's value repeated is the same
 *   quantile weighted.
 *
 * Every person's events share one weight, the weight of the person they now
 * belong to, anonymous and identified keys alike: as a sampler that keeps a
 * visitor whole keeps them, their heatmap points too. And every session is
 * one person's: the few the fixture has several people share are split by
 * person on both sides.
 *
 * Besides the rule, what the weights' suites share: both sides with session
 * ids a session is counted by (`weightedAndClonedSessions`), DataFusion's
 * made tables weighted as the DuckDB side is (`withWeights`), a folder that
 * goes when its suite does (`scratchDir`), and numbers matched to five
 * places (`approx`).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, onTestFinished } from "vitest";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";
import {
	type Fixture,
	type FixtureHeatmap,
	makeFixture,
	writeFixture,
} from "./questions.fixture.ts";

/** A person's weight by the key their events now carry, merges applied. */
export type WeightOf = (key: string) => number;

/** The person a key now belongs to: an anonymous key's, the person it merged into. */
export const finalKey = (fixture: Fixture, key: string): string =>
	fixture.overrides.get(key) ?? key;

/** The key a heatmap point's distinct id is of, as `writeFixture` names a key's: `d-<key>`. */
export const pointKey = (point: FixtureHeatmap): string => point.distinct_id.replace(/^d-/, "");

/**
 * 1, 2 or 3, by a hash of the key: most people sampled at some weight, a
 * third kept whole, so a question that reads one weight for all is caught.
 */
export const WEIGHTS: WeightOf = (key) => {
	let hash = 0;
	for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return 1 + (hash % 3);
};

/**
 * The fixture with each session one person's: one some events of other
 * people share split by person, as a visitor's session is theirs alone, so
 * a sampler keeps or leaves it whole, and their points' with them. Both
 * sides are made from it.
 */
function ownSessions(fixture: Fixture): Fixture {
	const people = new Map<string, Set<string>>();
	for (const event of fixture.events) {
		if (event.session_id === null) continue;
		const seen = people.get(event.session_id) ?? new Set();
		seen.add(finalKey(fixture, event.person_key));
		people.set(event.session_id, seen);
	}
	const shared = (session: string | null): session is string =>
		session !== null && (people.get(session)?.size ?? 0) > 1;
	return {
		...fixture,
		events: fixture.events.map((event) =>
			shared(event.session_id)
				? { ...event, session_id: `${event.session_id}.${finalKey(fixture, event.person_key)}` }
				: event,
		),
		...(fixture.heatmaps
			? {
					heatmaps: fixture.heatmaps.map((point) =>
						shared(point.session_id)
							? {
									...point,
									session_id: `${point.session_id}.${finalKey(fixture, pointKey(point))}`,
								}
							: point,
					),
				}
			: {}),
	};
}

/** The fixture with each event and heatmap point weighted by its person's weight. */
export function weighted(given: Fixture, weightOf: WeightOf = WEIGHTS): Fixture {
	const fixture = ownSessions(given);
	return {
		...fixture,
		events: fixture.events.map((event) => {
			const weight = weightOf(finalKey(fixture, event.person_key));
			return weight === 1 ? { ...event } : { ...event, sample_interval: weight };
		}),
		...(fixture.heatmaps
			? {
					heatmaps: fixture.heatmaps.map((point) => {
						const weight = weightOf(finalKey(fixture, pointKey(point)));
						return weight === 1 ? { ...point } : { ...point, sample_interval: weight };
					}),
				}
			: {}),
	};
}

/**
 * The fixture with each person copied as many times as their weight: the
 * first copy the person themselves, each other under `<key>~<n>`, with
 * events, sessions, heatmap points, versions, merges and distinct ids of
 * their own; a point with no session has none in any copy. Groups are kept
 * once: copies share them.
 */
export function cloned(given: Fixture, weightOf: WeightOf = WEIGHTS): Fixture {
	const fixture = ownSessions(given);
	const copiesOf = (key: string) => weightOf(finalKey(fixture, key));
	const as = (value: string, copy: number) => (copy === 0 ? value : `${value}~${copy}`);
	const each = <T>(key: string, make: (copy: number) => T): T[] =>
		Array.from({ length: copiesOf(key) }, (_, copy) => make(copy));
	// A merge's older version points at a key no person has: copied with the key it merged.
	return {
		...fixture,
		events: fixture.events.flatMap((event) =>
			each(event.person_key, (copy) => ({
				...event,
				event_id: as(event.event_id, copy),
				person_key: as(event.person_key, copy),
				session_id: event.session_id === null ? null : as(event.session_id, copy),
			})),
		),
		...(fixture.heatmaps
			? {
					heatmaps: fixture.heatmaps.flatMap((point) =>
						each(pointKey(point), (copy) => ({
							...point,
							distinct_id: as(point.distinct_id, copy),
							session_id: point.session_id === "" ? "" : as(point.session_id, copy),
						})),
					),
				}
			: {}),
		overrides: new Map(
			[...fixture.overrides].flatMap(([from, to]) =>
				each(to, (copy) => [as(from, copy), as(to, copy)] as [string, string]),
			),
		),
		overrideRows: fixture.overrideRows.flatMap((row) =>
			each(row.from_person_key, (copy) => ({
				...row,
				from_person_key: as(row.from_person_key, copy),
				person_key: as(row.person_key, copy),
			})),
		),
		persons: fixture.persons.flatMap((person) =>
			each(person.key, (copy) => ({
				...person,
				id: as(person.id, copy),
				key: as(person.key, copy),
			})),
		),
		...(fixture.distinctIds
			? {
					distinctIds: fixture.distinctIds.flatMap((row) =>
						each(row.person_key ?? row.distinct_id, (copy) => ({
							...row,
							distinct_id: as(row.distinct_id, copy),
							person_id: as(row.person_id, copy),
							...(row.person_key === undefined ? {} : { person_key: as(row.person_key, copy) }),
						})),
					),
				}
			: {}),
	};
}

/**
 * A folder for a suite's tables, deleted once the suite has run: each
 * fixture writes some 15 MB, and a run makes dozens.
 */
export function scratchDir(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `weights-${name}-`));
	const remove = () => rmSync(dir, { recursive: true, force: true });
	// Made in a test, gone after the test; made as a suite is collected, after
	// the suite. Only the first says when it is called outside a test.
	try {
		onTestFinished(remove);
	} catch {
		afterAll(remove);
	}
	return dir;
}

/**
 * Two engines over one fixture: the weighted project, and the one it stands
 * for. What a suite asks of one it asks of the other, and requires the same.
 */
export function weightedAndCloned(
	fixture: Fixture = makeFixture(),
	weightOf: WeightOf = WEIGHTS,
): { weighted: DuckDbEngine; cloned: DuckDbEngine; fixture: Fixture } {
	const dir = scratchDir;
	return {
		fixture,
		weighted: new DuckDbEngine({ tables: writeFixture(weighted(fixture, weightOf), dir("w")) }),
		cloned: new DuckDbEngine({ tables: writeFixture(cloned(fixture, weightOf), dir("c")) }),
	};
}

/** A UUIDv7 for each session id, in the order they are first asked for. */
const uuids = new Map<string, string>();

/**
 * A session id's UUIDv7: its own, the same each time, on either side and in
 * any project made in the run; none and an empty one as they are. Sessions
 * are counted only by a UUIDv7 id (`sessionIdSql`), which the fixture's are
 * not, and a copy's, `<id>~<n>`, is no longer; so each, a copy's included,
 * is given one of its own.
 */
export function uuidOf(id: string | null): string | null {
	if (id === null || id === "") return id;
	let uuid = uuids.get(id);
	if (uuid === undefined) {
		const hex = (uuids.size + 1).toString(16).padStart(12, "0");
		uuid = `019a0000-0000-7000-8000-${hex}`;
		uuids.set(id, uuid);
	}
	return uuid;
}

/** The fixture with every session id a UUIDv7 (`uuidOf`). */
function uuidSessions(fixture: Fixture): Fixture {
	return {
		...fixture,
		events: fixture.events.map((event) => ({ ...event, session_id: uuidOf(event.session_id) })),
	};
}

/** As `weightedAndCloned`, each side's sessions with ids a session is counted by (`uuidOf`). */
export function weightedAndClonedSessions(
	fixture: Fixture = makeFixture(),
	weightOf: WeightOf = WEIGHTS,
): { weighted: DuckDbEngine; cloned: DuckDbEngine; fixture: Fixture } {
	const dir = scratchDir;
	return {
		fixture,
		weighted: new DuckDbEngine({
			tables: writeFixture(uuidSessions(weighted(fixture, weightOf)), dir("w")),
		}),
		cloned: new DuckDbEngine({
			tables: writeFixture(uuidSessions(cloned(fixture, weightOf)), dir("c")),
		}),
	};
}

/**
 * The tables DataFusion is handed (`madeFusionTables`), the events table's
 * rows each with a `sample_interval` by its person's key, null for 1 where
 * `weightOf` gives none: as `weighted` gives the DuckDB side.
 */
export function withWeights(
	tables: Record<string, FusionTable>,
	weightOf: (personKey: string) => number | null,
): Record<string, FusionTable> {
	const events = tables.events;
	if (!events) return tables;
	return {
		...tables,
		events: {
			columns: { ...events.columns, sample_interval: "int" },
			rows: events.rows.map((row) => ({
				...row,
				sample_interval: weightOf(String(row.person_key)),
			})),
		},
	};
}

/**
 * A value with each number in it to be matched to five places, as `toEqual`
 * takes it: answers the engines add up in their own order agree to the last
 * few places, not every one.
 */
export function approx(value: unknown): unknown {
	if (typeof value === "number") return expect.closeTo(value, 5);
	if (Array.isArray(value)) return value.map(approx);
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, approx(v)]));
	return value;
}
