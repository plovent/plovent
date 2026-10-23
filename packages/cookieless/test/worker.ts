// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// CookielessDO. The real entrypoint is apps/edge-self.
export { CookielessDO } from "../src/object.ts";

export default {
	fetch(): Response {
		return new Response("Plovent cookieless test worker", { status: 200 });
	},
};
