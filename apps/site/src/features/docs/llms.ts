/**
 * What the site tells an agent that reads it without MCP, as llmstxt.org
 * has it: `/llms.txt`, an index of the docs and Plovent's skills;
 * `/llms-full.txt`, the docs whole; and `/skills/<name>/<file>`, each
 * skill's files as plain text. The skills are the catalog `@plovent/skills`
 * ships and every deployment serves, so the site and a deployment cannot
 * drift, past a deployment being behind.
 */

import { SHIPPED_SKILLS, type ShippedSkill, shippedSkill, shippedSkillMd } from "@plovent/skills";

/** A docs page, as the index lists it and the full text gives it. */
export interface LlmsPage {
	/** Its path on the site, `/docs/…`. */
	url: string;
	title: string;
	description?: string;
	/** Its Markdown, MDX's components left as tags. */
	markdown: string;
}

const SUMMARY =
	"Plovent is analytics, experiments and self-improving pages for sites on Cloudflare: product analytics, session replay, error tracking, feature flags and experiments that run in your own Cloudflare account, built to be run by your coding agent. PostHog's SDKs send to it too, by changing one host.";

const SKILLS_NOTE =
	"Plovent's skills teach an agent its API. A deployment serves the same ones over MCP (`https://<your deployment>/v0/mcp`), and where the two differ, the deployment's matches what it runs. `installing-plovent` ships two whole example sites, TanStack Start and Astro, that Plovent's tests build on every change.";

/** The first sentence of a skill's description: what it is for, before the list of what it covers. */
const firstSentence = (text: string) => /^.*?\.(?=\s|$)/su.exec(text)?.[0] ?? text;

/** `/llms.txt`: the docs, the full text, and each skill's entry point, at this origin. */
export function llmsIndex(
	origin: string,
	pages: readonly LlmsPage[],
	skills: readonly ShippedSkill[] = SHIPPED_SKILLS,
): string {
	const link = (title: string, path: string, notes?: string) =>
		`- [${title}](${origin}${path})${notes ? `: ${notes}` : ""}`;
	return [
		"# Plovent",
		"",
		`> ${SUMMARY}`,
		"",
		"## Docs",
		"",
		...pages.map((page) => link(page.title, page.url, page.description)),
		link("All of the docs, as one Markdown file", "/llms-full.txt"),
		"",
		"## Skills",
		"",
		SKILLS_NOTE,
		"",
		...skills.map((skill) =>
			link(
				skill.name,
				skillPath(skill.name, "SKILL.md"),
				firstSentence(skill.frontmatter.description),
			),
		),
		"",
	].join("\n");
}

/** The id Fumadocs writes after a heading, `## Install [#install]`: noise to a reader. */
const HEADING_ID = /(?<=^#{1,6} .*?) \[#[\w-]+\]$/gmu;

/** `/llms-full.txt`: every docs page, in the sidebar's order. */
export function llmsFull(origin: string, pages: readonly LlmsPage[]): string {
	return [
		"# Plovent docs",
		"",
		`> ${SUMMARY}`,
		...pages.flatMap((page) => [
			"",
			`<page url="${origin}${page.url}">`,
			"",
			`# ${page.title}`,
			...(page.description ? ["", `> ${page.description}`] : []),
			"",
			page.markdown.replace(HEADING_ID, "").trim(),
			"",
			"</page>",
		]),
		"",
	].join("\n");
}

/** Where a skill's file is served on the site. */
export const skillPath = (name: string, file: string) => `/skills/${name}/${file}`;

/** A skill's file, by `<name>/<path>`, its text and type; null where there is none. */
export function skillFile(splat: string): { text: string; type: string } | null {
	const slash = splat.indexOf("/");
	if (slash < 0) return null;
	const skill = shippedSkill(splat.slice(0, slash));
	if (!skill) return null;
	const path = splat.slice(slash + 1);
	if (path === "SKILL.md") return { text: shippedSkillMd(skill), type: "text/markdown" };
	const file = skill.files.find((one) => one.path === path);
	// Text to read, never a script the site's own origin serves.
	if (!file) return null;
	return { text: file.content, type: path.endsWith(".md") ? "text/markdown" : "text/plain" };
}

/** A text response an agent reads: UTF-8, kept an hour at most, as the site deploys. */
export const textResponse = (text: string, type = "text/plain", status = 200) =>
	new Response(text, {
		status,
		headers: {
			"Content-Type": `${type}; charset=utf-8`,
			"Cache-Control": status === 200 ? "public, max-age=3600" : "no-store",
		},
	});
