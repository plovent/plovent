/**
 * "Frustration signals"' SQL (`frustrated.ts`) as Basin SQL takes it, and
 * run in DataFusion, its engine, and DuckDB, the local one, over the same
 * events, with the same answer: PostHog's score, over 5, the highest first,
 * ties by session. PostHog's own cases are the API's
 * (`packages/api/src/playlists.node.test.ts`,
 * `TestFrustrationSignalsSyntheticPlaylist`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { frustratedSessions, MAX_FRUSTRATED_SESSIONS } from "./frustrated.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";

const WINDOW = { from: new Date("2024-06-03T12:00:00Z"), to: new Date("2024-06-10T12:00:00Z") };

const at = (session: string | null, event: string, time: string, id?: string): Made => ({
	person: "p",
	event,
	at: time,
	session,
	...(id ? { id } : {}),
});

/** Scores 13, 8, 6, 6 and 3; one stored twice; one out of the window; one without a session. */
const EVENTS: Made[] = [
	...[1, 2, 3].map((i) => at("c", "$rageclick", `2024-06-09 10:00:0${i}`)),
	...[1, 2].map((i) => at("c", "$exception", `2024-06-09 10:01:0${i}`)),
	...[1, 2].map((i) => at("b", "$rageclick", `2024-06-09 11:00:0${i}`)),
	at("b", "$exception", "2024-06-09 11:01:00"),
	...[1, 2].map((i) => at("a2", "$rageclick", `2024-06-09 12:00:0${i}`)),
	at("a1", "$rageclick", "2024-06-09 13:00:00", "twice"),
	at("a1", "$rageclick", "2024-06-09 13:00:00", "twice"),
	at("a1", "$rageclick", "2024-06-09 13:00:01"),
	at("a1", "$pageview", "2024-06-09 13:00:02"),
	at("low", "$rageclick", "2024-06-09 14:00:00"),
	...[1, 2].map((i) => at("old", "$rageclick", `2024-06-01 10:00:0${i}`)),
	...[1, 2].map((i) => at(null, "$rageclick", `2024-06-09 15:00:0${i}`)),
];

describe("frustrated sessions' SQL, as Basin SQL takes it", () => {
	it("is Basin SQL's dialect, PostHog's limit kept", () => {
		const plan = frustratedSessions(WINDOW, { project: "test", dialect: "r2sql" });
		expect(checkDialect(plan.sql)).toEqual([]);
		expect(plan.sql).toContain(`LIMIT ${MAX_FRUSTRATED_SESSIONS}`);
		expect(plan.scans?.[0]).toMatchObject({ table: "events", names: ["$rageclick", "$exception"] });
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("frustrated sessions' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;

	it("scores 3 a rage click and 2 an exception, keeps those over 5, the highest first, ties by session", async () => {
		const duck = (await engine.run(frustratedSessions(WINDOW, { ...local, dialect: "duckdb" })))
			.rows;
		expect(comparable(duck)).toEqual(
			comparable([
				{ session_id: "c", frustration_score: 13 },
				{ session_id: "b", frustration_score: 8 },
				// An event stored twice counts once: a1 is 6, not 9.
				{ session_id: "a1", frustration_score: 6 },
				{ session_id: "a2", frustration_score: 6 },
			]),
		);
		const fusion = datafusionWith(
			frustratedSessions(WINDOW, { ...local, dialect: "r2sql" }).sql,
			madeFusionTables(EVENTS),
		);
		expect(comparable(fusion)).toEqual(comparable(duck));
	});
});
