import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
	test: {
		name: "adapters",
		// Only `test/`: the Node-side adapter tests live in `src/` and run in
		// the core project. What is here needs a real Cache API.
		include: ["test/**/*.test.ts"],
	},
});
