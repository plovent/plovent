/**
 * `cloudflare:workers` for Node: the API's router imports the tokens' object
 * and a Workflow's class, which the local deployment never runs, so the shim
 * the core tests use stands in for it (`vitest.workers-shim.ts`). Loaded
 * with `--import` before anything else.
 */

import { registerHooks } from "node:module";

const SHIM = new URL("../../vitest.workers-shim.ts", import.meta.url).href;

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "cloudflare:workers") return { url: SHIM, shortCircuit: true };
		return next(specifier, context);
	},
});
