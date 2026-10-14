/**
 * PostHog's Zapier template tests
 * (`posthog/cdp/templates/zapier/test_template_zapier.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./zapier.ts";

describe("Zapier template", () => {
	const harness = new HogTemplateTest(template);

	it("works with the path only", () => {
		harness.runFunction({ hook: "hooks/1/2", body: { hello: "world" }, debug: false });
		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://hooks.zapier.com/hooks/1/2",
			{ body: { hello: "world" }, method: "POST" },
		]);
		expect(harness.getMockPrintCalls()).toEqual([]);
	});

	it("strips the URL prefix", () => {
		harness.runFunction({
			hook: "https://hooks.zapier.com/hooks/catch/123456/abcdef/",
			body: { hello: "world" },
			debug: false,
		});
		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://hooks.zapier.com/hooks/catch/123456/abcdef/",
			{ body: { hello: "world" }, method: "POST" },
		]);
		expect(harness.getMockPrintCalls()).toEqual([]);
	});

	it("handles a leading slash", () => {
		harness.runFunction({
			hook: "/hooks/catch/123456/abcdef/",
			body: { hello: "world" },
			debug: false,
		});
		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://hooks.zapier.com/hooks/catch/123456/abcdef/",
			{ body: { hello: "world" }, method: "POST" },
		]);
		expect(harness.getMockPrintCalls()).toEqual([]);
	});
});
