// @vitest-environment node
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FRAMEWORKS, stepsFor } from "./snippets.ts";

const GUIDE = readFileSync(
	new URL("../../../../site/content/docs/install.mdx", import.meta.url),
	"utf8",
);

describe("what a site adds to send its events", () => {
	it("is what the install guide has, with the guide's own address and token put in", () => {
		for (const { value } of FRAMEWORKS.filter((one) => one.value !== "beacon"))
			for (const { code } of stepsFor(value, "https://plovent.example.com", "phc_…"))
				expect(GUIDE, value).toContain(code);
	});

	it("holds the deployment and the token of the project it's shown for", () => {
		for (const { value } of FRAMEWORKS) {
			const all = stepsFor(value, "https://events.example.com", "phc_shop")
				.map((step) => step.code)
				.join("\n");
			expect(all, value).toContain("https://events.example.com");
			expect(all, value).toContain("phc_shop");
		}
	});
});
