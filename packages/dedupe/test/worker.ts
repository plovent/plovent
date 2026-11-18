// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// DedupeDO. The real entrypoint is apps/edge-self.
export { DedupeDO } from "../src/object.ts";
export { ConversionsDO } from "../src/conversions.ts";

export default {
	fetch(): Response {
		return new Response("Plovent dedupe test worker", { status: 200 });
	},
};
