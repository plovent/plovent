// Test-only entrypoint: the Workers pool needs a Worker to host, and the
// Cache API only exists inside workerd. The real entrypoint is apps/edge-self.
export default {
	fetch(): Response {
		return new Response("plovent adapters test worker", { status: 200 });
	},
};
