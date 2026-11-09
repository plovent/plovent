/**
 * `cloudflare:durable-objects`, as workerd 1.20261104.1 (wrangler 4.158.0's)
 * declares it: `@cloudflare/workers-types` 5.20261001.1, which the catalog
 * holds, predates it. Delete this once the catalog's types are 5.20261104.1
 * or later, which declare the module themselves.
 */
declare module "cloudflare:durable-objects" {
	/**
	 * Marks Durable Object methods as safe to run more than once: the runtime
	 * may then run one again after a disconnect it cannot tell happened before
	 * or after the method started. It does not enable retries or change how
	 * many are made (Cloudflare's "Automatic retries", 2026-11-05).
	 */
	export function retryable(...methods: ((...args: never[]) => unknown)[]): void;
}
