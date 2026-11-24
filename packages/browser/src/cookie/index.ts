/*
 * The identity cookie: the visitor's distinct id, whether they are identified,
 * and their session while it lasts, kept in a small first-party cookie so that
 * the site's own server knows a returning visitor on the first request of a
 * page, before any script runs. A server rendering the page can then evaluate
 * their flags (`fetchFlags`) and hand them to the page (`bootstrapScript`), so
 * nothing flickers, and tag its own traces with who was served
 * (`@plovent/worker`).
 *
 * The cookie follows posthog-js's cookie persistence where it applies
 * (posthog-js, MIT, (c) PostHog Inc., commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: `cookieStore._set` in
 * packages/browser/src/storage.ts): `SameSite=Lax`, `path=/`, a year by
 * default (`cookie_expiration`), `Secure` on https pages (`secure_cookie`),
 * and shared across the site's subdomains (`cross_subdomain_cookie`) except
 * on the hosts posthog-js keeps it off. It differs in what it holds: only
 * what a server needs, in a few dozen bytes, under its own name
 * (`plovent_<project token>`), so it never collides with posthog-js's
 * `ph_<project token>_posthog` on a site moving from one to the other.
 *
 * Nothing is set where the client keeps nothing (`storage: false`), or where
 * it may not capture: before consent where consent is asked first
 * (`optOutByDefault`), and once the visitor opts out, when the cookie is
 * deleted. While the client captures cookieless (`consent`, `cookielessMode`)
 * the cookie is neither read, written nor deleted, as nothing on the device
 * is touched before a yes; it is deleted when the visitor says no.
 *
 * Besides the distinct id, which the site's server needs to evaluate the
 * visitor's flags, it holds their anonymous id: the random id the client made
 * on their first visit, made again at each `reset()`, which Plovent merges
 * into their person once they are identified. That one, never the distinct
 * id, is what `@plovent/worker` puts on Cloudflare's spans, so what
 * Cloudflare keeps of a request is a random id whose only link to the person
 * is Plovent's, and goes with an erasure.
 */

import type { BrowserClient } from "../browser-client.ts";
import type { Client, Disposable, Extension, ExtensionToken } from "../common/index.ts";
import { type CookieJar, chooseCookieDomain, cookieValue, isCrossDomainCookie } from "./domain.ts";

export type { CookieJar } from "./domain.ts";
export { resetSubDomainCache } from "./domain.ts";
export {
	mergeVisitKept,
	parseVisitCookie,
	readVisitCookie,
	serializeVisitCookie,
	type VisitKept,
	visitCookie,
	visitCookieName,
} from "./visit.ts";
export {
	COUNT_ID_PROPERTY,
	countCookie,
	countCookieName,
	isCountId,
	newCountId,
	readCountCookie,
} from "./count.ts";

/** A session ends after this long without activity: the client's own rule. */
export const SESSION_IDLE_TIMEOUT_MS = 1_800_000;
/** A session ends this long after it started, whatever happens: the client's own rule. */
export const SESSION_MAX_LENGTH_MS = 86_400_000;
/** The longest distinct id the cookie carries: a longer one is no id a server should trust. */
const MAX_ID_LENGTH = 200;
/** The longest anonymous or session id the cookie carries. */
const MAX_RANDOM_ID_LENGTH = 100;
/** The longest sealed visit the cookie carries: a few hundred characters at most. */
const MAX_CARRY_LENGTH = 1000;

/** What the identity cookie holds. */
export interface IdentityCookie {
	/** The visitor's distinct id: whom events are attributed to. */
	readonly distinctId: string;
	/** An identified person's id, rather than an anonymous visitor's. */
	readonly isIdentified: boolean;
	/**
	 * The visitor's anonymous id: random, made by the client on their first
	 * visit, again at each `reset()` and when an identified visitor is
	 * identified as someone else, and merged into their person when they are
	 * identified. An anonymous visitor's is their distinct id.
	 */
	readonly anonymousId?: string | undefined;
	/** The session the visitor was last active in. */
	readonly sessionId?: string | undefined;
	/** When that session started, in milliseconds. */
	readonly sessionStartTimestamp?: number | undefined;
	/** When the visitor was last active in it, in milliseconds, to within a minute. */
	readonly lastActivityTimestamp?: number | undefined;
	/**
	 * The cookieless visit they were carried from when they said yes, sealed
	 * by the deployment (API.md §5.46): what the site's server sends with
	 * their flags, so that its page answers as their browser's does.
	 */
	readonly cookielessCarry?: string | undefined;
}

/**
 * The cookie's name: `plovent_<project token>`, the token sanitized as
 * posthog-js sanitizes it in its own cookie's name (`+`, `/` and `=`).
 */
export const identityCookieName = (projectToken: string): string =>
	`plovent_${projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;

const isTimestamp = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The cookie's value, before it is URI-encoded: JSON with short keys, so it
 * stays a few dozen bytes. `d` the distinct id, `i` 1 when identified, `a` the
 * anonymous id where it is not the distinct id (an identified visitor's),
 * the session as `s`, `st` (its start) and `la` (its last activity), and `k`
 * the sealed visit they were carried from.
 */
export function serializeIdentityCookie(cookie: IdentityCookie): string {
	const value: Record<string, string | number> = { d: cookie.distinctId };
	if (cookie.isIdentified) {
		value.i = 1;
	}
	if (cookie.anonymousId && cookie.anonymousId !== cookie.distinctId) {
		value.a = cookie.anonymousId;
	}
	if (cookie.sessionId) {
		value.s = cookie.sessionId;
		if (isTimestamp(cookie.sessionStartTimestamp)) value.st = cookie.sessionStartTimestamp;
		if (isTimestamp(cookie.lastActivityTimestamp)) value.la = cookie.lastActivityTimestamp;
	}
	if (cookie.cookielessCarry) {
		value.k = cookie.cookielessCarry;
	}
	return JSON.stringify(value);
}

/** The cookie read back from its decoded value; undefined for anything else, which a visitor may send. */
export function parseIdentityCookie(value: string | null | undefined): IdentityCookie | undefined {
	if (typeof value !== "string" || value === "") {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return undefined;
		}
		const record = parsed as Record<string, unknown>;
		const distinctId = record.d;
		if (typeof distinctId !== "string" || distinctId === "" || distinctId.length > MAX_ID_LENGTH) {
			return undefined;
		}
		const sessionId =
			typeof record.s === "string" && record.s !== "" && record.s.length <= MAX_RANDOM_ID_LENGTH
				? record.s
				: undefined;
		const isIdentified = record.i === 1 || record.i === true;
		// An anonymous visitor's anonymous id is their distinct id; an identified
		// one's is kept as `a`, and unknown where a cookie from before kept none.
		const anonymousId =
			typeof record.a === "string" && record.a !== "" && record.a.length <= MAX_RANDOM_ID_LENGTH
				? record.a
				: isIdentified
					? undefined
					: distinctId;
		const carry =
			typeof record.k === "string" && record.k !== "" && record.k.length <= MAX_CARRY_LENGTH
				? record.k
				: undefined;
		return {
			distinctId,
			isIdentified,
			...(anonymousId ? { anonymousId } : {}),
			...(carry ? { cookielessCarry: carry } : {}),
			...(sessionId
				? {
						sessionId,
						...(isTimestamp(record.st) ? { sessionStartTimestamp: record.st } : {}),
						...(isTimestamp(record.la) ? { lastActivityTimestamp: record.la } : {}),
					}
				: {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * The identity cookie for a project, from a `Cookie` header (a server's) or
 * `document.cookie` (a page's); undefined where there is none, or it does not
 * read.
 */
export const readIdentityCookie = (
	cookies: string | null | undefined,
	projectToken: string,
): IdentityCookie | undefined =>
	parseIdentityCookie(cookieValue(cookies, identityCookieName(projectToken)));

/**
 * The session the cookie names, where it is still alive at `now` by the
 * client's own rules: active within 30 minutes, and started within 24 hours.
 * Undefined otherwise: the page's next event starts a new one.
 */
export function liveSessionOf(
	cookie: IdentityCookie,
	now: number = Date.now(),
): string | undefined {
	const { sessionId, sessionStartTimestamp, lastActivityTimestamp } = cookie;
	if (!sessionId || !isTimestamp(sessionStartTimestamp)) {
		return undefined;
	}
	if (Math.abs(now - sessionStartTimestamp) > SESSION_MAX_LENGTH_MS) {
		return undefined;
	}
	const lastActivity = isTimestamp(lastActivityTimestamp)
		? lastActivityTimestamp
		: sessionStartTimestamp;
	return Math.abs(now - lastActivity) > SESSION_IDLE_TIMEOUT_MS ? undefined : sessionId;
}

export interface IdentityCookieOptions {
	/**
	 * Share the cookie with the site's other subdomains (`.example.com`), as
	 * posthog-js's `cross_subdomain_cookie` does. Default: on, except on
	 * `herokuapp.com`, `vercel.app` and `netlify.app`, which posthog-js keeps
	 * it off; a public suffix such as `workers.dev` the browser refuses anyway.
	 */
	crossSubdomain?: boolean | undefined;
	/** Days the cookie lasts after the visitor's last write. Default 365, posthog-js's `cookie_expiration`. */
	days?: number | undefined;
	/** Mark it `Secure`. Default: on an https page, as posthog-js's `secure_cookie`. */
	secure?: boolean | undefined;
	/** The cookie jar: the page's `document` by default. */
	jar?: CookieJar | undefined;
	/** The page's hostname, for the shared domain: `location.hostname` by default. */
	hostname?: string | undefined;
}

export interface IdentityCookieExtension extends Extension {
	/** The cookie as it now stands on the page; undefined where there is none. */
	read(): IdentityCookie | undefined;
}

/** The installed identity cookie, resolved without importing its implementation. */
export const IdentityCookieExtension = "identityCookie" as ExtensionToken<IdentityCookieExtension>;

/** How often, at most, the cookie is written again for activity alone: the client's own write rate. */
const ACTIVITY_WRITE_INTERVAL_MS = 60_000;

const defaultJar = (): CookieJar | undefined => {
	const document = (globalThis as { document?: { cookie?: unknown } }).document;
	return document && typeof document.cookie === "string" ? (document as CookieJar) : undefined;
};

const pageLocation = (): { hostname?: string; protocol?: string } | undefined =>
	(globalThis as { location?: { hostname?: string; protocol?: string } }).location;

/** Keeps the visitor's identity in the identity cookie, while the client may. */
export const identityCookie = (options: IdentityCookieOptions = {}): IdentityCookieExtension => {
	let client: Client | undefined;
	let name = "";
	let disposed = false;
	let written: string | undefined;
	let writtenSession: string | undefined;
	let writtenActivity = 0;
	const subscriptions: Disposable[] = [];

	const jar = (): CookieJar | undefined => options.jar ?? defaultJar();
	const hostname = (): string => options.hostname ?? pageLocation()?.hostname ?? "";

	/** The `; domain=…` the cookie is shared on, or nothing for the page's own host alone. */
	const domain = (): string =>
		chooseCookieDomain(
			hostname(),
			options.crossSubdomain ?? isCrossDomainCookie(hostname()),
			jar(),
		);

	const attributes = (shared: string): string => {
		const days = options.days ?? 365;
		const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toUTCString();
		const secure = options.secure ?? pageLocation()?.protocol === "https:";
		return `; expires=${expires}; SameSite=Lax; path=/${shared}${secure ? "; secure" : ""}`;
	};

	const DELETED = "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax; path=/";
	// Whether the page's own host's copy, which a server sets on a first visit (`@plovent/worker`),
	// has been deleted in favour of the one shared across the site's subdomains: once a page.
	let hostOnlyDeleted = false;

	const remove = (): void => {
		const cookies = jar();
		written = undefined;
		writtenSession = undefined;
		if (!cookies || !name || cookieValue(cookies.cookie, name) === undefined) {
			return;
		}
		try {
			const shared = domain();
			cookies.cookie = `${name}${DELETED}${shared}`;
			// The page's own host's copy too, where a server set one: a no leaves neither.
			if (shared) cookies.cookie = `${name}${DELETED}`;
		} catch {
			// a jar that refuses writes keeps what it has
		}
	};

	/** Writes the cookie as the client now stands, where it may; deletes it where it may not. */
	const write = (activity?: number): void => {
		const owner = client;
		if (disposed || !owner) {
			return;
		}
		// Cookieless: nothing on the device is touched, this cookie included.
		if (owner.cookieless) {
			return;
		}
		// Nothing kept where the client keeps nothing, or may not capture; nor a visitor no
		// server would read (`parseIdentityCookie`), lest it read the one before.
		if (
			owner.persistent === false ||
			!owner.canCapture ||
			owner.distinctId.length > MAX_ID_LENGTH
		) {
			remove();
			return;
		}
		const cookies = jar();
		if (!cookies) {
			return;
		}
		const now = activity ?? Date.now();
		const session = owner.session;
		const carry = owner.cookielessCarry?.token;
		const value = serializeIdentityCookie({
			distinctId: owner.distinctId,
			isIdentified: owner.distinctId !== owner.anonymousId,
			anonymousId: owner.anonymousId,
			...(carry ? { cookielessCarry: carry } : {}),
			...(session.sessionId
				? {
						sessionId: session.sessionId,
						sessionStartTimestamp: session.sessionStartTimestamp,
						lastActivityTimestamp: now,
					}
				: {}),
		});
		// Activity alone is written at most once a minute, as the client writes its own.
		const sameIdentityAndSession =
			written !== undefined &&
			writtenSession === session.sessionId &&
			written.replace(/,"la":\d+/, "") === value.replace(/,"la":\d+/, "");
		if (sameIdentityAndSession && now - writtenActivity < ACTIVITY_WRITE_INTERVAL_MS) {
			return;
		}
		try {
			const shared = domain();
			const line = `${name}=${encodeURIComponent(value)}${attributes(shared)}`;
			// 4096 bytes is the size at which some browsers (e.g. firefox) will not store a cookie
			if (line.length > 4096 * 0.9) {
				owner.logger.warn("the identity cookie is too large to keep");
				return;
			}
			// A server's copy on the page's own host would be sent ahead of the shared one, and read
			// in its place once this one changes: deleted before the shared one is written.
			if (shared && !hostOnlyDeleted) {
				cookies.cookie = `${name}${DELETED}`;
				hostOnlyDeleted = true;
			}
			cookies.cookie = line;
			written = value;
			writtenSession = session.sessionId;
			writtenActivity = now;
		} catch {
			// a jar that refuses writes keeps what it has
		}
	};

	return {
		name: IdentityCookieExtension,
		setup: (value: Client) => {
			client = value;
			name = identityCookieName(value.projectToken);
			if (disposed) {
				return;
			}
			write();
			// The browser client's own listeners, where the host has them.
			const browser = value as Client & Partial<BrowserClient>;
			subscriptions.push(value.onEvent(() => write()));
			if (browser.onIdentify) subscriptions.push(browser.onIdentify(() => write()));
			if (browser.onReset) subscriptions.push(browser.onReset(() => write()));
			// The sealed visit, as soon as the deployment gives it: the server's next page reads it.
			if (value.onCookielessCarry) subscriptions.push(value.onCookielessCarry(() => write()));
			if (value.onConsentChange) {
				subscriptions.push(
					value.onConsentChange(({ forget }) => {
						// A no deletes it, whatever else holds.
						if (forget) remove();
						write();
					}),
				);
			}
		},
		read: () => {
			const cookies = jar();
			return cookies && name ? parseIdentityCookie(cookieValue(cookies.cookie, name)) : undefined;
		},
		dispose: () => {
			disposed = true;
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			client = undefined;
		},
	};
};
