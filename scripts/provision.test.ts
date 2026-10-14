import { describe, expect, it } from "vitest";
import { productsOf } from "../packages/schema/src/index.ts";
import { TABLES, tablesFor } from "./provision.ts";

const bindings = (products: string) => tablesFor(productsOf(products)).map((t) => t.binding);

describe("what provisioning makes", () => {
	it("is the loop's tables alone where no parked product is offered", () => {
		expect(bindings("")).toEqual([
			"STREAM",
			"OVERRIDES",
			"PERSONS",
			"GROUPS",
			"ROLLUP",
			"COUNTS",
			"FIRSTS",
			"RECORDINGS",
			"CONSOLE_LOGS",
			"HEATMAPS",
		]);
	});

	it("is every table for `all`", () => {
		expect(tablesFor(productsOf("all"))).toEqual(TABLES);
	});

	it("adds a parked product's tables where it is offered, and a shared one for either", () => {
		expect(bindings("logs")).toEqual(expect.arrayContaining(["LOGS", "LOG_ATTRIBUTES"]));
		expect(bindings("logs")).not.toContain("METRICS");
		// Spans' attributes are counted in log_attributes.
		expect(bindings("tracing")).toEqual(expect.arrayContaining(["TRACES", "LOG_ATTRIBUTES"]));
		expect(bindings("tracing")).not.toContain("LOGS");
		expect(bindings("metrics")).toEqual(expect.arrayContaining(["METRICS", "METRIC_ATTRIBUTES"]));
		expect(bindings("batch_exports")).toContain("PERSON_DISTINCT_IDS");
		expect(bindings("revenue_analytics")).toContain("REVENUE_EVENTS");
	});

	it("names only parked products on the tables it may leave out", () => {
		for (const table of TABLES) {
			for (const product of table.products ?? [])
				expect(productsOf(product).has(product)).toBe(true);
		}
	});
});
