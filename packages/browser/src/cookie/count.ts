/*
 * The count cookie (API.md §5.46, `consent_cookie_countries`): where a
 * visitor not yet asked is counted before they answer in the countries
 * whose law or regulator exempts a first-party analytics cookie for the
 * site's own statistics, given the privacy notice and a free opt-out, but
 * reads a hash of what the device sends as needing consent (the UK, Italy,
 * Spain and the Netherlands unless the project says).
 *
 * A first-party session cookie, `plovent_count_<project token>`: no
 * `Expires`, so it ends with the browser's session; the page's host alone;
 * `SameSite=Lax`; `Secure` on https. It holds a random id and nothing else:
 * no visitor id the site keeps, nothing of the device, nothing an ad
 * platform is ever sent. The browser, or the site's server on the first
 * page, makes it where the deployment says the visitor is counted by it
 * (remote config's `consent.count`), and each cookieless event carries its
 * id (`$count_id`), which the deployment hashes with the day's salt in place
 * of the address and user agent. A no removes it, and so does a yes, once
 * the visit it counted is carried.
 *
 * Until the deployment says how the visitor is counted, the browser makes
 * no id and sends none: its first events and its first `/flags` request
 * wait for that word, a few seconds at most, so that they carry the id the
 * cookie then keeps and the first page and the rest of the visit are one
 * visitor, and so that nothing linking a visitor leaves the page where they
 * are counted otherwise. A cookie the site's server set on the first page
 * has placed them already, and its id goes at once.
 */

import { cookieValue } from "./domain.ts";

/** The property a cookieless event carries the id in, and the `/flags` body's field. */
export const COUNT_ID_PROPERTY = "$count_id";

export const countCookieName = (projectToken: string): string =>
	`plovent_count_${projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;

/** Whether a value is a count cookie's id: 16 to 64 of base64url's letters. */
export function isCountId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/u.test(value);
}

/** The id a count cookie holds, from a `Cookie` header or `document.cookie`; undefined where there is none, or none that is one. */
export function readCountCookie(
	jar: string | null | undefined,
	projectToken: string,
): string | undefined {
	const value = cookieValue(jar, countCookieName(projectToken));
	return isCountId(value) ? value : undefined;
}

/** A new id: 16 random bytes, base64url, 22 letters. */
export function newCountId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/**
 * The cookie, whole, as a `Set-Cookie` header's value or `document.cookie`
 * takes it: a session cookie on the page's host alone holding `id`; or,
 * given none (`null`), one that removes it.
 */
export function countCookie(projectToken: string, id: string | null, secure: boolean): string {
	const name = countCookieName(projectToken);
	const attributes = `; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
	if (id === null) return `${name}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT${attributes}`;
	return `${name}=${id}${attributes}`;
}

const pageCookies = (): { cookie: string } | undefined => {
	const document = (globalThis as { document?: { cookie?: unknown } }).document;
	return typeof document?.cookie === "string" ? (document as { cookie: string }) : undefined;
};

const secure = (): boolean =>
	(globalThis as { location?: { protocol?: string } }).location?.protocol === "https:";

/** The page's count cookie's id; undefined where there is none, or no page. */
export function keptCountId(projectToken: string): string | undefined {
	try {
		return readCountCookie(pageCookies()?.cookie, projectToken);
	} catch {
		return undefined;
	}
}

/**
 * The page's count cookie's id, kept where there is none: `id`, the one the
 * page has sent so far, else a new one. One already kept wins. Undefined
 * where the page keeps no cookie.
 */
export function countIdKept(projectToken: string, id: string = newCountId()): string | undefined {
	const kept = keptCountId(projectToken);
	if (kept) return kept;
	try {
		const jar = pageCookies();
		if (!jar) return undefined;
		jar.cookie = countCookie(projectToken, id, secure());
		// Read back: a page that refuses cookies keeps none, and its events are counted page by page.
		return keptCountId(projectToken);
	} catch {
		return undefined;
	}
}

/** The page's count cookie removed, where it is set. */
export function forgetCountId(projectToken: string): void {
	try {
		const jar = pageCookies();
		if (jar && readCountCookie(jar.cookie, projectToken) !== undefined) {
			jar.cookie = countCookie(projectToken, null, secure());
		}
	} catch {
		// Nothing to remove.
	}
}
