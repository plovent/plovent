import { defineConfig } from "vitest/config";

// The ported @posthog/browser tests run in node, with the few browser globals
// they need supplied per test, as upstream runs them. The web context's tests
// ask for jsdom per file (`@vitest-environment jsdom`), as posthog-js's do.
export default defineConfig({
	test: {
		name: "browser",
		// Node 25 on has a global `localStorage` and `sessionStorage`, undefined without
		// `--localstorage-file`, that hides jsdom's: the tests read the page's own.
		execArgv: ["--no-experimental-webstorage"],
		globals: true,
		clearMocks: true,
		environment: "node",
		include: ["tests/**/*.spec.ts", "tests/**/*.test.ts"],
	},
});
