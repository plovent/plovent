/*
 * The visit cookie (API.md §5.46, `visits`): where a cookieless visitor's
 * experiment variants are kept for their visit, in the countries whose law
 * or regulator exempts storage for A/B testing's statistics, given the
 * privacy notice and a free opt-out (`consent_visit_countries`).
 *
 * A first-party session cookie, `plovent_visit_<project token>`: no
 * `Expires`, so it ends with the browser's session; the page's host alone;
 * `SameSite=Lax`; `Secure` on https. It holds each experiment's id, as its
 * rule carries it, and what the visit was shown of it (a variant key, `~h`
 * for its holdout, `~m` for outside its rollout), and nothing else: no
 * visitor id, no click id, nothing an ad platform is ever sent. The
 * deployment, or the site's server, decides what it holds (`/flags`'
 * `visit`); the browser and the site's server keep it, and send it back
 * with each `/flags` request while the visitor has not answered. A no
 * removes it.
 */

import { cookieValue } from "./domain.ts";

/** The most experiments a visit keeps, and the longest variant key: as `/flags` reads them. */
const MOST_KEPT = 64;
const LONGEST_TOKEN = 200;

/** What a visit keeps of each experiment, by the id its rule carries. */
export type VisitKept = Readonly<Record<string, string>>;

export const visitCookieName = (projectToken: string): string =>
	`plovent_visit_${projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;

/**
 * What a visit kept, read from the cookie's decoded value
 * (`12=test&15=~h`), entries that are not one left out; undefined where
 * there is no cookie.
 */
export function parseVisitCookie(value: string | null | undefined): VisitKept | undefined {
	if (typeof value !== "string") return undefined;
	const kept: Record<string, string> = {};
	for (const [id, token] of new URLSearchParams(value)) {
		if (Object.keys(kept).length >= MOST_KEPT) break;
		if (!/^[1-9]\d{0,14}$/u.test(id)) continue;
		if (token === "" || token.length > LONGEST_TOKEN) continue;
		kept[id] = token;
	}
	return kept;
}

/** What a visit kept, from a `Cookie` header or `document.cookie`; undefined where it keeps none. */
export function readVisitCookie(
	jar: string | null | undefined,
	projectToken: string,
): VisitKept | undefined {
	return parseVisitCookie(cookieValue(jar, visitCookieName(projectToken)));
}

/** The cookie's value for what a visit keeps: `id=token` pairs, form-encoded. */
export function serializeVisitCookie(kept: VisitKept): string {
	return new URLSearchParams(
		Object.entries(kept).slice(0, MOST_KEPT) as [string, string][],
	).toString();
}

/** What was kept with what was kept since laid over it. */
export function mergeVisitKept(kept: VisitKept | undefined, since: VisitKept): VisitKept {
	return { ...kept, ...since };
}

/**
 * The cookie, whole, as a `Set-Cookie` header's value or `document.cookie`
 * takes it: a session cookie on the page's host alone; or, given nothing to
 * keep (`null`), one that removes it.
 */
export function visitCookie(projectToken: string, kept: VisitKept | null, secure: boolean): string {
	const name = visitCookieName(projectToken);
	const attributes = `; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
	if (kept === null) return `${name}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT${attributes}`;
	// The value is form-encoded: only what a cookie value may carry, so it is set as it is.
	return `${name}=${encodeURIComponent(serializeVisitCookie(kept))}${attributes}`;
}
