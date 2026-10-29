import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// SQL_LIMITS_STRICT holds each Durable Object's SQL to Cloudflare's
// documented limits (`objectSql` in packages/schema/src/sql-strict.ts).
export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { SQL_LIMITS_STRICT: "true" } },
		}),
	],
	test: {
		name: "dedupe",
		include: ["src/**/*.test.ts"],
	},
});
