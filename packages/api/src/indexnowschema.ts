/**
 * IndexNow's state (API.md §5.72): what `GET /v0/indexnow` answers, for
 * the OpenAPI document and the app. Valibot alone, so the app reads its
 * types without the reader behind the route.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const IndexNowOutcome = describe(
	v.picklist([
		"accepted",
		"pending_key",
		"bad_request",
		"key_not_valid",
		"unprocessable",
		"too_many",
		"failed",
	]),
	"What IndexNow's answer means: `accepted` (200), `pending_key` (202, the key file checked next), `bad_request` (400), `key_not_valid` (403: the key file isn't reachable, or doesn't hold the key), `unprocessable` (422: URLs not the host's), `too_many` (429), `failed` (anything else, or no answer)",
);

export const IndexNowPost = describe(
	v.object({
		at: describe(v.string(), "When it was answered, ISO 8601"),
		day: describe(v.string(), "The audit run's day, `YYYY-MM-DD`"),
		run: v.string(),
		host: v.string(),
		count: describe(v.number(), "The URLs it listed, 10,000 at most"),
		status: describe(v.nullable(v.number()), "IndexNow's status; null where nothing answered"),
		outcome: IndexNowOutcome,
		message: describe(v.string(), "What the answer means, and what to do where it was not taken"),
		key_location: describe(
			v.string(),
			"The key file IndexNow checks the post by: what to open where the key is not valid",
		),
		retried: describe(
			v.boolean(),
			"Whether its URLs are posted again next run: refused for now (403, 429, no answer), never for good (400, 422)",
		),
	}),
	"One post to IndexNow",
);

export const IndexNowAnswer = describe(
	v.object({
		status: describe(
			v.picklist(["on", "off", "no_site_hosts", "not_configured"]),
			"`on`; `off` where the project has not set `indexnow`; `no_site_hosts` where it names no host of its own, so no audit runs; `not_configured` where the deployment runs no site audit (no `ADS` object or `AD_READS` Workflow)",
		),
		detail: describe(v.nullable(v.string()), "What to do, where it is not `on`"),
		indexnow: describe(v.boolean(), "The project's `indexnow` setting"),
		key: describe(
			v.nullable(v.string()),
			"The project's IndexNow key (`indexnow_key`): public by design; null before it was first turned on",
		),
		key_files: describe(
			v.array(v.string()),
			"Where the site serves the key, a URL each of its hosts: each must answer the key as plain text for IndexNow to take a post; empty while it is off",
		),
		hosts: describe(v.array(v.string()), "The project's own hosts, which alone are posted for"),
		baseline_day: describe(
			v.nullable(v.string()),
			"The day the first audit run with it on took the sitemaps as they were, posting nothing; null before one has",
		),
		pending: describe(v.number(), "Sitemap URLs waiting to be posted"),
		last_post: v.nullable(IndexNowPost),
		posts: describe(v.array(IndexNowPost), "The last 20 posts, the latest first"),
	}),
	"The project's IndexNow: its setting, its key files, and its posts",
);

export const COMPONENTS = { IndexNowAnswer, IndexNowPost };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

export function indexNowDocs(h: {
	answer: (description: string, name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}): Record<Extract<OperationId, "indexNow">, Doc> {
	return {
		indexNow: {
			summary:
				"The project's IndexNow (§5.72): whether it is on (the `indexnow` setting), its key and where the site serves it, the URLs waiting, and the daily site audit's last posts",
			responses: {
				"200": h.answer("Its IndexNow", "IndexNowAnswer"),
				...h.failures(401, 403, 404),
			},
		},
	};
}
