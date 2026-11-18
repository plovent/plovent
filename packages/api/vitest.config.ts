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
		// A flags object's tests that keep the last 20 of something make twenty-odd calls into
		// one Durable Object, about 1.8 s alone, and passed the default 5 s in a run of every
		// file at once (2026-11-18): slow, not wrong, as the root's core project says.
		testTimeout: 30_000,
		include: ["src/**/*.test.ts"],
		// Through DuckDB, which workerd cannot start: run by the root's core project.
		exclude: ["src/**/*.node.test.ts"],
	},
});
