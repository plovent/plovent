/**
 * The MCP server's subscription tool (API.md §5.40, §9), Plovent's own:
 * three reads in one — the list, one subscription by `id`, its deliveries
 * with `deliveries: true` — each built from the API's contract, needing
 * `subscription:read` and the library object, and each turned into the API
 * request it stands for; `subscription` and `subscription_deliveries`, the
 * tools they were, still answer by those names.
 */

import { describe, expect, it } from "vitest";
import { tools } from "./tools.ts";

const tool = (name: string) => {
	const found = tools().find((one) => one.name === name);
	if (!found) throw new Error(`no tool ${name}`);
	return found;
};

describe("the subscription tools", () => {
	it("read with subscription:read alone, where the library object is", () => {
		expect(tool("subscriptions")).toMatchObject({
			scopes: ["subscription:read"],
			feature: "library",
			retired: { subscription: {}, subscription_deliveries: {} },
		});
		expect(tool("subscriptions").writes).toBeUndefined();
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
		expect(list.outputSchema.anyOf).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					properties: expect.objectContaining({
						subscriptions: expect.objectContaining({ type: "array" }),
					}),
				}),
			]),
		);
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
		const subscriptions = tool("subscriptions");
		expect(subscriptions.request({ id: 12 })).toEqual({
			method: "GET",
			path: "/v0/subscriptions/12",
			query: [],
		});
		expect(subscriptions.request({ id: "12" })).toHaveProperty("refused");
		expect(subscriptions.request({ id: 12, deliveries: true, status: "failed" })).toEqual({
			method: "GET",
			path: "/v0/subscriptions/12/deliveries",
			query: [["status", "failed"]],
		});
		expect(subscriptions.request({ deliveries: true })).toEqual({
			refused: "`subscriptions` so asked needs `id`",
		});
		// A delivery's `status` is not one subscription's: each read takes only its own.
		expect(subscriptions.request({ id: 12, status: "failed" })).toHaveProperty("refused");
	});
});
