import { defineConfig } from "vitest/config";

// The scenarios, pacing and records are plain logic, run in Node; the Worker
// that drives them (`worker.ts`) is checked by a `wrangler dev` smoke run.
export default defineConfig({
	test: {
		name: "lab",
		include: ["src/**/*.test.ts"],
	},
});
