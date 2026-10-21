/**
 * PostHog's Microsoft Teams template tests
 * (`products/cdp/backend/templates/microsoft_teams/test_template_microsoft_teams.py` at `0899a94`).
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./microsoft-teams.ts";

const INVALID_URL =
	"Invalid URL. The URL should match either Azure Logic Apps format (https://<region>.logic.azure.com:443/workflows/...), Power Platform format (https://<tenant>.webhook.office.com/webhookb2/...), Power Automate format (https://<region>.powerautomate.com/... or https://<region>.flow.microsoft.com/...), or Power Platform environment format (https://<tenant>.environment.api.powerplatform.com:443/powerautomate/automations/direct/[<cluster>/]workflows/...)";

const LOGIC_APPS =
	"https://prod-180.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01";

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	webhookUrl: LOGIC_APPS,
	text: "**max@posthog.com** triggered event: '$pageview'",
	...overrides,
});

describe("Microsoft Teams template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(inputs());

		expect(harness.getMockFetchCalls()[0]).toEqual([
			LOGIC_APPS,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: {
					type: "message",
					attachments: [
						{
							contentType: "application/vnd.microsoft.card.adaptive",
							contentUrl: null,
							content: {
								$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
								type: "AdaptiveCard",
								version: "1.2",
								body: [
									{
										type: "TextBlock",
										text: "**max@posthog.com** triggered event: '$pageview'",
										wrap: true,
									},
								],
							},
						},
					],
				},
			},
		]);
	});

	it.each([
		[LOGIC_APPS, true],
		["https://tenant.webhook.office.com/webhookb2/guid1/IncomingWebhook/guid2/guid3", true],
		["https://region.powerautomate.com/workflows/guid1/triggers/manual/guid2", true],
		["https://region.flow.microsoft.com/workflows/guid1/triggers/manual/guid2", true],
		[
			"https://tenant.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/guid1/triggers/manual/paths/invoke?api-version=1",
			true,
		],
		[
			"https://tenant.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/guid1/triggers/manual/paths/invoke?api-version=1",
			true,
		],
		[
			"https://tenant.df.environment.api.powerplatform.com:443/powerautomate/automations/direct/cu/11/workflows/guid1/triggers/manual/paths/invoke?api-version=1",
			true,
		],
		["https://webhook.site/def", false],
		[`https://webhook.site/def#${LOGIC_APPS}`, false],
	])("allows only a Teams webhook's URL: %s", (url, allowed) => {
		if (allowed) {
			harness.runFunction(inputs({ webhookUrl: url }));
			expect(harness.getMockFetchCalls()).toHaveLength(1);
		} else {
			expect(() => harness.runFunction(inputs({ webhookUrl: url }))).toThrow(INVALID_URL);
		}
	});
});
