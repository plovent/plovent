import { describe, expect, it } from "vitest";
import { offers, parkedOf, PRODUCTS, ProductsError, productsOf } from "./products.ts";

describe("PRODUCTS", () => {
	it("offers no parked product where it is unset or empty: the loop alone", () => {
		expect([...productsOf(undefined)]).toEqual([]);
		expect([...productsOf(null)]).toEqual([]);
		expect([...productsOf("")]).toEqual([]);
		expect([...productsOf(" , ")]).toEqual([]);
		expect(parkedOf(productsOf(undefined))).toEqual([...PRODUCTS]);
	});

	it("offers every one for `all`", () => {
		expect([...productsOf("all")].sort()).toEqual([...PRODUCTS].sort());
		expect([...productsOf("logs, ALL")].sort()).toEqual([...PRODUCTS].sort());
		expect(parkedOf(productsOf("all"))).toEqual([]);
	});

	it("offers those it names, whatever their case and spaces, from a list or an array", () => {
		const named = productsOf(" Logs,metrics ,surveys");
		expect([...named].sort()).toEqual(["logs", "metrics", "surveys"]);
		expect(offers(named, "logs")).toBe(true);
		expect(offers(named, "warehouse")).toBe(false);
		expect(parkedOf(named)).not.toContain("logs");
		expect(parkedOf(named)).toContain("warehouse");
		expect([...productsOf(["tracing", "evaluations"])].sort()).toEqual(["evaluations", "tracing"]);
	});

	it("throws a name that is no parked product, rather than leave it parked without a word", () => {
		expect(() => productsOf("logz")).toThrow(ProductsError);
		expect(() => productsOf("logs,logz")).toThrow(/`logz`, which is no parked product/);
		// The loop is always offered: it is not PRODUCTS' to name.
		expect(() => productsOf("flags")).toThrow(/always offered/);
		expect(() => productsOf("replay,errors")).toThrow(
			/`replay`, `errors`, which are no parked products/,
		);
	});

	it("offers everything where a deployment does not say which", () => {
		for (const product of PRODUCTS) expect(offers(undefined, product)).toBe(true);
		expect(parkedOf(undefined)).toEqual([]);
	});
});
