/**
 * What "Copy for your agent" hands a coding agent: a task line, a working
 * snippet, and Plovent's `installing-plovent` skill whole, the file
 * `@plovent/skills` ships and every deployment serves, so the brief and the
 * skill cannot drift. Its YAML frontmatter is for the tools that load skills,
 * noise to an agent reading the brief as prose, so it is left out.
 *
 * A module of its own: the landing page loads it once it is idle, or as
 * someone reaches for the button, never in its first load (agent-copy.tsx).
 */

import skill from "@plovent/skills/skills/installing-plovent/SKILL.md?raw";

const TASK = `Add Plovent to this site: product analytics, error tracking, feature flags and session replay, landing in my own Cloudflare account.

1. Work out what the site is built with, and install Plovent as the skill below says for it: TanStack Start, Astro, any other Vite site, or one script tag for anything else.
2. Ask me for my Plovent deployment's URL (PLOVENT_HOST) and the project's token (PLOVENT_PROJECT_TOKEN), and never guess them.
3. The token that uploads source maps (PLOVENT_API_TOKEN) goes in CI's secrets only: never in a tracked file, and kept out of this conversation where you can.
4. Build, and check it worked as the skill's "Confirm it worked" says.

If my deployment is connected to you over MCP, it serves this same skill, installing-plovent; where the two differ, the deployment's is the one that matches it.`;

const SNIPPET = `pnpm add -D @plovent/vite

# .env
PLOVENT_HOST=https://plovent.example.com
PLOVENT_PROJECT_TOKEN=phc_…

// vite.config.ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [plovent(), cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
});

// src/start.ts
import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "@plovent/vite/tanstack-start";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));`;

/** A leading `---` YAML frontmatter block, which the skill opens with. */
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n+/;

/** A link to one of the skill's own files, `](references/…)`, which a pasted brief cannot follow. */
const SKILL_LINK = /\]\((references\/[^)\s]+)\)/gu;

/**
 * The brief, as the button copies it from a page at this origin: the skill's
 * links to its files, the example sites among them, made links to where the
 * site serves them (`/skills/…`).
 */
export const briefFor = (origin: string) =>
	[
		TASK,
		"--- A WORKING START: TanStack Start on Cloudflare ---",
		SNIPPET,
		"--- REFERENCE: Plovent's installing-plovent skill ---",
		skill
			.replace(FRONTMATTER, "")
			.trim()
			.replace(SKILL_LINK, (_, path: string) => `](${origin}/skills/installing-plovent/${path})`),
	].join("\n\n");
