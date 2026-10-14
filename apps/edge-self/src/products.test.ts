/**
 * What the Worker wires itself from (API.md §3.12): a parked product's own
 * bindings out, whatever is bound; shared ones kept while any of their
 * products is offered; and what the SDKs are told, less parked products'.
 */

import { describe, expect, it } from "vitest";
import { PRODUCTS, ProductsError } from "@plovent/schema";
import {
	offeredEnv,
	parkedBindings,
	PRODUCT_BINDINGS,
	productsFor,
	publishedDefinitions,
	SHARED_BINDINGS,
} from "./products.ts";

/** A deployment that binds everything, as a stand-in. */
function deployment(PRODUCTS?: string) {
	return {
		...(PRODUCTS === undefined ? {} : { PRODUCTS }),
		PERSON: "person",
		STREAM: "stream",
		FLAGS: "flags",
		LIBRARY: "library",
		DESTINATIONS: "destinations",
		DESTINATIONS_QUEUE: "destinations queue",
		ALERT_CHECKS: "alert checks",
		EXPERIMENT_POINTS: "experiment points",
		ISSUES: "issues",
		SYMBOL_SETS: "symbol sets",
		RECORDINGS: "recordings",
		HEATMAPS: "heatmaps",
		AI: "ai",
		...Object.fromEntries(
			[...Object.values(PRODUCT_BINDINGS).flat(), ...Object.keys(SHARED_BINDINGS)].map((key) => [
				key,
				key.toLowerCase(),
			]),
		),
	};
}

describe("the env a deployment wires itself from", () => {
	it("leaves every parked product's bindings out by default, and the loop's in", () => {
		const env = offeredEnv(deployment());
		for (const binding of [
			...Object.values(PRODUCT_BINDINGS).flat(),
			...Object.keys(SHARED_BINDINGS),
		])
			expect(env, binding).not.toHaveProperty(binding);
		for (const binding of [
			"PERSON",
			"STREAM",
			"FLAGS",
			"LIBRARY",
			"DESTINATIONS",
			"DESTINATIONS_QUEUE",
			"ALERT_CHECKS",
			"EXPERIMENT_POINTS",
			"ISSUES",
			"SYMBOL_SETS",
			"RECORDINGS",
			"HEATMAPS",
			"AI",
		])
			expect(env, binding).toHaveProperty(binding);
	});

	it("keeps every binding for `all`, and gives the env itself back", () => {
		const deployed = deployment("all");
		expect(offeredEnv(deployed)).toBe(deployed);
		expect(parkedBindings(productsFor(deployed)).size).toBe(0);
	});

	it("keeps a product's bindings where it is named, and a shared one for any of its products", () => {
		const logs = offeredEnv(deployment("logs"));
		expect(logs).toHaveProperty("LOGS");
		expect(logs).toHaveProperty("LOGS_LIMITER");
		expect(logs).toHaveProperty("LOGS_ALERT_CHECKS");
		expect(logs).toHaveProperty("LOG_ATTRIBUTES");
		expect(logs).not.toHaveProperty("TRACES");
		expect(logs).not.toHaveProperty("WAREHOUSE");
		const tracing = offeredEnv(deployment("tracing"));
		// Spans' attributes are counted in log_attributes.
		expect(tracing).toHaveProperty("LOG_ATTRIBUTES");
		expect(tracing).not.toHaveProperty("LOGS");
		// The imports object keeps views and revenue analytics' rates too.
		const views = offeredEnv(deployment("data_modeling"));
		expect(views).toHaveProperty("WAREHOUSE");
		expect(views).toHaveProperty("MODEL_RUNS");
		expect(views).not.toHaveProperty("WAREHOUSE_SYNCS");
		expect(offeredEnv(deployment("revenue_analytics"))).toHaveProperty("WAREHOUSE");
	});

	it("is the same object for the same env, and filters nothing twice", () => {
		const deployed = deployment("surveys");
		const env = offeredEnv(deployed);
		expect(offeredEnv(deployed)).toBe(env);
		expect(offeredEnv(env)).toBe(env);
		expect([...productsFor(env)]).toEqual(["surveys"]);
	});

	it("throws a name that is no product, before anything is wired", () => {
		expect(() => offeredEnv(deployment("surveys,dashboards"))).toThrow(ProductsError);
	});

	it("names a binding for every product, its own or shared", () => {
		expect(Object.keys(PRODUCT_BINDINGS).sort()).toEqual([...PRODUCTS].sort());
		for (const users of Object.values(SHARED_BINDINGS))
			for (const product of users) expect(PRODUCTS).toContain(product);
	});
});

describe("what the SDKs are told", () => {
	const definitions = {
		surveys: [{ id: "s" }],
		surveysOptIn: true,
		earlyAccessFeatures: [{ id: "f", stage: "beta" }],
		webExperiments: [{ id: 1 }],
		flags: [],
	};

	it("leaves out parked surveys and early access features: remote config and their endpoints show none", () => {
		const told = publishedDefinitions(definitions, new Set());
		expect(told).toMatchObject({ surveys: [], surveysOptIn: false, earlyAccessFeatures: [] });
		// Web experiments are the loop's.
		expect(told.webExperiments).toEqual([{ id: 1 }]);
	});

	it("keeps them where offered", () => {
		expect(publishedDefinitions(definitions, new Set(["surveys", "early_access_features"]))).toBe(
			definitions,
		);
		expect(publishedDefinitions(definitions, new Set(["surveys"]))).toMatchObject({
			surveys: [{ id: "s" }],
			surveysOptIn: true,
			earlyAccessFeatures: [],
		});
	});
});
