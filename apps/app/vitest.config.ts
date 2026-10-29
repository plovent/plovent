import { defineConfig } from "vitest/config";

// The app's tests render components, so they run in jsdom.
export default defineConfig({
	test: {
		name: "app",
		environment: "jsdom",
		include: ["src/**/*.test.{ts,tsx}"],
	},
});
