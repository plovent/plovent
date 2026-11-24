/**
 * A cookieless visitor's first page decided at the site's edge (API.md
 * §5.46, the internal plan's A1): the site's own Worker
 * (`@plovent/worker`), given its project's salts of the days in its local
 * flags feed, works out the id `/flags` would evaluate the visitor's browser with
 * that day, by `/flags`' own code (`cookielessDistinctId`), so an
 * experiment that splits cookieless visitors by their visit's day
 * (`visit_days`) shows them their variant in the page's first response, and
 * their browser's own `/flags` answers the same.
 *
 * The salts are the project's own (`project-salt.ts`), each derived from a
 * day's salt for this project alone: given to whoever may read the
 * project's local flags feed, its site's Worker through the deployment's
 * `Site` entrypoint or over the internet with a token holding
 * `feature_flag:read` for the project, and never the day's salt itself,
 * which keys every project's hash. A project's salt hashes no other
 * project's visitors, and tells nothing of the day's. Only the days whose
 * salts may be used now are given, and only those made under a scheme keyed
 * by the project (4 on): of a day salted before, nothing, and the page is
 * told what was decided of consent, as without salts.
 *
 * What the edge cannot see, it does without, as `/flags` does without what
 * a request does not send: the visitor's time zone is where Cloudflare
 * placed them, not their browser's, which differs only for a visitor whose
 * day is not the place's (a VPN's, near midnight); a site's
 * `$cookieless_extra` is not hashed; and in stateful mode a visitor's
 * identifies that day are taken as none. For any of those the page's
 * variant may be another than the one their browser's `/flags` answers.
 */

import { COOKIELESS_SENTINEL } from "@plovent/wire-posthog";
import type { CountingMode } from "./consent.ts";
import { cookielessDistinctId } from "./flags.ts";
import { isCalendarDateValid } from "./hash.ts";
import { saltKindOf, schemeOf, type VisitorNetwork } from "./identity.ts";
import { projectSaltFor } from "./project-salt.ts";
import type { CookielessMode, CookielessStore, DaySalt } from "./step.ts";

/** What a site's Worker is given of cookieless mode, in its project's local flags feed. */
export interface EdgeCookieless {
	/** The project's mode: 1 stateless, 2 stateful. A project whose mode is 0 is given none. */
	readonly mode: Exclude<CookielessMode, 0>;
	/**
	 * The project's salt of each day that may be used now, base64url, and the
	 * scheme its day's was made under. A deployment from before scheme 4 gave
	 * the day's salt itself, which a scheme before 4 keys the hash with.
	 */
	readonly salts: Readonly<Record<string, { readonly salt: string; readonly scheme: number }>>;
	/** The countries whose regulators read the rule strictly (`consent_strict_countries`): no one there is split. */
	readonly strict: readonly string[];
}

const HOUR_MS = 3_600_000;

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

const base64url = (bytes: Uint8Array): string => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
};

function fromBase64url(text: string): Uint8Array | null {
	try {
		const binary = atob(text.replace(/-/gu, "+").replace(/_/gu, "/"));
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
}

/**
 * The project's salts a site's Worker is given now: of each day it is now
 * somewhere on Earth, from UTC−12 to UTC+14, at most three, derived from the
 * deployment's store's salts, made on first use as ingest's are, for this
 * project alone (`projectSaltFor`). A day whose salt keys every project's
 * hash (a scheme before 4) is left out: its salt is never given. A day
 * past, whose salt ingest still uses for late events, is never given: no
 * visitor's page is of it.
 */
export async function projectSaltsFor(
	store: Pick<CookielessStore, "salt">,
	project: string,
	now: number,
): Promise<EdgeCookieless["salts"]> {
	const days = new Set([day(now - 12 * HOUR_MS), day(now), day(now + 14 * HOUR_MS)]);
	const salts: Record<string, { salt: string; scheme: number }> = {};
	for (const each of [...days].sort()) {
		if (!isCalendarDateValid(each, now)) continue;
		const kept = await store.salt(each, now);
		if (!kept || saltKindOf(kept.scheme) !== "project") continue;
		// The store's own, never one given already for a project.
		if (kept.project !== undefined) continue;
		const salt = await projectSaltFor(kept.salt, project);
		salts[each] = { salt: base64url(salt), scheme: kept.scheme };
	}
	return salts;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The feed's `cookieless`, checked as far as reading it needs; null for anything else. */
export function readEdgeCookieless(value: unknown): EdgeCookieless | null {
	if (!isRecord(value) || (value.mode !== 1 && value.mode !== 2)) return null;
	if (!isRecord(value.salts) || !Array.isArray(value.strict)) return null;
	const salts: Record<string, { salt: string; scheme: number }> = {};
	for (const [each, entry] of Object.entries(value.salts)) {
		if (!/^\d{4}-\d{2}-\d{2}$/u.test(each) || !isRecord(entry)) continue;
		if (typeof entry.salt !== "string" || fromBase64url(entry.salt)?.length !== 16) continue;
		salts[each] = { salt: entry.salt, scheme: schemeOf(entry.scheme) };
	}
	const strict = value.strict.filter((code): code is string => typeof code === "string");
	return { mode: value.mode, salts, strict };
}

/** What the visitor's request gives the hash, as their browser's `/flags` request would. */
export interface EdgeCookielessInput {
	readonly project: string;
	/** The project's time zone, for a visitor placed in none. */
	readonly timezone: string;
	/** `cf-connecting-ip`. */
	readonly ip: string | null;
	/** Their network, `request.cf`'s (`networkOf`). */
	readonly network: VisitorNetwork | null;
	/** The page's origin, which their browser's `/flags` request sends as `Origin`. */
	readonly origin: string;
	readonly userAgent: string | null;
	/** Where Cloudflare placed them, `request.cf.timezone`: their browser's own, as a rule. */
	readonly visitorTimezone?: string | undefined;
	readonly now: number;
	/** How they are counted before they answer (`countingFor`), as `/flags` is told: by the hash where absent. */
	readonly counting?: CountingMode | undefined;
	/** Their count cookie's id, where it counts them. */
	readonly countId?: string | undefined;
	/** Whether the address is cut before it is hashed (`truncatedAddress`). */
	readonly truncate?: boolean | undefined;
}

/**
 * The id `/flags` evaluates a cookieless visitor with today (their visit's
 * daily hash), from the project's salts given: by `/flags`' own code, with a
 * store of those salts alone, each the project's already, every identify
 * taken as none. Null where it cannot be
 * worked out: no address or user agent, or no salt for their day here; and
 * where no visitor is made of them (counted page by page, or by a count
 * cookie they do not have yet).
 */
export async function edgeCookielessId(
	given: EdgeCookieless,
	input: EdgeCookielessInput,
): Promise<string | null> {
	const store: CookielessStore = {
		salt: async (each) => {
			const kept = given.salts[each];
			const salt = kept ? fromBase64url(kept.salt) : null;
			// The project's salt already (`DaySalt.project`): never derived again.
			return kept && salt
				? ({ salt, scheme: kept.scheme, project: input.project } satisfies DaySalt)
				: null;
		},
		identifies: async () => 0,
		track: () => Promise.reject(new Error("a site's edge tracks no one")),
	};
	try {
		const answer = await cookielessDistinctId(
			{
				distinctId: COOKIELESS_SENTINEL,
				project: input.project,
				mode: given.mode,
				timezone: input.timezone,
				ip: input.ip,
				network: input.network,
				origin: input.origin,
				userAgent: input.userAgent,
				eventTimeZone: input.visitorTimezone,
				sentAt: null,
				now: input.now,
				counting: input.counting,
				countId: input.countId,
				truncate: input.truncate,
			},
			store,
		);
		return "distinctId" in answer && answer.distinctId !== COOKIELESS_SENTINEL
			? answer.distinctId
			: null;
	} catch {
		return null;
	}
}
