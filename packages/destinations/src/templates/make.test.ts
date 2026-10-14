/**
 * PostHog's Make template tests
 * (`posthog/cdp/templates/make/test_template_make.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./make.ts";

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	webhookUrl: "https://hook.xxx.make.com/xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
	body: {
		data: {
			eventUuid: "uuid-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
			event: "$pageview",
			teamId: "teamId-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
			distinctId: "distinctId-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
			properties: { uuid: "person-uuid-xxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
		},
	},
	...overrides,
});

/** What a run raised, as `pytest.raises` catches it. */
function raises(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("DID NOT RAISE");
}

describe("Make template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(inputs());
		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://hook.xxx.make.com/xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: {
					data: {
						eventUuid: "uuid-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
						event: "$pageview",
						teamId: "teamId-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
						distinctId: "distinctId-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
						properties: { uuid: "person-uuid-xxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
					},
				},
			},
		]);
	});

	it("only allows the teams URL", () => {
		const cases: [string, boolean][] = [
			["https://hook.xxx.make.com/xxxxxxxxxxxxxxxxxxxxxxxxxxxx", true],
			["https://webhook.site/def", false],
			["https://webhook.site/def#https://hook.xxx.make.com/xxxxxxxxxxxxxxxxxxxxxxxxxxxx", false],
		];
		for (const [url, allowed] of cases) {
			if (allowed) {
				harness.runFunction(inputs({ webhookUrl: url }));
				expect(harness.getMockFetchCalls()).toHaveLength(1);
			} else {
				const error = raises(() => harness.runFunction(inputs({ webhookUrl: url })));
				expect(error).toHaveProperty(
					"message",
					"Invalid URL. The URL should match the format: https://hook.<region>.make.com/<hookUrl>",
				);
			}
		}
	});
});
