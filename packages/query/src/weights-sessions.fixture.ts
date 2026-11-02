/**
 * A weighted project and its people copied (`weights.fixture.ts`), with
 * sessions PostHog makes sessions of: each session id a UUIDv7, a copy's
 * its own. The made-up events' ids are short, and a copy's carries `~n`,
 * which no reader of sessions takes (`sessions.ts`); so each id, a copy's
 * included, is given a UUIDv7 of its own, the same on both sides.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDbEngine } from "./duckdb.ts";
import { type Fixture, makeFixture, writeFixture } from "./questions.fixture.ts";
import { cloned, weighted, type WeightOf, WEIGHTS } from "./weights.fixture.ts";

/** A UUIDv7 for each id, in the order they are first asked for. */
const uuids = new Map<string, string>();

/** An id's UUIDv7: its own, the same each time; none and an empty one as they are. */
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

/** The fixture with every session id a UUIDv7. */
function uuidSessions(fixture: Fixture): Fixture {
	return {
		...fixture,
		events: fixture.events.map((event) => ({ ...event, session_id: uuidOf(event.session_id) })),
	};
}

/** As `weightedAndCloned`, each side's sessions UUIDv7s. */
export function weightedAndClonedSessions(
	fixture: Fixture = makeFixture(),
	weightOf: WeightOf = WEIGHTS,
): { weighted: DuckDbEngine; cloned: DuckDbEngine; fixture: Fixture } {
	const dir = (name: string) => mkdtempSync(join(tmpdir(), `weights-${name}-`));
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
