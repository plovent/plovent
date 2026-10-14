import { defineConfig } from "vitest/config";

// The ported @posthog/browser tests run in node, with the few browser globals
// they need supplied per test, as upstream runs them. The web context's tests
// ask for jsdom per file (`@vitest-environment jsdom`), as posthog-js's do.
export default defineConfig({
	test: {
		name: "browser",
		globals: true,
		clearMocks: true,
		environment: "node",
		include: ["tests/**/*.spec.ts", "tests/**/*.test.ts"],
	},
});
