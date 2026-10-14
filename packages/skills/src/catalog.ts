/**
 * plovent's own skills (API.md §5.44): the directories of `skills/`,
 * compiled by `scripts/build.ts` into `catalog.generated.ts` — each file's
 * text, digest and size, each `SKILL.md`'s frontmatter as its YAML reads —
 * so a deployment serves the skills that describe the API it runs, from
 * memory, with nothing fetched. They change with a release, never between.
 */

import { SHIPPED } from "./catalog.generated.ts";
import { type Digest, type OutlineEntry, renderSkillMd, type SkillFrontmatter } from "./format.ts";

/** A file of a shipped skill, besides its `SKILL.md`. */
export interface ShippedFile extends Digest {
	/** Its path in the skill, `/`-separated: `references/guide.md`. */
	path: string;
	content: string;
	content_type: string;
	/** Its lines and characters, as a project skill's manifest counts them. */
	line_count: number;
	char_count: number;
}

/** One of plovent's own skills. */
export interface ShippedSkill {
	name: string;
	/** Its frontmatter, as YAML reads the block: what a listing carries. */
	frontmatter: SkillFrontmatter;
	/** The frontmatter block as written, `---` to `---`. */
	head: string;
	/** What follows the block's blank line. */
	body: string;
	/** The whole `SKILL.md`'s digest and size. */
	skill_md: Digest;
	outline: OutlineEntry[];
	/** Its other files, by path. */
	files: ShippedFile[];
}

/** Every shipped skill, by name. */
export const SHIPPED_SKILLS: readonly ShippedSkill[] = SHIPPED;

const BY_NAME = new Map(SHIPPED.map((skill) => [skill.name, skill]));

/** The shipped skill of this name, or null. */
export const shippedSkill = (name: string): ShippedSkill | null => BY_NAME.get(name) ?? null;

/** Whether plovent ships a skill of this name: a project may not take one (PostHog's rule). */
export const isShippedName = (name: string): boolean => BY_NAME.has(name.toLowerCase());

/** A shipped skill's `SKILL.md`, exactly as its digest covers it. */
export const shippedSkillMd = (skill: ShippedSkill): string =>
	renderSkillMd(skill.head, skill.body);
