import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// The daily backup against real R2 buckets and real objects, in workerd: a
// copy streamed from one binding to another, and a run paged over an
// object's alarms, are what a stand-in cannot hold it to.
export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./test/wrangler.jsonc" } })],
	test: {
		name: "edge-self",
		// Only `test/`: the Node-side tests live in `src/` and run in the core
		// project, against stand-ins.
		include: ["test/**/*.test.ts"],
	},
});
