/**
 * The templates Plovent ships, compiled here. Where PostHog's Node tests
 * committed the bytecode its compiler wrote (`nodejs/tests/fixtures/hog-bytecode`
 * at `6e7cc9f`, keyed by the SHA-256 of the source), this compiler must
 * write the same: each template's code, and each input default as Node's
 * template tests compile it (`return f'<value>'`).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { compileHog } from "@plovent/hog";
import { describe, expect, it } from "vitest";
import { generateTemplateBytecode } from "../validation.ts";
import { TEMPLATES } from "./index.ts";

const FIXTURES = new URL("../fixtures/hog-bytecode/", import.meta.url).pathname;
const fixture = (source: string): unknown | undefined => {
	const path = `${FIXTURES}${createHash("sha256").update(source).digest("hex")}.json`;
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
};

const leaves = (value: unknown): string[] =>
	typeof value === "string"
		? [value]
		: Array.isArray(value)
			? value.flatMap(leaves)
			: value && typeof value === "object"
				? Object.values(value).flatMap(leaves)
				: [];

describe("templates", () => {
	it("are the first set, each once", () => {
		expect(TEMPLATES.map((template) => template.id)).toEqual([
			"template-webhook",
			"template-zapier",
			"template-make",
			"template-posthog-replicator",
			"template-brevo",
			"template-customerio",
			"template-june",
			"template-klaviyo-event",
			"template-klaviyo-user",
			"template-loops",
			"template-loops-event",
			"template-pagerduty",
			"template-kudosity-sms",
			"template-knock",
			"template-clearbit",
			"template-slack-webhook",
			"template-discord",
			"template-microsoft-teams",
			"template-email",
			"template-coding-agent-webhook",
			"template-claude-code-routine",
			"template-devin-session",
			"template-cursor-agent",
			"template-segment-exposure",
			"template-amplitude-exposure",
			"template-mixpanel-exposure",
			"template-meta-conversions",
			"template-google-conversions",
			"template-openai-conversions",
			"template-microsoft-conversions",
		]);
	});

	let matched = 0;
	for (const template of TEMPLATES) {
		it(`${template.id} compiles, as PostHog's compiler wrote it where known`, () => {
			const bytecode = compileHog(template.code);
			const expected = fixture(template.code);
			if (expected !== undefined) {
				expect(bytecode).toEqual(expected);
				matched++;
			}
			for (const item of template.inputs_schema) {
				if (item.templating === false) continue;
				for (const leaf of leaves(item.default)) {
					const source = `return f'${leaf}'`;
					const known = fixture(source);
					if (known !== undefined) {
						expect(compileHog(source), `${item.key}: ${leaf}`).toEqual(known);
						matched++;
					}
				}
				// As a function's input is compiled when it is saved.
				expect(() => generateTemplateBytecode(item.default, new Set()), item.key).not.toThrow();
			}
		});
	}

	it("met every committed fixture", () => {
		expect(matched).toBeGreaterThanOrEqual(readdirSync(FIXTURES).length);
	});
});
