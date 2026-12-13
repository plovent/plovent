/**
 * IndexNow from the daily site audit (API.md §5.72): where a project sets
 * `indexnow`, the sitemap URLs a run finds new, or whose `lastmod` moved
 * since the run before, are posted to IndexNow, which the search engines
 * taking it (Bing, Yandex, Seznam, Naver, Yep and others; never Google)
 * share between them. Read against indexnow.org's documentation on
 * 2026-12-13:
 *
 * - **The key** is 8 to 128 letters, digits or dashes; the deployment makes
 *   32 lowercase hex characters a project. It is public by design: the site
 *   serves it as `/<key>.txt` at each host's root (`@plovent/worker`, from
 *   the local flags feed), which covers every URL of the host.
 * - **A post** is `POST https://api.indexnow.org/indexnow`, JSON with
 *   `host`, `key`, `keyLocation` and `urlList`, 10,000 URLs at most, each
 *   on `host`: one a host a run, the rest left for the next.
 * - **Its answer:** 200 taken; 202 taken, the key still to be checked; 400
 *   a bad request; 403 the key not valid (the key file not found, or not
 *   holding the key); 422 URLs not of the host, or a key not of the
 *   protocol's form; 429 too many posts, read as spam.
 *
 * Of pages, never of visitors.
 */

import type { SiteFetcher } from "./fetch.ts";

/** Where posts go: IndexNow's shared endpoint, which hands them to every engine taking it. */
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
/** The most URLs one post may list (indexnow.org, read 2026-12-13). */
export const INDEXNOW_URLS_PER_POST = 10_000;
/** How long a post may take. */
export const INDEXNOW_TIMEOUT_MS = 15_000;
/** Posts kept to show. */
export const INDEXNOW_POSTS_KEPT = 60;
/** A URL waiting to be posted this long, never taken, is dropped. */
export const INDEXNOW_PENDING_DAYS = 30;

/** Whether `value` is a key the deployment would make: 32 lowercase hex characters. */
export function isIndexNowKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
}

/** A new key: 16 random bytes as 32 lowercase hex characters. */
export function newIndexNowKey(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** Where a host's key file is: its root, which covers every URL of the host. */
export function indexNowKeyLocation(host: string, key: string): string {
	return `https://${host}/${key}.txt`;
}

/** What an answer means, by IndexNow's documented statuses; `failed` for anything else, or none. */
export type IndexNowOutcome =
	| "accepted"
	| "pending_key"
	| "bad_request"
	| "key_not_valid"
	| "unprocessable"
	| "too_many"
	| "failed";

/** One post, as kept and shown. */
export interface IndexNowPost {
	/** When it was answered, epoch ms. */
	at: number;
	/** The run's day, `YYYY-MM-DD`. */
	day: string;
	run: string;
	host: string;
	/** The URLs it listed. */
	count: number;
	/** IndexNow's status; null where nothing answered. */
	status: number | null;
	outcome: IndexNowOutcome;
	/** What the answer means, and what to do where it is not taken. */
	message: string;
	/** The key file IndexNow checks: what to open where the key is not valid. */
	key_location: string;
	/** Whether its URLs are posted again next run: refused for now, never for good. */
	retried: boolean;
}

/** What an answer means: the outcome, said, and whether its URLs are tried again next run. */
export function indexNowOutcomeOf(
	status: number | null,
	keyLocation: string,
): { outcome: IndexNowOutcome; message: string; retried: boolean } {
	if (status === 200) {
		return { outcome: "accepted", message: "IndexNow took the URLs", retried: false };
	}
	if (status === 202) {
		return {
			outcome: "pending_key",
			message: "IndexNow took the URLs, and checks the key file next",
			retried: false,
		};
	}
	if (status === 400) {
		return {
			outcome: "bad_request",
			message: "IndexNow refused the post as not of its form: its URLs are not posted again",
			retried: false,
		};
	}
	if (status === 403) {
		return {
			outcome: "key_not_valid",
			message: `The key file isn't reachable yet: ${keyLocation} must answer the key as plain text. It does once the site runs a \`@plovent/worker\` that serves it, with the local flags feed (its \`Site\` binding, or \`PLOVENT_FLAGS_TOKEN\`); open it to check. Its URLs are posted again next run`,
			retried: true,
		};
	}
	if (status === 422) {
		return {
			outcome: "unprocessable",
			message:
				"IndexNow said the URLs are not the host's, or the key is not of its form: they are not posted again",
			retried: false,
		};
	}
	if (status === 429) {
		return {
			outcome: "too_many",
			message:
				"IndexNow said too many posts, which it reads as spam: its URLs wait for the next run",
			retried: true,
		};
	}
	return {
		outcome: "failed",
		message:
			status === null
				? "IndexNow did not answer: its URLs wait for the next run"
				: `IndexNow answered ${status}: its URLs wait for the next run`,
		retried: true,
	};
}

/** What a run posts: each host's URLs waiting, as many as one post takes. */
export interface IndexNowPlan {
	key: string;
	hosts: Array<{ host: string; urls: string[] }>;
}

/** A run's IndexNow, as its record says it. */
export interface AuditIndexNow {
	/** The first run with it on: what the sitemaps list is taken as it is, and nothing posted. */
	baseline: boolean;
	/** URLs found new, or whose `lastmod` moved, this run. */
	changed: number;
	/** URLs posted this run. */
	posted: number;
	/** The run's posts' outcomes, by host. */
	posts: Array<Pick<IndexNowPost, "host" | "count" | "status" | "outcome">>;
}

/** A project's IndexNow as the deployment keeps it: since when it is on, what waits, its last posts. */
export interface IndexNowState {
	/** The day the first run with it on took the sitemaps as they were; null before one has. */
	baseline_day: string | null;
	/** URLs waiting to be posted. */
	pending: number;
	/** Its posts, the latest first. */
	posts: IndexNowPost[];
}

/** One host's URLs posted: IndexNow's status, or null where nothing answered. */
export async function postIndexNow(
	fetcher: SiteFetcher,
	key: string,
	host: string,
	urls: readonly string[],
): Promise<number | null> {
	try {
		const response = await fetcher(INDEXNOW_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/json; charset=utf-8" },
			body: JSON.stringify({
				host,
				key,
				keyLocation: indexNowKeyLocation(host, key),
				urlList: urls.slice(0, INDEXNOW_URLS_PER_POST),
			}),
			signal: AbortSignal.timeout(INDEXNOW_TIMEOUT_MS),
		});
		await response.body?.cancel().catch(() => undefined);
		return response.status;
	} catch {
		return null;
	}
}

/**
 * Whether a sitemap's `lastmod` moved: both said, and naming another time
 * (as text where either does not parse). One newly said or no longer said
 * is no move: the page is not said to have changed.
 */
export function lastmodMoved(before: string | null, now: string | null): boolean {
	if (before === null || now === null || before === now) return false;
	const a = Date.parse(before);
	const b = Date.parse(now);
	return Number.isNaN(a) || Number.isNaN(b) ? before.trim() !== now.trim() : a !== b;
}
