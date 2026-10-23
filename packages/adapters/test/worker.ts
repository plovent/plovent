// Test-only entrypoint: the Workers pool needs a Worker to host, and the
// Cache API and Durable Objects only exist inside workerd. The real
// entrypoint is apps/edge-self.
export { UsageDO } from "../src/usage.ts";

export default {
	fetch(): Response {
		return new Response("Plovent adapters test worker", { status: 200 });
	},
};
