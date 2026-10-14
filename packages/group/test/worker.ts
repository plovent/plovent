// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// GroupDO. The real entrypoint is apps/edge-self.
export { GroupDO } from "../src/do.ts";

export default {
	fetch(): Response {
		return new Response("plovent group test worker", { status: 200 });
	},
};
