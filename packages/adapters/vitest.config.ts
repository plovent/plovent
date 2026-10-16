import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// SQL_LIMITS_STRICT holds the usage object's SQL to Cloudflare's documented
// limits, which a local workerd keeps looser: `objectSql` in
// packages/schema/src/sql-strict.ts.
export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { SQL_LIMITS_STRICT: "true" } },
		}),
	],
	test: {
		name: "adapters",
		// Only `test/`: the Node-side adapter tests live in `src/` and run in
		// the core project. What is here needs a real Cache API, or a real
		// Durable Object.
		include: ["test/**/*.test.ts"],
	},
});
