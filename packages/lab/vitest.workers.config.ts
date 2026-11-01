import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// The load generator's Durable Objects in workerd: a run's stop, a load
// object's partials and restarts. The rest of the lab is plain logic, run in
// Node (vitest.config.ts).
export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" } })],
	test: {
		name: "lab-worker",
		include: ["test/**/*.test.ts"],
	},
});
