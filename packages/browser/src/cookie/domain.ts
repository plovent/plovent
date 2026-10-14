/*
 * Which domain a first-party cookie is set on, and the cookie jar it is
 * written to.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: `seekFirstNonPublicSubDomain`
 * and `chooseCookieDomain` from posthog-js packages/browser/src/storage.ts,
 * and `isCrossDomainCookie` from packages/browser-common/src/utils/general-utils.ts.
 *
 * Changed for plovent: the jar is a parameter rather than the global
 * `document`, so a test (or a sandboxed page) can hand one in, and the
 * discovered domain is remembered per hostname rather than once.
 */

/** What a cookie is read from and written to: `document`, or anything with its `cookie` accessor. */
export interface CookieJar {
	cookie: string;
}

/**
 * Hosts whose subdomains are other people's sites, which posthog-js keeps a
 * cookie off by default. The browser refuses a cookie on a public suffix
 * anyway (`workers.dev` and `pages.dev` among them); these three are the ones
 * posthog-js lists by hand.
 */
const EXCLUDED_FROM_CROSS_SUBDOMAIN_COOKIE = ["herokuapp.com", "vercel.app", "netlify.app"];

/** posthog-js's default for `cross_subdomain_cookie`: on, except on the hosts above. */
export function isCrossDomainCookie(hostname: string | undefined): boolean {
	if (typeof hostname !== "string") {
		return false;
	}
	// split and slice isn't a great way to match arbitrary domains, but it's good enough for
	// ensuring we only match herokuapp.com when it is the TLD for the hostname
	const lastTwoParts = hostname.split(".").slice(-2).join(".");
	return !EXCLUDED_FROM_CROSS_SUBDOMAIN_COOKIE.includes(lastTwoParts);
}

// the discovered domain, by hostname, as it might be read many times
const discovered = new Map<string, string>();

/** Forgets what was discovered: for tests. */
export const resetSubDomainCache = (): void => discovered.clear();

const randomKey = (): string => {
	try {
		const bytes = new Uint8Array(8);
		globalThis.crypto.getRandomValues(bytes);
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	} catch {
		return Math.random().toString(16).slice(2);
	}
};

/**
 * Browsers don't offer a way to check if something is a public suffix,
 * e.g. `.com.au`, `.io`, `.org.uk`, but they do reject cookies set on
 * public suffixes: setting a cookie on `.co.uk` would mean it was sent for
 * every `.co.uk` site visited. So whether a domain is a public suffix is
 * found by trying to set a cookie on a subdomain of the hostname until the
 * browser accepts it, inspired by https://github.com/AngusFu/browser-root-domain.
 */
export function seekFirstNonPublicSubDomain(hostname: string, jar: CookieJar | undefined): string {
	const known = discovered.get(hostname);
	if (known !== undefined) {
		return known;
	}
	if (!jar) {
		return "";
	}
	if (["localhost", "127.0.0.1"].includes(hostname)) {
		return "";
	}

	const list = hostname.split(".");
	let len = Math.min(list.length, 8); // paranoia - we know this number should be small
	const key = `dmn_chk_${randomKey()}`;
	let found = "";

	while (!found && len--) {
		const candidate = list.slice(len).join(".");
		const candidateCookieValue = `${key}=1;domain=.${candidate};path=/`;

		// try to set cookie, include a short expiry in seconds since we'll check immediately
		jar.cookie = `${candidateCookieValue};max-age=3`;

		if (jar.cookie.includes(key)) {
			// the cookie was accepted by the browser, remove the test cookie
			jar.cookie = `${candidateCookieValue};max-age=0`;
			found = candidate;
		}
	}

	discovered.set(hostname, found);
	return found;
}

const DOMAIN_MATCH_REGEX = /[a-z0-9][a-z0-9-]+\.[a-z]{2,}$/i;
const originalCookieDomainFn = (hostname: string): string => {
	const matches = hostname.match(DOMAIN_MATCH_REGEX);
	return matches ? matches[0] : "";
};

/** The `; domain=…` attribute for a cookie shared across a site's subdomains, or nothing. */
export function chooseCookieDomain(
	hostname: string,
	crossSubdomain: boolean | undefined,
	jar: CookieJar | undefined,
): string {
	if (crossSubdomain) {
		let matchedSubDomain = seekFirstNonPublicSubDomain(hostname, jar);
		if (!matchedSubDomain) {
			matchedSubDomain = originalCookieDomainFn(hostname);
		}
		return matchedSubDomain ? `; domain=.${matchedSubDomain}` : "";
	}
	return "";
}

/** A cookie's value from a `Cookie` header or `document.cookie`, decoded; undefined where it is not set. */
export function cookieValue(jar: string | null | undefined, name: string): string | undefined {
	if (typeof jar !== "string" || jar === "") {
		return undefined;
	}
	const nameEQ = `${name}=`;
	for (const part of jar.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(nameEQ)) {
			const raw = cookie.slice(nameEQ.length);
			// A Cookie header is the visitor's to send: a malformed escape is read as it is.
			try {
				return decodeURIComponent(raw);
			} catch {
				return raw;
			}
		}
	}
	return undefined;
}
