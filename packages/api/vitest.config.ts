import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// In workerd, because the tokens live in a Durable Object and verified ones
// in the Cache API, and because a Worker is where this runs: a check that
// passes in Node and fails without code generation is exactly what to catch.
//
// SQL_LIMITS_STRICT holds each Durable Object's SQL to Cloudflare's
// documented limits, which a local workerd keeps looser (32 arguments to a
// function where it takes 127, 2 MB a string or BLOB where it takes 2.2):
// `objectSql` in packages/schema/src/sql-strict.ts.
export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { SQL_LIMITS_STRICT: "true" } },
		}),
	],
	test: {
		name: "api",
		include: ["src/**/*.test.ts"],
		// Through DuckDB, which workerd cannot start: run by the root's core project.
		exclude: ["src/**/*.node.test.ts"],
	},
});
