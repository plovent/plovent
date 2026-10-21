/**
 * PostHog's Discord template tests
 * (`products/cdp/backend/templates/discord/test_template_discord.py` at `0899a94`).
 */

import { describe, expect, it } from "vitest";
import { template } from "./discord.ts";
import { HogTemplateTest } from "./harness.fixture.ts";

const INVALID_URL =
	"Invalid URL. The URL should match the format: https://discord.com/api/webhooks/...";

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	webhookUrl: "https://discord.com/api/webhooks/00000000000000000/xxxxxxxxxxxxxx",
	content: "Alert <@123456789> triggered",
	...overrides,
});

describe("Discord template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(inputs());

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://discord.com/api/webhooks/00000000000000000/xxxxxxxxxxxxxx",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: {
					content: "Alert <@123456789> triggered",
					allowed_mentions: { parse: [] },
				},
			},
		]);
	});

	it.each([
		["none", []],
		["roles_users", ["roles", "users"]],
		["everyone", ["everyone", "roles", "users"]],
	])("maps allowed mentions %s to its parse list", (choice, expected) => {
		harness.runFunction(inputs({ allowedMentions: choice }));

		const [, options] = harness.getMockFetchCalls()[0] as [string, { body: unknown }];
		expect((options.body as { allowed_mentions: unknown }).allowed_mentions).toEqual({
			parse: expected,
		});
	});

	it.each([
		["https://discord.com/api/webhooks/abc", true],
		["https://webhook.site/def", false],
		["https://webhook.site/def#https://discord.com/api/webhooks/abc", false],
	])("allows only a Discord webhook's URL: %s", (url, allowed) => {
		if (allowed) {
			harness.runFunction(inputs({ webhookUrl: url }));
			expect(harness.getMockFetchCalls()).toHaveLength(1);
		} else {
			expect(() => harness.runFunction(inputs({ webhookUrl: url }))).toThrow(INVALID_URL);
		}
	});
});
