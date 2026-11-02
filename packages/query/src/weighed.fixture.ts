/**
 * What the weights' suites share (`weights.fixture.ts` holds the rule):
 *
 * - DataFusion's tables made by hand (`madeFusionTables`) carry no
 *   `sample_interval`, which every weighted question reads: `withWeights`
 *   gives their events one.
 * - Sessions are counted only by a UUIDv7 id (`sessionIdSql`), which the
 *   fixture's are not, and a copy's, `<id>~<n>`, is no longer:
 *   `weightedAndClonedSessions` gives both sides ids of that shape, a copy's
 *   its own.
 * - Answers the engines add up in their own order agree to the last few
 *   places, not every one: `approx`.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";
import { type Fixture, makeFixture, writeFixture } from "./questions.fixture.ts";
import { cloned, weighted, WEIGHTS, type WeightOf } from "./weights.fixture.ts";

/**
 * The tables with each events row's `sample_interval`: `weightOf` its row's,
 * null for 1 where it gives none.
 */
export function withWeights(
	tables: Record<string, FusionTable>,
	weightOf: (row: Record<string, unknown>) => number | null = () => null,
): Record<string, FusionTable> {
	const events = tables.events;
	if (!events) return tables;
	return {
		...tables,
		events: {
			columns: { ...events.columns, sample_interval: "int" },
			rows: events.rows.map((row) => ({ ...row, sample_interval: weightOf(row) })),
		},
	};
}

/**
 * Each session id as a UUIDv7's: the same for the same id on either side,
 * and a copy's (`<id>~<n>`) the copy's own, by `n` in its last group. An
 * empty one is left empty, as every copy of it is: no session either way.
 */
function uuidSessions(fixture: Fixture, ids: Map<string, number>): Fixture {
	const uuid = (session: string | null): string | null => {
		if (session === null) return null;
		const [base = "", copy = "0"] = session.split("~");
		if (base === "") return "";
		if (!ids.has(base)) ids.set(base, ids.size);
		const index = ids.get(base) as number;
		const tail = `${Number(copy).toString(16).padStart(4, "0")}${index.toString(16).padStart(8, "0")}`;
		return `01900000-0000-7000-8000-${tail}`;
	};
	return {
		...fixture,
		events: fixture.events.map((event) => ({ ...event, session_id: uuid(event.session_id) })),
	};
}

/** `weightedAndCloned`, each side's sessions with ids a session is counted by. */
export function weightedAndClonedSessions(
	fixture: Fixture = makeFixture(),
	weightOf: WeightOf = WEIGHTS,
): { weighted: DuckDbEngine; cloned: DuckDbEngine } {
	const dir = (name: string) => mkdtempSync(join(tmpdir(), `weights-${name}-`));
	const ids = new Map<string, number>();
	return {
		weighted: new DuckDbEngine({
			tables: writeFixture(uuidSessions(weighted(fixture, weightOf), ids), dir("ws")),
		}),
		cloned: new DuckDbEngine({
			tables: writeFixture(uuidSessions(cloned(fixture, weightOf), ids), dir("cs")),
		}),
	};
}

/** A value with each number in it to be matched to five places, as `toEqual` takes it. */
export function approx(value: unknown): unknown {
	if (typeof value === "number") return expect.closeTo(value, 5);
	if (Array.isArray(value)) return value.map(approx);
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, approx(v)]));
	return value;
}
