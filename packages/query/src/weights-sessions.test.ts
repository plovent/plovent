/**
 * Sessions' weights (`sessions.ts`'s `weighted`): each session its least
 * weight, so a count of sessions summing them counts what the sampled
 * visitors' sessions stand for. Not held to copies, as `weights.fixture.ts`
 * holds the rest: a copy's session id is not a UUIDv7, which a session's must
 * be.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { built } from "./common.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import { FIXTURE_FROM, FIXTURE_TO, makeFixture, writeFixture } from "./questions.fixture.ts";
import { sessionsCtes } from "./sessions.ts";
import { finalKey, WEIGHTS, weighted } from "./weights.fixture.ts";

const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };

describe.skipIf(!hasDuckDb())("sessions' weights", () => {
	it("gives each session its least weight, and reads the column only where asked", async () => {
		// Each session id a UUIDv7, as a session's must be.
		const base = makeFixture();
		const fixture = {
			...base,
			events: base.events.map((event) => ({
				...event,
				session_id: event.session_id
					? `01900000-0000-7000-8000-${event.session_id.padStart(12, "0").slice(-12)}`
					: event.session_id,
			})),
		};
		const project = weighted(fixture);
		const engine = new DuckDbEngine({
			tables: writeFixture(project, mkdtempSync(join(tmpdir(), "weights-sessions-"))),
		});
		const b = built({ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" });
		const { ctes, scan } = sessionsCtes(WINDOW, b, { weighted: true });
		expect(scan.columns).toContain("sample_interval");
		expect(sessionsCtes(WINDOW, b).scan.columns).not.toContain("sample_interval");
		const r2 = sessionsCtes(WINDOW, built({ project: "test" }), { weighted: true });
		expect(checkDialect(`WITH ${r2.ctes.join(",\n")} SELECT sum(w) FROM sessions`)).toEqual([]);
		const sql = `WITH ${ctes.join(",\n")} SELECT sid, w FROM sessions ORDER BY sid`;
		const rows = (
			await engine.run({ sql, reads: [], tables: ["events"], source: "raw", scans: [] })
		).rows;
		// The least weight of each session's events, as the fixture weighted them.
		const least = new Map<string, number>();
		for (const event of project.events) {
			if (!event.session_id) continue;
			const sid = event.session_id.toLowerCase();
			const w = WEIGHTS(finalKey(project, event.person_key));
			least.set(sid, Math.min(least.get(sid) ?? w, w));
		}
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(Number(row.w)).toBe(least.get(String(row.sid)));
		expect(new Set(rows.map((row) => Number(row.w)))).toEqual(new Set([1, 2, 3]));
	});
});
