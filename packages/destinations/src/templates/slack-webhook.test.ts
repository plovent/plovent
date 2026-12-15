/**
 * Plovent's Slack incoming-webhook template: PostHog's Slack template's
 * message shape (`blocks` and `text`), posted to a `hooks.slack.com` URL
 * alone, its header and sections cut to what Slack takes.
 */

import { describe, expect, it } from "vitest";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./slack-webhook.ts";

const INVALID_URL =
	"Invalid URL. The URL should match the format: https://hooks.slack.com/services/...";

const URL = "https://hooks.slack.com/services/T0/B0/placeholder";

const blocks = [
	{ type: "header", text: { type: "plain_text", text: "Alert 'Sign-ups' firing" } },
	{ type: "section", text: { type: "mrkdwn", text: "*Project:* Site", verbatim: true } },
];

const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	webhookUrl: URL,
	blocks,
	text: "Alert 'Sign-ups' firing",
	...overrides,
});

describe("Slack incoming-webhook template", () => {
	const harness = new HogTemplateTest(template);

	it("posts the blocks and the text to the webhook", () => {
		harness.runFunction(inputs());

		expect(harness.getMockFetchCalls()[0]).toEqual([
			URL,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: { text: "Alert 'Sign-ups' firing", blocks },
			},
		]);
	});

	it("posts the text alone where no blocks are given", () => {
		harness.runFunction(inputs({ blocks: null }));
		const [, options] = harness.getMockFetchCalls()[0] as [string, { body: unknown }];
		expect(options.body).toEqual({ text: "Alert 'Sign-ups' firing" });
		harness.runFunction(inputs({ blocks: [] }));
		const [, again] = harness.getMockFetchCalls()[0] as [string, { body: unknown }];
		expect(again.body).toEqual({ text: "Alert 'Sign-ups' firing" });
	});

	it("cuts a header past 150 characters and a section past 3,000, as Slack refuses them", () => {
		harness.runFunction(
			inputs({
				blocks: [
					{ type: "header", text: { type: "plain_text", text: "h".repeat(200) } },
					{ type: "section", text: { type: "mrkdwn", text: "s".repeat(5_000) } },
					{ type: "section", text: { type: "mrkdwn", text: "short" } },
					{ type: "divider" },
				],
			}),
		);
		const [, options] = harness.getMockFetchCalls()[0] as [
			string,
			{ body: { blocks: { type: string; text?: { text: string } }[] } },
		];
		const [header, long, short, divider] = options.body.blocks;
		expect(header?.text?.text).toBe(`${"h".repeat(149)}…`);
		expect(long?.text?.text).toBe(`${"s".repeat(2_999)}…`);
		expect(short?.text?.text).toBe("short");
		expect(divider).toEqual({ type: "divider" });
	});

	it("throws where Slack refuses the message", () => {
		harness.fetchResponses[URL] = { status: 400, body: "invalid_blocks" };
		expect(() => harness.runFunction(inputs())).toThrow(
			"Failed to post message to Slack: 400: invalid_blocks",
		);
		delete harness.fetchResponses[URL];
	});

	it.each([
		[URL, true],
		["https://hooks.slack.com/services/T0/B0/abc_DEF-123", true],
		["http://hooks.slack.com/services/T0/B0/abc", false],
		["https://hooks.slack.com.evil.example/services/T0/B0/abc", false],
		["https://hooks.slack.com@evil.example/services/T0/B0/abc", false],
		["https://hooksxslackxcom/services/T0/B0/abc", false],
		["https://hooks.slack.com/triggers/T0/B0/abc", false],
		["https://webhook.site/def", false],
		[`https://webhook.site/def#${URL}`, false],
		[`${URL}?redirect=https://evil.example`, false],
	])("posts only to a Slack incoming webhook's URL: %s", (url, allowed) => {
		if (allowed) {
			harness.runFunction(inputs({ webhookUrl: url }));
			expect(harness.getMockFetchCalls()).toHaveLength(1);
		} else {
			expect(() => harness.runFunction(inputs({ webhookUrl: url }))).toThrow(INVALID_URL);
			expect(harness.getMockFetchCalls()).toHaveLength(0);
		}
	});

	it("keeps the webhook's URL a secret input", () => {
		const url = template.inputs_schema.find((item) => item.key === "webhookUrl");
		expect(url?.secret).toBe(true);
	});
});
