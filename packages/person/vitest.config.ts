import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// @cloudflare/vitest-pool-workers 0.22 dropped the `./config` subpath export and
// `defineWorkersConfig`. The pool is now a Vite plugin from the root export, and
// it peers on vitest ^4, not 5.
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
		name: "person",
		include: ["src/**/*.test.ts"],
	},
});
