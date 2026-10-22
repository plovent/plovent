/**
 * Event and property definitions in the library object, over `node:sqlite`
 * (API.md §4.6): the rules the object keeps, which the API's tests
 * (`packages/api/src/definitions.node.test.ts`, PostHog's ported) reach
 * through its routes — `verified` and `hidden` excluding each other, the
 * verification stamps, the key, forgetting, the cap — and the migration
 * that makes the tables, onto an object that has the ones before it.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MAX_DEFINITIONS, type PropertyOwner } from "./definitions.ts";
import { MIGRATIONS, migrate } from "./migrations.ts";
import { Library } from "./object.ts";
import { isRefused } from "./refusals.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const EVENT: PropertyOwner = { type: "event", group_type_index: null };

function setup() {
	const sql = nodeSql();
	return { sql, definitions: new Library(sql, { now: NOW }).definitions };
}

/** A write's definition, or the test fails with its refusal. */
function made<T>(outcome: { definition: T } | { refused: unknown }): T {
	if ("refused" in outcome) throw new Error(JSON.stringify(outcome.refused));
	return outcome.definition;
}

describe("definitions in the library object", () => {
	it("are the ninth migration, made on an object that has the eight before it", () => {
		expect(MIGRATIONS[8]).toMatchObject({ version: 9, name: "definitions" });
		expect(MIGRATIONS[8]?.statements.length).toBeGreaterThan(0);
		const sql = nodeSql();
		const transact = savepoints(sql);
		expect(migrate(sql, transact, NOW, MIGRATIONS.slice(0, 8))).toBe(8);
		expect(migrate(sql, transact, NOW)).toBe(MIGRATIONS.length);
		const tables = sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.map((row) => row.name);
		expect(tables).toEqual(expect.arrayContaining(["event_definitions", "property_definitions"]));
	});

	it("makes an event's definition on its first write, and writes only the fields sent after", () => {
		const { definitions } = setup();
		const bare = made(definitions.writeEvent("signed_up", { by: "tok_1", now: NOW }));
		expect(bare).toEqual({
			name: "signed_up",
			description: null,
			tags: [],
			verified: false,
			verified_at: null,
			verified_by: null,
			hidden: false,
			owner: null,
			primary_property: null,
			updated_at: NOW,
			updated_by: "tok_1",
		});
		made(
			definitions.writeEvent("signed_up", {
				description: "A person made an account",
				tags: ["growth"],
				owner: "growth team",
				by: "tok_1",
				now: NOW + 1,
			}),
		);
		const changed = made(
			definitions.writeEvent("signed_up", { primary_property: "plan", by: "tok_2", now: NOW + 2 }),
		);
		expect(changed).toMatchObject({
			description: "A person made an account",
			tags: ["growth"],
			owner: "growth team",
			primary_property: "plan",
			updated_at: NOW + 2,
			updated_by: "tok_2",
		});
		// `null` clears.
		expect(
			made(definitions.writeEvent("signed_up", { owner: null, by: "tok_2", now: NOW + 3 })).owner,
		).toBeNull();
		expect(definitions.events().map((one) => one.name)).toEqual(["signed_up"]);
	});

	it("refuses an event both hidden and verified in one write, in PostHog's words, and keeps nothing", () => {
		const { definitions } = setup();
		const refused = definitions.writeEvent("x", {
			hidden: true,
			verified: true,
			by: "tok_1",
			now: NOW,
		});
		expect(isRefused(refused) && refused.refused).toMatchObject({
			status: 400,
			detail: "An event cannot be both hidden and verified",
		});
		expect(definitions.event("x")).toBeNull();
		const property = definitions.writeProperty(EVENT, "y", {
			hidden: true,
			verified: true,
			by: "tok_1",
			now: NOW,
		});
		expect(isRefused(property) && property.refused.detail).toBe(
			"A property cannot be both hidden and verified",
		);
	});

	it("stamps who verified and when, keeps the stamps when verified again, and clears them when not", () => {
		const { definitions } = setup();
		const verified = made(
			definitions.writeEvent("purchase", { verified: true, by: "tok_1", now: NOW }),
		);
		expect(verified).toMatchObject({ verified: true, verified_at: NOW, verified_by: "tok_1" });
		const again = made(
			definitions.writeEvent("purchase", { verified: true, by: "tok_2", now: NOW + 5 }),
		);
		expect(again).toMatchObject({ verified_at: NOW, verified_by: "tok_1", updated_by: "tok_2" });
		const unverified = made(
			definitions.writeEvent("purchase", { verified: false, by: "tok_2", now: NOW + 6 }),
		);
		expect(unverified).toMatchObject({ verified: false, verified_at: null, verified_by: null });
	});

	it("unverifies what it hides and unhides what it verifies, as PostHog's serializer does", () => {
		const { definitions } = setup();
		made(definitions.writeProperty(EVENT, "plan", { verified: true, by: "tok_1", now: NOW }));
		const hidden = made(
			definitions.writeProperty(EVENT, "plan", { hidden: true, by: "tok_1", now: NOW + 1 }),
		);
		expect(hidden).toMatchObject({
			hidden: true,
			verified: false,
			verified_at: null,
			verified_by: null,
		});
		const verified = made(
			definitions.writeProperty(EVENT, "plan", { verified: true, by: "tok_2", now: NOW + 2 }),
		);
		expect(verified).toMatchObject({
			hidden: false,
			verified: true,
			verified_at: NOW + 2,
			verified_by: "tok_2",
		});
		// `hidden: false` on a verified one leaves it verified.
		expect(
			made(definitions.writeProperty(EVENT, "plan", { hidden: false, by: "tok_2", now: NOW + 3 })),
		).toMatchObject({ verified: true, hidden: false });
	});

	it("keys a property by whose it is and its name: an event's, a person's and each group type's apart", () => {
		const { definitions } = setup();
		const person: PropertyOwner = { type: "person", group_type_index: null };
		const company: PropertyOwner = { type: "group", group_type_index: 0 };
		const team: PropertyOwner = { type: "group", group_type_index: 1 };
		made(
			definitions.writeProperty(EVENT, "plan", {
				property_type: "String",
				by: "tok_1",
				now: NOW,
			}),
		);
		made(
			definitions.writeProperty(person, "plan", { description: "theirs", by: "tok_1", now: NOW }),
		);
		made(
			definitions.writeProperty(company, "plan", {
				property_type: "Numeric",
				by: "tok_1",
				now: NOW,
			}),
		);
		expect(definitions.properties(EVENT)).toEqual([
			expect.objectContaining({ name: "plan", type: "event", group_type_index: null }),
		]);
		expect(definitions.properties(person)).toEqual([
			expect.objectContaining({ description: "theirs", property_type: null }),
		]);
		expect(definitions.properties(company)).toEqual([
			expect.objectContaining({ type: "group", group_type_index: 0, property_type: "Numeric" }),
		]);
		expect(definitions.properties(team)).toEqual([]);
		// A type written, then cleared: back to what discovery infers.
		expect(
			made(definitions.writeProperty(company, "plan", { property_type: null, by: "t", now: NOW }))
				.property_type,
		).toBeNull();
	});

	it("forgets what was written, saying what there was", () => {
		const { definitions } = setup();
		made(definitions.writeEvent("gone", { description: "soon", by: "tok_1", now: NOW }));
		expect(definitions.forgetEvent("gone")).toMatchObject({ name: "gone", description: "soon" });
		expect(definitions.event("gone")).toBeNull();
		expect(definitions.forgetEvent("gone")).toBeNull();
		made(definitions.writeProperty(EVENT, "gone", { tags: ["a"], by: "tok_1", now: NOW }));
		expect(
			definitions.forgetProperty({ type: "person", group_type_index: null }, "gone"),
		).toBeNull();
		expect(definitions.forgetProperty(EVENT, "gone")).toMatchObject({ name: "gone", tags: ["a"] });
		expect(definitions.properties(EVENT)).toEqual([]);
	});

	it("answers each write with what was written before, for the record", () => {
		const { definitions } = setup();
		const first = definitions.writeEvent("signed_up", { description: "a", by: "tok_1", now: NOW });
		expect("refused" in first ? null : first.before).toBeNull();
		const second = definitions.writeEvent("signed_up", { tags: ["x"], by: "tok_2", now: NOW + 1 });
		expect("refused" in second ? null : second.before).toMatchObject({
			description: "a",
			tags: [],
			updated_by: "tok_1",
		});
		const property = definitions.writeProperty(EVENT, "plan", {
			verified: true,
			by: "t",
			now: NOW,
		});
		expect("refused" in property ? undefined : property.before).toBeNull();
	});

	it("keeps at most ten thousand of a kind, refusing a new one past that, and changing those it has", () => {
		const { sql, definitions } = setup();
		sql.exec(
			`INSERT INTO event_definitions (name, updated_at)
			 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_DEFINITIONS})
			 SELECT 'e' || i, 0 FROM n`,
		);
		const refused = definitions.writeEvent("one_more", { by: "tok_1", now: NOW });
		expect(isRefused(refused) && refused.refused).toMatchObject({
			status: 400,
			code: "invalid_value",
		});
		expect(definitions.event("one_more")).toBeNull();
		expect(
			made(definitions.writeEvent("e1", { description: "still", by: "tok_1", now: NOW }))
				.description,
		).toBe("still");
		// Properties have a cap of their own.
		expect(made(definitions.writeProperty(EVENT, "p", { by: "tok_1", now: NOW })).name).toBe("p");
	});
});
