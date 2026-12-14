/**
 * The MCP server's `get_brand` (API.md §5.53): the project's brand pack,
 * read with `project:read` where the flags object is, the current one or a
 * kept one by hash, never a write.
 */

import { describe, expect, it } from "vitest";
import { tools } from "./tools.ts";

const tool = (name: string) => {
	const found = tools().find((one) => one.name === name);
	if (!found) throw new Error(`no tool ${name}`);
	return found;
};

describe("get_brand", () => {
	it("reads with project:read alone, where the flags object is, and writes nothing", () => {
		const brand = tool("get_brand");
		expect(brand).toMatchObject({ scopes: ["project:read"], feature: "flags" });
		expect(brand.writes).toBeUndefined();
		expect(Object.keys(brand.inputSchema.properties as object)).toEqual(["hash"]);
	});

	it("asks for the current pack, or a kept one by its hash", () => {
		expect(tool("get_brand").request({})).toEqual({ method: "GET", path: "/v0/brand", query: [] });
		expect(tool("get_brand").request({ hash: "ab".repeat(32) })).toEqual({
			method: "GET",
			path: "/v0/brand",
			query: [["hash", "ab".repeat(32)]],
		});
	});
});
