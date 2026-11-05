// A Worker on your site's route, on any Cloudflare account: capture at /_p passed on to Plovent with each
// visitor's address and place, everything else to your site. `wrangler secret put PLOVENT_PROXY_SECRET`,
// and PLOVENT_HOST (your deployment's URL) in `vars`.
import { proxyCapture } from "@plovent/worker";

export default {
	async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
		return (await proxyCapture(request, { env, firstParty: true })) ?? fetch(request);
	},
};
