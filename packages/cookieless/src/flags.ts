/**
 * `/flags` for a cookieless visitor: their sentinel distinct id replaced,
 * before anything is evaluated, by the id ingest gives them that day — the
 * same salt and inputs — so a rollout or an experiment buckets each visitor
 * on their own, and their exposures join their conversions (API.md §5.46).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), at
 * e9f815a9ced9905af19d3605d86c56aa11adc54d: `handle_distinct_id` in
 * rust/feature-flags/src/handler/cookieless.rs, and
 * `compute_cookieless_distinct_id` in rust/common/cookieless/src/manager.rs,
 * with its errors' statuses and words from rust/feature-flags/src/api/errors.rs.
 * The inputs are the request's: its address, its `Origin`'s host, its
 * `User-Agent`, and the body's `timezone` and `cookieless_hash_extra`; the
 * time, the body's `sent_at`, else the query's, else now. The address and
 * user agent are read as ingest reads them, by the scheme of the day's
 * salt (`identity.ts`), with the request's network, and the hash keyed as
 * ingest keys it, by the project's salt from scheme 4 on (`project-salt.ts`).
 *
 * In stateless mode `n` is 0, as ingest's is; in stateful mode it is the
 * count of the visitor's identifies that day, read and never written.
 */

import { COOKIELESS_SENTINEL } from "@plovent/wire-posthog";
import {
	doHash,
	extractRootDomain,
	hashToDistinctId,
	isCalendarDateValid,
	toYYYYMMDDInTimezoneSafe,
	unpadded,
} from "./hash.ts";
import { type CountingMode, isCountId, truncatedAddress } from "./consent.ts";
import { inputsForHash, type VisitorNetwork } from "./identity.ts";
import { saltForHash } from "./project-salt.ts";
import type { CookielessMode, CookielessStore } from "./step.ts";

/** What a `/flags` request gives the hash. */
export interface CookielessFlagsInput {
	/** The distinct id asked about: only the sentinel is replaced. */
	distinctId: string;
	project: string;
	mode: CookielessMode;
	/** The project's time zone, for a request that names none. */
	timezone: string;
	/** `cf-connecting-ip`. */
	ip: string | null;
	/** The request's network, as ingest is given it (`CookielessContext.network`). */
	network?: VisitorNetwork | null | undefined;
	/** The request's `Origin`, whose root domain is the site. */
	origin: string | null;
	/** The request's `User-Agent`. */
	userAgent: string | null;
	/** The body's `timezone`, the visitor's. */
	eventTimeZone?: string | undefined;
	/** The body's `cookieless_hash_extra`, posthog-js's `$cookieless_extra`. */
	hashExtra?: string | undefined;
	/** The body's `sent_at`, else the query's: when the visitor asked, epoch ms. */
	sentAt: number | null;
	now: number;
	/**
	 * How the visitor is counted before they answer (`countingFor`), as
	 * ingest counts their events: by the hash where absent.
	 */
	counting?: CountingMode | undefined;
	/** Their count cookie's id, the body's `count_id`: what `cookie` counts them by. */
	countId?: string | undefined;
	/** Where they must be asked and are counted by the hash: the address cut (`truncatedAddress`). */
	truncate?: boolean | undefined;
}

/** The distinct id to evaluate with, or why the request cannot be answered, as PostHog answers it. */
export type CookielessFlagsId = { distinctId: string } | { status: 400 | 500; message: string };

/**
 * The id `/flags` evaluates a request with: the sentinel's daily hash, or
 * the id as asked — for any other id, and wherever the project's mode is 0,
 * where PostHog evaluates the sentinel itself and every cookieless visitor
 * shares its bucket. Never answered to the client.
 */
export async function cookielessDistinctId(
	input: CookielessFlagsInput,
	store: CookielessStore,
): Promise<CookielessFlagsId> {
	if (input.mode === 0 || input.distinctId !== COOKIELESS_SENTINEL) {
		return { distinctId: input.distinctId };
	}
	// Counted page by page, or not at all, or by a count cookie the request does not name: no
	// visitor is made of the request, so it is evaluated as the sentinel, as ingest links nothing.
	const counting = input.counting ?? "hash";
	const counted = counting === "cookie" && isCountId(input.countId) ? input.countId : undefined;
	if (counting !== "hash" && counted === undefined) return { distinctId: input.distinctId };
	const missing = !input.origin
		? "host"
		: counted !== undefined
			? null
			: !input.ip
				? "ip"
				: !input.userAgent
					? "user_agent"
					: null;
	if (missing) return { status: 400, message: `Missing required property: ${missing}` };
	const timestamp = input.sentAt ?? input.now;
	const day = toYYYYMMDDInTimezoneSafe(timestamp, input.eventTimeZone, input.timezone);
	const outOfRange = {
		status: 400,
		message: "Invalid sent_at: timestamp resolves to a date outside the accepted ingestion window",
	} as const;
	if (!isCalendarDateValid(day, input.now)) return outOfRange;
	let salt: Uint8Array;
	let ip: string;
	let userAgent: string;
	let n = 0;
	const rootDomain = extractRootDomain(input.origin as string);
	const extra = input.hashExtra ?? "";
	try {
		const daySalt = await store.salt(day, input.now);
		if (!daySalt) return outOfRange;
		// The project's salt of the day from scheme 4 on, as ingest keys its hash (`saltForHash`).
		salt = await saltForHash(daySalt, input.project);
		// Read by the scheme of the day's salt, as ingest reads them under it; a count cookie's id
		// in their place, as ingest hashes it.
		({ ip, userAgent } =
			counted !== undefined
				? { ip: "count", userAgent: `count:${counted}` }
				: inputsForHash(
						daySalt.scheme,
						input.truncate ? truncatedAddress(input.ip as string) : (input.ip as string),
						input.userAgent as string,
						input.network,
					));
		const base = doHash(salt, input.project, ip, rootDomain, userAgent, 0, extra);
		if (input.mode === 2) n = await store.identifies(input.project, day, unpadded(base));
		if (n === 0) return { distinctId: hashToDistinctId(base) };
	} catch (error) {
		console.error(
			"cookieless flags id unread",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		return { status: 500, message: "An internal error occurred while processing your request." };
	}
	return {
		distinctId: hashToDistinctId(doHash(salt, input.project, ip, rootDomain, userAgent, n, extra)),
	};
}
