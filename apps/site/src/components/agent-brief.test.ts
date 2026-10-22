import { describe, expect, it } from "vitest";

import { briefFor } from "./agent-brief.ts";

const BRIEF = briefFor("https://plovent.example.com");

describe("the brief for a coding agent", () => {
	it("is a task, a working start and the installing-plovent skill, without its frontmatter", () => {
		expect(BRIEF.startsWith("Add plovent to this site")).toBe(true);
		const start = BRIEF.indexOf("--- A WORKING START");
		const reference = BRIEF.indexOf("--- REFERENCE: plovent's installing-plovent skill ---");
		expect(start).toBeGreaterThan(0);
		expect(reference).toBeGreaterThan(start);
		const skill = BRIEF.slice(reference);
		expect(skill).toContain("# Installing plovent in a site");
		expect(skill).not.toContain("adapted-from");
		expect(skill).not.toMatch(/^---\n/m);
	});

	it("links the skill's own files where the site serves them, the example sites among them", () => {
		expect(BRIEF).toContain(
			"(https://plovent.example.com/skills/installing-plovent/references/examples/astro/astro.config.mjs)",
		);
		expect(BRIEF).not.toContain("](references/");
	});

	it("installs as the skill does", () => {
		expect(BRIEF.slice(0, BRIEF.indexOf("--- REFERENCE"))).toContain("pnpm add -D @plovent/vite");
		expect(BRIEF).toContain("| TanStack Start | `pnpm add -D @plovent/vite` |");
	});
});
