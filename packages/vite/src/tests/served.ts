/**
 * A built site's Worker served for a test, as `wrangler dev` serves it from
 * its deploy config (`dist/server/wrangler.json`), and what a test asks it
 * with: a returning visitor's identity cookie, and a local flags feed with a
 * slot experiment (Generative Slots, API.md §5.52). For the example sites' tests,
 * which resolve none of this themselves.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { FLAGS_TOKEN, LOCAL_FEED } from "./deployment.ts";

/** A person's browser, as its user agent says. */
export const BROWSER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

/** A returning visitor who said yes, as the browser library keeps them: their cookie is read. */
export const returningVisitor = (projectToken: string, distinctId: string): string =>
	`${identityCookieName(projectToken)}=${encodeURIComponent(
		serializeIdentityCookie({ distinctId, isIdentified: false }),
	)}; __ph_opt_in_out_${projectToken}=1`;

/** A built Worker, served. */
export interface ServedWorker {
	fetch(path: string, init?: RequestInit): Promise<Response>;
	dispose(): Promise<void>;
}

/** The Worker a build's deploy config names, served with the local flags feed's token. */
export async function serveBuilt(config: string): Promise<ServedWorker> {
	const { unstable_startWorker } = await import("wrangler");
	const worker = await unstable_startWorker({
		config,
		bindings: { PLOVENT_FLAGS_TOKEN: { type: "plain_text", value: FLAGS_TOKEN } },
		dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
	} as Parameters<typeof unstable_startWorker>[0]);
	await worker.ready;
	return {
		fetch: (path, init) =>
			worker.fetch(`http://localhost${path}`, init as never) as unknown as Promise<Response>,
		dispose: () => worker.dispose(),
	};
}

/** A slot experiment's arm in the feed: its key, value and weight. */
export interface SlotArm {
	readonly key: string;
	readonly value: unknown;
	readonly weight: number;
}

/**
 * The local feed with a slot experiment besides `LOCAL_FEED`'s own: the flag
 * `flag`, an experiment on every visitor whose arms are `arms` (the
 * control's value `{ slot }`), its rule naming its slot as a slot
 * experiment's own does: what the Worker swaps a slot from.
 */
export function feedWithSlot(flag: string, arms: readonly SlotArm[]): unknown {
	const own = LOCAL_FEED.flags[0] as (typeof LOCAL_FEED.flags)[number];
	const rule = own.filters.rules[0] as (typeof own.filters.rules)[number];
	const slot = (arms.find((arm) => arm.key === "control")?.value as { slot?: string } | undefined)
		?.slot;
	return {
		...LOCAL_FEED,
		flags: [
			...LOCAL_FEED.flags,
			{
				...own,
				id: 2,
				key: flag,
				filters: {
					...own.filters,
					return_type: "object",
					rules: [
						{
							...rule,
							id: "00000000-0000-4000-8000-000000000002",
							experiment_id: 102,
							metadata: { slot },
							seed: `${flag}-seed`,
							variants: arms.map((arm) => ({ ...arm })),
						},
					],
				},
			},
		],
		cookielessExperiments: {
			...LOCAL_FEED.cookielessExperiments,
			"102": { mode: "control", control: "control" },
		},
	};
}
