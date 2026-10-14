/**
 * PostHog's PostHog (replicator) template tests
 * (`posthog/cdp/templates/posthog/test_template_posthog.py` at `6e7cc9f`).
 * Not ported: `TestTemplateMigration`, which tests the migration from the
 * legacy replicator plugin (`TemplatePostHogMigrator` on Django's
 * `PluginConfig`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./posthog-replicator.ts";

describe("PostHog replicator template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction({
			host: "https://us.i.posthog.com",
			token: "TOKEN",
			include_all_properties: true,
			properties: { additional: "value" },
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://us.i.posthog.com/e",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: {
					token: "TOKEN",
					elements_chain: "",
					event: "event-name",
					timestamp: "2024-01-01T00:00:00Z",
					distinct_id: "distinct-id",
					properties: { $current_url: "https://example.com", additional: "value" },
				},
			},
		]);
	});

	it("doesn't include all properties", () => {
		harness.runFunction({
			host: "https://us.i.posthog.com",
			token: "TOKEN",
			include_all_properties: false,
			properties: { additional: "value" },
		});

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.properties", {
			additional: "value",
		});
	});
});
