/**
 * The MCP server's subscription tools (API.md §5.40, §9), Plovent's own:
 * three reads — the list, one subscription, its deliveries — each built
 * from the API's contract, each needing `subscription:read` and the library
 * object, and each turned into the API request it stands for.
 */

import { describe, expect, it } from "vitest";
import { TOOLS } from "./tools.ts";

const tool = (name: string) => {
	const found = TOOLS.find((one) => one.name === name);
	if (!found) throw new Error(`no tool ${name}`);
	return found;
};

describe("the subscription tools", () => {
	it("read with subscription:read alone, where the library object is", () => {
		for (const name of ["subscriptions", "subscription", "subscription_deliveries"]) {
			expect(tool(name)).toMatchObject({ scopes: ["subscription:read"], feature: "library" });
			expect(tool(name).writes).toBeUndefined();
		}
	});

	it("take the list's parameters, and answer its shape", () => {
		const list = tool("subscriptions");
		expect(Object.keys(list.inputSchema.properties as object)).toEqual(
			expect.arrayContaining([
				"insight",
				"insights",
				"dashboard",
				"dashboard_tiles",
				"resource_type",
				"created_by",
				"search",
				"limit",
				"offset",
			]),
		);
		expect(list.outputSchema).toMatchObject({ properties: { subscriptions: { type: "array" } } });
		expect(list.request({ resource_type: "dashboard", limit: 5 })).toEqual({
			method: "GET",
			path: "/v0/subscriptions",
			query: [
				["resource_type", "dashboard"],
				["limit", "5"],
			],
		});
	});

	it("name one subscription by its id, and refuse a call without one", () => {
		expect(tool("subscription").request({ id: 12 })).toEqual({
			method: "GET",
			path: "/v0/subscriptions/12",
			query: [],
		});
		expect(tool("subscription").request({})).toHaveProperty("refused");
		expect(tool("subscription_deliveries").request({ id: 12, status: "failed" })).toEqual({
			method: "GET",
			path: "/v0/subscriptions/12/deliveries",
			query: [["status", "failed"]],
		});
		expect(tool("subscription_deliveries").request({ id: "12" })).toHaveProperty("refused");
		expect(tool("subscription_deliveries").inputSchema.required).toEqual(["id"]);
	});
});
