/**
 * `cloudflare:workers` and `cloudflare:durable-objects` for Node: the API's
 * router imports the tokens' object and a Workflow's class, and the objects
 * mark their methods `retryable`, none of which the local deployment runs, so
 * the shims the core tests use stand in for them (`vitest.workers-shim.ts`,
 * `vitest.durable-objects-shim.ts`). Loaded with `--import` before anything
 * else.
 */

import { registerHooks } from "node:module";

const SHIMS: Record<string, string> = {
	"cloudflare:workers": new URL("../../vitest.workers-shim.ts", import.meta.url).href,
	"cloudflare:durable-objects": new URL("../../vitest.durable-objects-shim.ts", import.meta.url)
		.href,
};

registerHooks({
	resolve(specifier, context, next) {
		const shim = SHIMS[specifier];
		if (shim) return { url: shim, shortCircuit: true };
		return next(specifier, context);
	},
});
