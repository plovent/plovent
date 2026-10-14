import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// The helper in workerd itself: `HTMLRewriter` writing a returning visitor's
// flags into a page as it streams, and `cloudflare:workers`' tracing. Its
// Node tests are the core project's (src/**/*.test.ts).
export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
	test: {
		name: "worker",
		include: ["test/**/*.test.ts"],
	},
});
