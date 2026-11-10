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
		expect([...productsOf("surveys, ALL")].sort()).toEqual([...PRODUCTS].sort());
		expect(parkedOf(productsOf("all"))).toEqual([]);
	});

	it("offers those it names, whatever their case and spaces, from a list or an array", () => {
		const named = productsOf(" Surveys,notebooks ,prompts");
		expect([...named].sort()).toEqual(["notebooks", "prompts", "surveys"]);
		expect(offers(named, "surveys")).toBe(true);
		expect(offers(named, "warehouse")).toBe(false);
		expect(parkedOf(named)).not.toContain("surveys");
		expect(parkedOf(named)).toContain("warehouse");
		expect([...productsOf(["subscriptions", "evaluations"])].sort()).toEqual([
			"evaluations",
			"subscriptions",
		]);
	});

	it("throws a name that is no parked product, rather than leave it parked without a word", () => {
		expect(() => productsOf("survey")).toThrow(ProductsError);
		expect(() => productsOf("surveys,survey")).toThrow(/`survey`, which is no parked product/);
		// Logs, metrics and traces are retired: Cloudflare's own observability keeps them.
		expect(() => productsOf("logs")).toThrow(ProductsError);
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
