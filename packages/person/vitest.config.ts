import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests run in workerd through @cloudflare/vitest-plugin, a Vite plugin
// (`cloudflareTest`); it was @cloudflare/vitest-pool-workers until that was
// renamed and left at 0.23.0, which took vitest 4 only.
//
// SQL_LIMITS_STRICT holds each Durable Object's SQL to Cloudflare's
// documented limits, which a local workerd keeps looser (32 arguments to a
// function where it takes 127, 2 MB a string or BLOB where it takes 2.2):
// `objectSql` in packages/schema/src/sql-strict.ts.
//
// POOL_SLOTS=1 (`pnpm test:one-pool`) puts every person of every test in one
// object, the strongest test of anything that assumed an object held one.
export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: { SQL_LIMITS_STRICT: "true", POOL_SLOTS: process.env.POOL_SLOTS ?? "" },
			},
		}),
	],
	test: {
		name: "person",
		include: ["src/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
	},
});
