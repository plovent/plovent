import { defineConfig } from "vitest/config";

// The app's tests render components, so they run in jsdom.
export default defineConfig({
	resolve: {
		alias: {
			// The charts' colours, which the build writes (vite.config.ts): any stylesheet stands in,
			// as the tests read no CSS.
			"virtual:kumo-chart.css": new URL("./src/styles/app.css", import.meta.url).pathname,
		},
	},
	test: {
		name: "app",
		// Node 25 on has a global `localStorage` and `sessionStorage`, undefined without
		// `--localstorage-file`, that hides jsdom's: the tests read the page's own.
		execArgv: ["--no-experimental-webstorage"],
		environment: "jsdom",
		include: ["src/**/*.test.{ts,tsx}"],
	},
});
