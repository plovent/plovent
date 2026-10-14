/**
 * Every tool's arguments, as its input schema names them: each a real name,
 * none of them a header. The project of a deployment of several comes from
 * the endpoint (API.md §9), so the operations' `X-Plovent-Project`, a `$ref`
 * to the document's parameters, must never become an argument, nor an
 * argument named `undefined`, as it did while `$ref`s went unread.
 */

import { describe, expect, it } from "vitest";
import { TOOLS } from "./tools.ts";

const argumentsOf = (tool: (typeof TOOLS)[number]) =>
	Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});

describe("tools' arguments", () => {
	it("are each named", () => {
		const unnamed = TOOLS.filter((tool) => argumentsOf(tool).includes("undefined")).map(
			(tool) => tool.name,
		);
		expect(unnamed).toEqual([]);
	});

	it("never take the project's header", () => {
		const headers = TOOLS.filter((tool) =>
			argumentsOf(tool).some((name) => name.toLowerCase() === "x-plovent-project"),
		).map((tool) => tool.name);
		expect(headers).toEqual([]);
	});

	it("keep an operation's query parameters", () => {
		const events = TOOLS.find((tool) => tool.name === "event_names");
		expect(events && argumentsOf(events).length).toBeGreaterThan(0);
	});
});
