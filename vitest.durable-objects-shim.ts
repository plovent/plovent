/**
 * `cloudflare:durable-objects`, for the core project's Node tests that import
 * a Durable Object's module: `retryable()` marks nothing outside workerd.
 */
export function retryable(...methods: ((...args: never[]) => unknown)[]): void {
	for (const method of methods) {
		if (typeof method !== "function") throw new TypeError("retryable() takes functions");
	}
}
