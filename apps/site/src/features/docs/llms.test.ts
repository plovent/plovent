import { readFileSync } from "node:fs";
import { SHIPPED_SKILLS, shippedSkill, shippedSkillMd } from "@plovent/skills";
import { describe, expect, it } from "vitest";

import { type LlmsPage, llmsFull, llmsIndex, skillFile } from "./llms.ts";

const ORIGIN = "https://plovent.example.com";
const pages: LlmsPage[] = [
	{
		url: "/docs",
		title: "Introduction",
		description: "Product analytics.",
		markdown: "\n\nIntro.\n\n## Start here [#start-here]\n\nSteps.\n",
	},
	{ url: "/docs/install", title: "Install on your site", markdown: "Install.\n" },
];

/** Every list item that is a link: its title, its target, and what follows it. */
const links = (text: string) =>
	[...text.matchAll(/^- \[(.+?)\]\((\S+?)\)(?:: (.*))?$/gmu)].map(([, title, url, notes]) => ({
		title,
		url,
		notes,
	}));

describe("/llms.txt", () => {
	const text = llmsIndex(ORIGIN, pages);

	it("opens as llmstxt.org has it: a title, then a summary in a blockquote", () => {
		expect(text.split("\n").slice(0, 3)).toEqual(["# Plovent", "", expect.stringMatching(/^> /u)]);
	});

	it("lists every docs page at this origin, then the full text", () => {
		expect(links(text).slice(0, 3)).toEqual([
			{ title: "Introduction", url: `${ORIGIN}/docs`, notes: "Product analytics." },
			{ title: "Install on your site", url: `${ORIGIN}/docs/install`, notes: undefined },
			{ title: expect.stringContaining("All of the docs"), url: `${ORIGIN}/llms-full.txt` },
		]);
	});

	it("lists every shipped skill, each link one the site serves", () => {
		const skills = links(text).filter((link) => link.url?.startsWith(`${ORIGIN}/skills/`));
		expect(skills.map((link) => link.title)).toEqual(SHIPPED_SKILLS.map((skill) => skill.name));
		for (const { url } of skills)
			expect(skillFile((url as string).slice(`${ORIGIN}/skills/`.length)), url).not.toBeNull();
	});

	it("says what each skill is for in its description's first sentence, not all of it", () => {
		const installing = links(text).find((link) => link.title === "installing-plovent");
		expect(installing?.notes).toMatch(/^Install Plovent in a site: .*one script tag\.$/u);
	});
});

describe("/llms-full.txt", () => {
	const text = llmsFull(ORIGIN, pages);

	it("gives every page whole, titled and marked by its URL, in order", () => {
		expect(text.indexOf('<page url="https://plovent.example.com/docs">')).toBeLessThan(
			text.indexOf('<page url="https://plovent.example.com/docs/install">'),
		);
		expect(text).toContain("# Introduction\n\n> Product analytics.\n\nIntro.");
		expect(text).toContain("# Install on your site\n\nInstall.\n\n</page>");
	});

	it("drops the ids Fumadocs writes after headings", () => {
		expect(text).toContain("## Start here\n");
		expect(text).not.toContain("[#start-here]");
	});
});

describe("/skills/<name>/<file>", () => {
	it("serves a skill's SKILL.md whole, frontmatter and all", () => {
		const skill = shippedSkill("installing-plovent");
		expect(skillFile("installing-plovent/SKILL.md")).toEqual({
			text: shippedSkillMd(skill as NonNullable<typeof skill>),
			type: "text/markdown",
		});
	});

	it("serves the example sites as they are in the repository, as plain text", () => {
		for (const [path, onDisk] of [
			["references/examples/astro/astro.config.mjs", "examples/astro/astro.config.mjs"],
			["references/examples/tanstack-start/src/start.ts", "examples/tanstack-start/src/start.ts"],
		] as const) {
			expect(skillFile(`installing-plovent/${path}`)).toEqual({
				text: readFileSync(new URL(`../../../../../${onDisk}`, import.meta.url), "utf8"),
				type: "text/plain",
			});
		}
	});

	it("serves nothing else", () => {
		for (const splat of [
			"",
			"installing-plovent",
			"installing-plovent/",
			"nope/SKILL.md",
			"installing-plovent/references/missing.md",
			"installing-plovent/../writing-plovent-sql/SKILL.md",
		])
			expect(skillFile(splat), splat).toBeNull();
	});
});
