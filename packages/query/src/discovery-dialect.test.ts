/**
 * Discovery's property keys in DataFusion, Basin SQL's engine, over the rows
 * DuckDB answers from, with the same counts: how many events had each key,
 * how many a value, how many a JSON number or boolean, and how many read as
 * booleans as PostHog's ingestion reads them (`boolean_like`: a JSON
 * boolean, or the text `true`, `false`, `TRUE` or `FALSE`, spaces trimmed;
 * `detect_property_type` in `rust/property-defs-rs/src/types.rs` at
 * `019dfc5109`). The type each count makes is `@plovent/api`'s, tested
 * there.
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { eventProperties } from "./discovery.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { withWeights } from "./weighed.fixture.ts";

const WINDOW = { from: new Date("2026-10-06T00:00:00Z"), to: new Date("2026-10-07T00:00:00Z") };

const at = (person: string, properties: Record<string, unknown>): Made => ({
	person,
	event: "signup",
	at: "2026-10-06 12:00:00",
	properties,
});

/** Booleans as JSON and as text, in either case and padded; numbers, dates, and text that is neither. */
const EVENTS: Made[] = [
	at("p1", { paid: true, flag: "TRUE", padded: " false ", word: "True", price: 3 }),
	at("p2", { paid: false, flag: "false", padded: "true", word: "yes", price: 4.5 }),
	at("p3", { flag: "FALSE", signup_at: "2026-10-01T10:00:00Z", price: null }),
];

describe("discovery's property keys, as Basin SQL takes them", () => {
	it("is all R2 SQL allows", () => {
		const { sql } = eventProperties({ window: WINDOW }, { project: "test", dialect: "r2sql" });
		expect(checkDialect(sql)).toEqual([]);
		expect(sql).toContain("AS boolean_like");
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("discovery's property keys, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;

	it("count what PostHog reads as booleans, in DataFusion as in DuckDB", async () => {
		const duck = comparable(
			(await engine.run(eventProperties({ window: WINDOW }, { ...local, dialect: "duckdb" }))).rows,
		);
		const fusion = comparable(
			datafusionWith(
				eventProperties({ window: WINDOW }, { ...local, dialect: "r2sql" }).sql,
				withWeights(madeFusionTables(EVENTS)),
			),
		);
		expect(fusion).toEqual(duck);
		const byKey = Object.fromEntries(duck.map((row) => [row.key, row]));
		expect(byKey.paid).toMatchObject({ nonnull: 2, booleans: 2, boolean_like: 2 });
		expect(byKey.flag).toMatchObject({ nonnull: 3, booleans: 0, boolean_like: 3 });
		expect(byKey.padded).toMatchObject({ nonnull: 2, boolean_like: 2 });
		// `True` is no boolean to PostHog, and `yes` none either.
		expect(byKey.word).toMatchObject({ nonnull: 2, boolean_like: 0 });
		expect(byKey.price).toMatchObject({ present: 3, nonnull: 2, numbers: 2, boolean_like: 0 });
	});
});
