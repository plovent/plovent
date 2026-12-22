import { describe, expect, it } from "vitest";

import type { StepAnswer } from "../funnels/steps.ts";
import { inserted, propertySql } from "./sql.ts";
import { funnelTable, retentionTable, tableOf, trendTable } from "./tables.ts";

const line = (label: string, values: number[]) => ({
	series: 0,
	label,
	event: label,
	values,
	total: values.reduce((sum, value) => sum + value, 0),
});

describe("an answer as a table", () => {
	it("is a trend's periods by its lines, the period before's beside each, one shorter blank", () => {
		const results = {
			periods: ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"],
			series: [line("$pageview", [3, 4])],
			previous: { series: [line("$pageview", [1])] },
		} as unknown as Parameters<typeof trendTable>[0];
		expect(trendTable(results)).toEqual({
			columns: ["Period", "$pageview", "$pageview (before)"],
			rows: [
				["2026-12-01T00:00:00Z", 3, 1],
				["2026-12-02T00:00:00Z", 4, null],
			],
		});
	});

	it("is a funnel's steps, with what a breakdown's are of", () => {
		const step = (n: number, persons: number, breakdown: string): StepAnswer => ({
			step: n,
			label: n === 1 ? "$pageview" : "signed up",
			persons,
			conversion_rate: 0,
			step_conversion_rate: 0,
			median_seconds: n === 1 ? null : 60,
			breakdown: [breakdown],
		});
		const table = funnelTable([step(1, 9, "Chrome"), step(2, 3, "Chrome")]);
		expect(table.columns[0]).toBe("Breakdown");
		expect(table.rows[1]).toEqual(["Chrome", 2, "signed up", 3, 33.33, 33.33, 6, 60]);
	});

	it("is retention's cohorts, a period not yet come blank", () => {
		const results = {
			cohorts: [
				{ period: "2026-12-01", persons: 4, retained: [4, 1] },
				{ period: "2026-12-08", persons: 2, retained: [2] },
			],
		} as unknown as Parameters<typeof retentionTable>[0];
		expect(retentionTable(results)?.rows).toEqual([
			["2026-12-01", 4, 4, 1],
			["2026-12-08", 2, 2, null],
		]);
	});

	it("is none for a kind with no rows of its own", () => {
		expect(tableOf({ kind: "lifecycle" })).toBeNull();
	});
});

describe("what is put into a query", () => {
	it("reads a property by a dot, or in brackets where its name needs them", () => {
		expect(propertySql("event", "$browser")).toBe("properties.$browser");
		expect(propertySql("person", "plan name")).toBe("person.properties['plan name']");
		expect(propertySql("event", "it's")).toBe("properties['it''s']");
	});

	it("is spaced from the words either side, and replaces what is selected", () => {
		expect(inserted("SELECT", "event", 6, 6)).toEqual({ text: "SELECT event", at: 12 });
		expect(inserted("SELECT old FROM events", "event", 7, 10).text).toBe(
			"SELECT event FROM events",
		);
		expect(inserted("count(", "event", 6, 6).text).toBe("count(event");
	});
});
