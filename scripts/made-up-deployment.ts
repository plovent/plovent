/**
 * A made-up deployment, for the scripts' tests: a deployment's own configs
 * are untracked (`pnpm configure` writes them from the examples), so tests
 * fill the examples with these values rather than read a real one's.
 */

import { type Deployment, streamsFor } from "./configure.ts";

export const MADE_UP: Deployment = {
	name: "plovent-check",
	bucket: "plovent-check",
	url: "https://plovent-check.madeup.workers.dev",
	authUrl: "https://plovent-check-auth.madeup.workers.dev",
	accountId: "0123456789abcdef0123456789abcdef",
	projectToken: "phc_0123456789abcdefghijklmnopqrstuv",
	image: "registry.cloudflare.com/0123456789abcdef0123456789abcdef/plovent-daily:abc1234",
	d1Id: "00000000-0000-4000-8000-000000000000",
	streams: new Map(
		[...streamsFor("all").keys()].map((binding, index) => [
			binding,
			index.toString(16).padStart(32, "0"),
		]),
	),
};
