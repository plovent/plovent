/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/parsers/node.spec.ts.
 */

import { nodeStackLineParser } from "../../src/errors/parsers/node.ts";

describe("nodeStackLineParser", () => {
	it.each([
		["at async Promise.all (index 3)", "Promise.all"],
		["at async Promise.all (index 472)", "Promise.all"],
		["at async Promise.any (index 11)", "Promise.any"],
	])("canonicalizes the V8 Promise index in %s", (line, functionName) => {
		expect(nodeStackLineParser(line, "node:javascript")).toEqual({
			filename: "node:internal/promise",
			module: undefined,
			function: functionName,
			lineno: undefined,
			colno: undefined,
			in_app: false,
			platform: "node:javascript",
		});
	});
});
