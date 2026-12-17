/*
 * The React Native client's end-to-end tests: Plovent's own router and
 * ingest, as the core project runs them (its Cloudflare shims), with the
 * client's core as `@plovent/react-native`'s build takes it in, so its
 * requests say `plovent-react-native` as an app's do.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { asBuilt } from "../packages/react-native/vitest.config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const at = (path: string) => join(here, path);

export default defineConfig({
	...asBuilt,
	resolve: {
		alias: [
			...asBuilt.resolve.alias,
			{ find: "cloudflare:workers", replacement: at("../vitest.workers-shim.ts") },
			{ find: "cloudflare:durable-objects", replacement: at("../vitest.durable-objects-shim.ts") },
		],
	},
	test: {
		name: "conformance-react-native",
		root: at(".."),
		include: ["conformance/plovent-react-native.test.ts"],
		execArgv: ["--no-experimental-webstorage"],
		testTimeout: 60_000,
	},
});
