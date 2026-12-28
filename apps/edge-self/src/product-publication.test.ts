import { StaticTenantResolver } from "@plovent/adapters";
import { handleApi, MemoryTokenStore } from "@plovent/api";
import { handleRequest } from "@plovent/edge";
import { definitionsOf, MemoryFlagStore } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { productsOf } from "@plovent/schema";
import { expect, it } from "vitest";
import { publishedDefinitions } from "./products.ts";

it("publishes launched surveys and beta features from management to the SDK only while offered", async () => {
	const project = "publication-test";
	const token = "phc_publication_test";
	const admin = "publication-admin-for-tests";
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const now = Date.parse("2026-12-10T12:00:00Z");
	let products = productsOf("surveys,early_access_features");
	const write = async (path: string, body: unknown, method = "POST") => {
		const response = await handleApi(
			new Request(`https://example.test/v0/${path}`, {
				method,
				headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			{ ADMIN_TOKEN: admin, PROJECT_ID: project },
			{ tokens, flags, products, now: () => now },
		);
		if (!response) throw new Error(path);
		const text = await response.text();
		expect(response.ok, text).toBe(true);
		return JSON.parse(text) as { id: string };
	};
	const read = async (path: string) => {
		const response = await handleRequest(
			new Request(`https://example.test/posthog/api/${path}/?token=${token}`),
			{
				deps: { tenants: new StaticTenantResolver(token, project) } as unknown as IngestDeps,
				flags: () => ({
					definitions: async () =>
						publishedDefinitions(await definitionsOf(flags, project, now), products),
					person: async () => null,
					timezone: "UTC",
					geoip: {},
				}),
			},
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	const survey = await write("surveys", {
		name: "Feedback",
		type: "popover",
		questions: [{ type: "open", question: "How was checkout?" }],
	});
	expect(await read("surveys")).toEqual({ surveys: [] });
	await write(`surveys/${survey.id}`, { start_date: "2026-12-09T12:00:00Z" }, "PATCH");
	const feature = await write("early_access_features", { name: "Checkout beta", stage: "beta" });
	const liveSurvey = { surveys: [{ id: survey.id, name: "Feedback" }] };
	const liveFeature = {
		earlyAccessFeatures: [{ id: feature.id, name: "Checkout beta", stage: "beta" }],
	};
	expect(await read("surveys")).toMatchObject(liveSurvey);
	expect(await read("early_access_features")).toMatchObject(liveFeature);
	products = productsOf("early_access_features");
	expect(await read("surveys")).toEqual({ surveys: [] });
	expect(await read("early_access_features")).toMatchObject(liveFeature);
	products = productsOf("surveys");
	expect(await read("surveys")).toMatchObject(liveSurvey);
	expect(await read("early_access_features")).toEqual({ earlyAccessFeatures: [] });
});
