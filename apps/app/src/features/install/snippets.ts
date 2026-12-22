/**
 * What a site adds to send its events, by what it's built with, as the
 * install guide has it (apps/site/content/docs/install.mdx), with this
 * deployment's address and the project's token already in place.
 */

/** The browser client's version the script tag pins, the guide's own. */
const BROWSER = "0.2.2";

export const FRAMEWORKS = [
	{ value: "start", label: "TanStack Start", docs: "#tanstack-start" },
	{ value: "astro", label: "Astro", docs: "#astro" },
	{ value: "vite", label: "Vite", docs: "#any-other-vite-site" },
	{ value: "script", label: "Script tag", docs: "#anything-else-one-script-tag" },
	{ value: "beacon", label: "Page views only", docs: "" },
] as const;

export type Framework = (typeof FRAMEWORKS)[number]["value"];

export interface Step {
	/** What to do with it: the file it goes in, or that it's run. */
	title: string;
	code: string;
}

const START_CONFIG = `import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [plovent(), cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
});`;

const START_MIDDLEWARE = `import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "@plovent/vite/tanstack-start";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));`;

const VITE_CONFIG = `import { plovent } from "@plovent/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [plovent()] });`;

/** The steps for a framework, in order. */
export function stepsFor(framework: Framework, deployment: string, token: string): Step[] {
	const env = {
		title: "In .env",
		code: `PLOVENT_HOST=${deployment}\nPLOVENT_PROJECT_TOKEN=${token}`,
	};
	switch (framework) {
		case "start":
			return [
				{ title: "Add the plugin", code: "pnpm add -D @plovent/vite" },
				{ title: "In vite.config.ts", code: START_CONFIG },
				{ title: "In src/start.ts", code: START_MIDDLEWARE },
				env,
			];
		case "astro":
			return [
				{ title: "Add the integration", code: "pnpm astro add @plovent/astro" },
				{
					title: "In wrangler.jsonc, your Worker's entry",
					code: `{\n	"main": "@plovent/astro/worker",\n}`,
				},
				env,
			];
		case "vite":
			return [
				{ title: "Add the plugin", code: "pnpm add -D @plovent/vite" },
				{ title: "In vite.config.ts", code: VITE_CONFIG },
				env,
			];
		case "script":
			return [
				{
					title: "In every page's head",
					code: `<script src="https://cdn.jsdelivr.net/npm/@plovent/browser@${BROWSER}/dist/plovent-browser.min.js"></script>
<script>
	plovent
		.createPostHog({
			projectToken: "${token}",
			apiHost: "${deployment}/posthog",
			consent: "auto",
			extensions: [
				plovent.errors(),
				plovent.flags(),
				plovent.sessionReplay(),
				plovent.autocapture(),
				plovent.heatmaps(),
				plovent.deadClicks(),
			],
		})
		.then((posthog) => {
			window.posthog = posthog;
			plovent.consentBanner(posthog, { privacyUrl: "/privacy" });
		});
</script>`,
				},
			];
		case "beacon":
			return [
				{
					title: "In every page's head",
					code: `<script defer src="${deployment}/posthog/v.js" data-token="${token}"></script>`,
				},
			];
	}
}
