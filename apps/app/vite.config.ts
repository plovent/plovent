import { readFileSync } from "node:fs";

import { ChartPalette } from "@cloudflare/kumo/components/chart";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * .dev.vars (gitignored): the deployment development reads, and a token for
 * it. The token stays in this server, which adds it to what it forwards; the
 * page never holds one.
 */
const devVars = (): Record<string, string> => {
	try {
		return Object.fromEntries(
			readFileSync(new URL(".dev.vars", import.meta.url), "utf8")
				.split("\n")
				.flatMap((line) => {
					const at = line.indexOf("=");
					return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : [];
				}),
		);
	} catch {
		return {};
	}
};

/** Names the deployment in the page, as a host does when it serves it. */
const deployment = (url: string | undefined): Plugin => ({
	name: "plovent-deployment",
	transformIndexHtml: (html) =>
		url
			? html.replace(
					'<meta name="plovent-deployment" content="" />',
					`<meta name="plovent-deployment" content="${url}" />`,
				)
			: html,
});

/**
 * Kumo's chart colours as CSS, read from the Kumo installed when the app is
 * built, so a Kumo update recolours the charts: its series, the grey of
 * a disabled series (a chart's period before) and its axis text, in both modes.
 * Read here, not in the page, as importing them there brings all of Kumo's
 * chart code along.
 */
const kumoChartColours = (): Plugin => {
	const id = "virtual:kumo-chart.css";
	const colours = (dark: boolean) =>
		[
			// Its six series colours, as a chart of several lines (series-chart.tsx) takes them in turn.
			...[0, 1, 2, 3, 4, 5].map((i) => `--chart-${i + 1}: ${ChartPalette.categorical(i, dark)};`),
			`--chart-before: ${ChartPalette.semantic("Disabled", dark)};`,
			`--chart-axis: ${ChartPalette.text("primary", dark)};`,
		].join(" ");
	return {
		name: "plovent-kumo-chart-colours",
		resolveId: (source) => (source === id ? `\0${id}` : undefined),
		load: (resolved) =>
			resolved === `\0${id}`
				? `:root { ${colours(false)} }\n[data-mode="dark"] { ${colours(true)} }\n`
				: undefined,
	};
};

export default defineConfig(({ command }) => {
	const vars = command === "serve" ? devVars() : {};
	return {
		// One build for every host, each serving it at its root.
		base: "/",
		server: {
			port: 3300,
			strictPort: true,
			proxy: vars.PLOVENT_API_URL
				? {
						"/v0": {
							target: vars.PLOVENT_API_URL,
							changeOrigin: true,
							headers: { authorization: `Bearer ${vars.PLOVENT_API_TOKEN ?? ""}` },
						},
					}
				: undefined,
		},
		// Fonts stay files: a data: URL would need font-src data: in a host's CSP.
		// Its files under /_app/, clear of the host's own: the auth Worker's player is at /assets/,
		// and posthog-js loads its scripts from the deployment's /static/.
		build: {
			assetsDir: "_app",
			assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
		},
		plugins: [
			deployment(vars.PLOVENT_API_URL),
			kumoChartColours(),
			tanstackRouter({ target: "react", autoCodeSplitting: true }),
			tailwindcss(),
			// React Compiler through oxc's Rust port: one pass, no Babel.
			react({ compiler: true }),
		],
	};
});
