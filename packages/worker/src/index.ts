/**
 * `@plovent/worker`: plovent in a site's own Cloudflare Worker.
 *
 * Cloudflare already keeps what a Worker does: its logs and traces, and its
 * errors, which Workers Issues groups and sends to a coding agent, with no SDK
 * (https://developers.cloudflare.com/workers/observability/issues/). What
 * Cloudflare cannot know is which of the site's visitors a request served.
 * This package tells it, and links back:
 *
 * - **Who was served, as random ids only.** The visitor's anonymous id and
 *   session, read from the tracing headers `@plovent/browser` adds to the
 *   page's own requests, or from its identity cookie on the page's first
 *   request, are set on the request's span as `user.id` and `session.id`, the
 *   attributes Issues shows beside each error (`tracing.getActiveSpan()` from
 *   `cloudflare:workers`). With the release, as `plovent.release`. Never the
 *   distinct id, which may be an email or the site's own user id: Cloudflare
 *   keeps what it is given until it expires, and nothing can delete it there
 *   sooner, so it is given only ids that are random, version 4 or 7 UUIDs,
 *   whose one link to the person is plovent's, and goes with an erasure.
 * - **Flags without a flicker.** For a returning visitor's page, their flags
 *   are evaluated while the page renders (`fetchFlags`) and written into its
 *   head (`bootstrapScript`), so the browser starts with them.
 * - **The Ray ID.** Each response names its request's Ray ID in
 *   `Server-Timing`, which a session recording's network capture keeps, so a
 *   failed request in a recording leads to what Cloudflare kept of it.
 * - **Consent.** The visitor's answer is read from the cookie the browser
 *   library keeps it in, and a browser's Global Privacy Control (`Sec-GPC`)
 *   is a no. Where the visitor must be asked and has not said yes, by their
 *   country (`request.cf.country`) as the deployment decides by default, their
 *   identity cookie is not read; and each page is told what was decided
 *   (`__PLOVENT_BOOTSTRAP__.consent`), so the browser starts with it rather
 *   than waiting to hear from the deployment.
 *
 * `handle(request, next, options)` does all three around a handler, as
 * `@plovent/astro`'s middleware and `@plovent/vite/tanstack-start`'s do; each
 * piece is also its own function. Nothing here ever fails a request: whatever
 * cannot be done is left undone.
 */

import { type IdentityCookie, liveSessionOf, readIdentityCookie } from "@plovent/browser/cookie";
import { bootstrapScript, fetchFlags } from "@plovent/browser/flags";

/** The headers `@plovent/browser`'s tracing headers add to the page's own requests. */
export const DISTINCT_ID_HEADER = "x-plovent-distinct-id";
export const ANONYMOUS_ID_HEADER = "x-plovent-anonymous-id";
export const SESSION_ID_HEADER = "x-plovent-session-id";
export const WINDOW_ID_HEADER = "x-plovent-window-id";
/** posthog-js's, read too, for a page still running it. */
const POSTHOG_DISTINCT_ID_HEADER = "x-posthog-distinct-id";
const POSTHOG_SESSION_ID_HEADER = "x-posthog-session-id";
const POSTHOG_WINDOW_ID_HEADER = "x-posthog-window-id";

/**
 * Where the site asks its visitors before keeping anything on their device,
 * as its browser library does (`capture.consent`).
 */
export interface ConsentOptions {
	/**
	 * `"auto"` (default): as the deployment decides for the visitor's country,
	 * from the project's settings; `"required"`: everyone; `"none"`: no one.
	 */
	ask?: "auto" | "required" | "none" | undefined;
	/** How long a page waits for the deployment's word on a country, in milliseconds. Default 300. */
	timeoutMs?: number | undefined;
}

/** What a request says of the visitor's consent, and what was decided for them. */
export interface VisitorConsent {
	/** Their answer, from the cookie it is kept in; `denied` too where their browser sends Global Privacy Control. */
	readonly choice: "granted" | "denied" | "pending";
	/** `gpc` where the no is their browser's. */
	readonly signal?: "gpc" | undefined;
	/**
	 * Whether they must be asked before anything is kept on their device;
	 * undefined where it was not needed, or the deployment could not say in time.
	 */
	readonly required: boolean | undefined;
	/** Their country, ISO 3166-1 alpha-2, upper case; null where unknown (Cloudflare's `XX`, Tor's `T1`). */
	readonly country: string | null;
	/** Whether their identity cookie may be read: a yes, or no answer where none is needed. */
	readonly mayRead: boolean;
}

/** The visitor a request is for. */
export interface Visitor {
	/** Their plovent distinct id: what their flags are asked for. Never set on a span. */
	readonly distinctId: string;
	/**
	 * Their anonymous id: random, made by the browser library on their first
	 * visit and again at each `reset()`, and merged into their person when they
	 * are identified. What `user.id` carries. Unknown for a posthog-js page's
	 * identified visitor, whose posthog-js keeps none.
	 */
	readonly anonymousId?: string | undefined;
	/** An identified person's id, rather than an anonymous visitor's. */
	readonly isIdentified: boolean;
	/** Their session, where the request names one that is still alive. */
	readonly sessionId?: string | undefined;
	/** The browser tab the request came from, where the page said. */
	readonly windowId?: string | undefined;
	/**
	 * Where it was read from: the page's tracing headers, its identity cookie,
	 * or the cookie posthog-js keeps, for a site moving from posthog-js.
	 */
	readonly source: "headers" | "cookie" | "posthog-cookie";
}

/** The release a Worker serves: a name and version, or a version alone. */
export type Release =
	| string
	| {
			readonly name?: string | undefined;
			readonly version?: string | undefined;
			readonly commit?: string | undefined;
	  };

/** What `cloudflare:workers`' `tracing.getActiveSpan()` returns, as far as this uses it. */
export interface SpanLike {
	readonly isTraced?: boolean;
	setAttributes(attributes: Record<string, string | number | boolean | undefined>): unknown;
}

/** `cloudflare:workers`' `tracing`, as far as this uses it. */
export interface TracingLike {
	getActiveSpan(): SpanLike | undefined;
}

export interface BootstrapOptions {
	/**
	 * How long the page's head waits for the visitor's flags, in milliseconds.
	 * Past it, the page goes without them and the browser asks itself.
	 * Default 500.
	 */
	timeoutMs?: number | undefined;
	/** Only these flags, and what they depend on. Default: all of them. */
	flagKeys?: readonly string[] | undefined;
}

export interface WorkerOptions {
	/** The project's public token: whose cookie to read, and whose flags. */
	projectToken: string;
	/** The deployment's origin, such as `https://plovent.example.com`. Without it, no flags are written into pages. */
	host?: string | undefined;
	/** The release this Worker serves, set on its spans. */
	release?: Release | undefined;
	/**
	 * A returning visitor's flags written into their HTML pages. Default on,
	 * where `host` is set; `false` turns it off.
	 */
	bootstrap?: boolean | BootstrapOptions | undefined;
	/** Each response's Ray ID named in `Server-Timing`. Default on; `false` turns it off. */
	serverTiming?: boolean | undefined;
	/** `cloudflare:workers`' `tracing`; read from the runtime by default. `null` sets nothing. */
	tracing?: TracingLike | null | undefined;
	/** The `fetch` flags are asked with: the global one by default. */
	fetch?: typeof fetch | undefined;
	/**
	 * Consent, as the site's browser library handles it: the visitor's answer
	 * read; for one who has not answered, the deployment asked whether they
	 * must be (by their country, `?country=`), their identity cookie left
	 * unread unless not, and each page told what was decided. Default
	 * `{ ask: "auto" }`; `false` reads the cookie whatever the visitor said,
	 * but for a no.
	 */
	consent?: false | ConsentOptions | undefined;
	/**
	 * Told of a page that writing its bootstrap gave a new body, with the
	 * handler's response it came from, once the response to serve is final
	 * (its Ray ID named too): for a framework that keeps track of which body
	 * is the page's own, as TanStack Start does
	 * (`transferResponseBodyOwnership`), and would otherwise cancel the page
	 * it no longer recognises. Returns the response to serve.
	 */
	derive?: ((source: Response, derived: Response) => Response) | undefined;
}

// Remove C0 controls, DEL, and C1 controls from the ids, as posthog-node does
// with its tracing headers (PostHog, MIT, (c) PostHog Inc., commit
// 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
// packages/node/src/extensions/tracing-headers.ts, `sanitizeTracingHeaderValue`).
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/g;
const HEADER_MAX_LENGTH = 200;

/** A header's id, cleaned: undefined where it is missing, empty or too long to be one. */
function headerId(request: Request, name: string): string | undefined {
	const value = request.headers.get(name);
	if (value === null) {
		return undefined;
	}
	const cleaned = value.replace(CONTROL_CHARACTERS, "").trim();
	return cleaned && cleaned.length <= HEADER_MAX_LENGTH ? cleaned : undefined;
}

/**
 * What posthog-js reads as consent denied: `0`, `false` or `no`, and granted:
 * `1`, `true` or `yes` (@posthog/core 1.55.3, MIT, (c) PostHog Inc.:
 * `noLikeValues` and `yesLikeValues`, which `isNoLike`, `isYesLike` and so
 * `ConsentManager` read the stored consent by).
 */
const DENIED = new Set(["0", "false", "no"]);
const GRANTED = new Set(["1", "true", "yes"]);

/** posthog-js's distinct id for every cookieless visitor: never anyone's, so never read as a visitor. */
const COOKIELESS_SENTINEL = "$posthog_cookieless";

/** The answer the browser library keeps for a project, decoded; undefined where it keeps none. */
function storedAnswer(cookies: string, projectToken: string): "granted" | "denied" | undefined {
	const name = `__ph_opt_in_out_${projectToken}`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(`${name}=`)) {
			let value: string;
			try {
				value = decodeURIComponent(cookie.slice(name.length + 1))
					.trim()
					.toLowerCase();
			} catch {
				return undefined;
			}
			return DENIED.has(value) ? "denied" : GRANTED.has(value) ? "granted" : undefined;
		}
	}
	return undefined;
}

/** A country code as Cloudflare gives it, upper case; null for none, for its `XX`, and for Tor's `T1`. */
export function countryCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const code = value.trim().toUpperCase();
	if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
	return code;
}

/**
 * The visitor's country: Cloudflare's `request.cf.country`, else the
 * request's `CF-IPCountry`, as the deployment places a browser's own
 * requests; null when neither says.
 */
export function countryOf(request: Request): string | null {
	const cf = (request as { cf?: { country?: unknown } }).cf;
	return countryCode(cf?.country) ?? countryCode(request.headers.get("cf-ipcountry"));
}

interface Requirement {
	readonly required: boolean | undefined;
	readonly expires: number;
}

// The deployment's word on each country, as long as it says it may be kept: one ask a country an isolate.
const requirements = new Map<string, Requirement>();

/** Forgets what the deployment said of each country: for tests. */
export const forgetConsentRequirements = (): void => requirements.clear();

const maxAgeOf = (response: Response): number => {
	const match = /max-age=(\d+)/u.exec(response.headers.get("cache-control") ?? "");
	return match ? Math.min(Number(match[1]), 3600) * 1000 : 300_000;
};

/**
 * Whether the deployment asks a visitor in `country` before keeping anything
 * on their device: its remote config asked for that country
 * (`?country=`, API.md §5.46), as the project's settings decide, cached as
 * long as it says. Undefined where it did not answer in time, or answered for
 * another country than the visitor's (a deployment that reads only the
 * request's own, a server's): the visitor is then asked, as one the
 * deployment cannot place is.
 */
export async function consentRequirement(
	country: string | null,
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch"> & {
		timeoutMs?: number | undefined;
	},
): Promise<boolean | undefined> {
	if (!options.host) {
		return undefined;
	}
	const key = `${options.host}\n${options.projectToken}\n${country ?? ""}`;
	const known = requirements.get(key);
	if (known && known.expires > Date.now()) {
		return known.required;
	}
	const fetcher = options.fetch ?? globalThis.fetch;
	let required: boolean | undefined;
	let maxAge = 60_000;
	try {
		const url = new URL(
			`/posthog/array/${encodeURIComponent(options.projectToken)}/config`,
			`${options.host.replace(/\/+$/u, "")}/`,
		);
		url.searchParams.set("country", country ?? "");
		const response = await fetcher(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 300) });
		if (!response.ok) {
			return undefined;
		}
		maxAge = maxAgeOf(response);
		const consent = (
			(await response.json()) as { consent?: { required?: unknown; country?: unknown } }
		)?.consent;
		// Said of the visitor's country, or of no one's.
		if (typeof consent?.required === "boolean" && countryCode(consent.country) === country) {
			required = consent.required;
		}
	} catch {
		return undefined;
	}
	requirements.set(key, { required, expires: Date.now() + maxAge });
	return required;
}

/**
 * What a request says of the visitor's consent: their answer, from the
 * cookie the browser library keeps it in (`__ph_opt_in_out_<token>`, as
 * posthog-js names it), or their browser's Global Privacy Control
 * (`Sec-GPC: 1`), which is a no; and, for a visitor who has not answered,
 * whether they must be asked, as the deployment decides for their country
 * (`consentRequirement`). `ask: false` leaves the deployment unasked.
 */
export async function consentOf(
	request: Request,
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "consent">,
	{ ask = true }: { readonly ask?: boolean } = {},
): Promise<VisitorConsent> {
	const settings = typeof options.consent === "object" ? options.consent : {};
	const country = countryOf(request);
	const gpc = request.headers.get("sec-gpc")?.trim() === "1";
	const stored = storedAnswer(request.headers.get("cookie") ?? "", options.projectToken);
	const choice = gpc ? "denied" : (stored ?? "pending");
	const setting = settings.ask ?? "auto";
	const required =
		setting === "required"
			? true
			: setting === "none"
				? false
				: choice === "pending" && ask
					? await consentRequirement(country, { ...options, timeoutMs: settings.timeoutMs })
					: undefined;
	return {
		choice,
		...(gpc ? { signal: "gpc" as const } : {}),
		required,
		country,
		mayRead: choice === "granted" || (choice === "pending" && required === false),
	};
}

/**
 * Whether posthog-js's consent cookie says the visitor opted out: where a site
 * keeps consent in a cookie (`opt_out_capturing_persistence_type: 'cookie'`),
 * under its default name, `__ph_opt_in_out_<token>` (posthog-js, MIT, (c)
 * PostHog Inc., commit 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * `ConsentManager` in packages/browser/src/consent.ts). posthog-js keeps it in
 * localStorage otherwise, which a server never sees, and its tracing headers
 * and cookie go on after an opt-out. `@plovent/browser` keeps consent in the
 * page's storage too, but on opting out deletes its identity cookie and stops
 * its tracing headers, so its visitor is then no one.
 */
function optedOut(cookies: string, projectToken: string): boolean {
	const name = `__ph_opt_in_out_${projectToken}`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(`${name}=`)) {
			try {
				return DENIED.has(decodeURIComponent(cookie.slice(name.length + 1)).trim());
			} catch {
				return false;
			}
		}
	}
	return false;
}

/**
 * The visitor posthog-js keeps in its own cookie, `ph_<token>_posthog`, for
 * a site moving from it. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: `getPostHogCookieName` and
 * `parsePostHogCookie` in packages/core/src/cookie.ts. Changed for plovent:
 * an anonymous visitor's distinct id is their anonymous id; an identified
 * one's posthog-js does not keep, so it is unknown.
 */
function postHogCookieVisitor(cookies: string, projectToken: string): IdentityCookie | undefined {
	const name = `ph_${projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}_posthog`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (!cookie.startsWith(`${name}=`)) continue;
		try {
			const parsed: unknown = JSON.parse(decodeURIComponent(cookie.slice(name.length + 1)));
			if (typeof parsed !== "object" || parsed === null) return undefined;
			const record = parsed as Record<string, unknown>;
			if (typeof record.distinct_id !== "string" || record.distinct_id === "") return undefined;
			// $sesid is stored as [lastActivityTimestamp, sessionId, sessionStartTimestamp]
			const sesid = Array.isArray(record.$sesid) ? record.$sesid : [];
			return {
				distinctId: record.distinct_id,
				isIdentified: record.$user_state === "identified",
				// Only where posthog-js says the visitor is anonymous: an old cookie says nothing.
				...(record.$user_state === "anonymous" ? { anonymousId: record.distinct_id } : {}),
				...(typeof sesid[1] === "string"
					? {
							sessionId: sesid[1],
							...(typeof sesid[2] === "number" ? { sessionStartTimestamp: sesid[2] } : {}),
							...(typeof sesid[0] === "number" ? { lastActivityTimestamp: sesid[0] } : {}),
						}
					: {}),
			};
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/**
 * The visitor a request is for: from the page's tracing headers where it sent
 * them (the page's own fetches), else from its identity cookie (the page's
 * first request, before any script ran), else from posthog-js's cookie.
 * Undefined for a request from no known visitor: a first visit, a client that
 * keeps nothing, or a visitor whose posthog-js consent cookie says they opted
 * out.
 */
export function visitorOf(
	request: Request,
	projectToken: string,
	now: number = Date.now(),
	read: { readonly cookies?: boolean } = {},
): Visitor | undefined {
	const cookies = request.headers.get("cookie") ?? "";
	if (cookies && optedOut(cookies, projectToken)) {
		return undefined;
	}
	// Where the visitor must be asked and has not said yes, their identity cookie is not read.
	const readCookies = read.cookies !== false && cookies !== "";
	const ploventCookie = readCookies ? readIdentityCookie(cookies, projectToken) : undefined;
	const cookie =
		ploventCookie ?? (readCookies ? postHogCookieVisitor(cookies, projectToken) : undefined);
	const named =
		headerId(request, DISTINCT_ID_HEADER) ?? headerId(request, POSTHOG_DISTINCT_ID_HEADER);
	// A cookieless page names no one; posthog-js's sentinel is no one's.
	const distinctId = named === COOKIELESS_SENTINEL ? undefined : named;
	if (distinctId) {
		const sessionId =
			headerId(request, SESSION_ID_HEADER) ?? headerId(request, POSTHOG_SESSION_ID_HEADER);
		const windowId =
			headerId(request, WINDOW_ID_HEADER) ?? headerId(request, POSTHOG_WINDOW_ID_HEADER);
		// The headers do not say whether the visitor is identified, nor, from posthog-js, their
		// anonymous id; the cookie does, where it is the same visitor's.
		const same = cookie?.distinctId === distinctId ? cookie : undefined;
		const anonymousId = headerId(request, ANONYMOUS_ID_HEADER) ?? same?.anonymousId;
		return {
			distinctId,
			...(anonymousId ? { anonymousId } : {}),
			isIdentified: same?.isIdentified ?? false,
			...(sessionId ? { sessionId } : {}),
			...(windowId ? { windowId } : {}),
			source: "headers",
		};
	}
	if (!cookie || cookie.distinctId === COOKIELESS_SENTINEL) {
		return undefined;
	}
	const sessionId = liveSessionOf(cookie, now);
	return {
		distinctId: cookie.distinctId,
		...(cookie.anonymousId ? { anonymousId: cookie.anonymousId } : {}),
		isIdentified: cookie.isIdentified,
		...(sessionId ? { sessionId } : {}),
		source: ploventCookie ? "cookie" : "posthog-cookie",
	};
}

/**
 * A random id, as the browser library (`crypto.randomUUID`, a version 4 UUID)
 * and posthog-js (version 7) make theirs: the only kind of id set on a span.
 * An email, a site's own user id, or a name-based UUID made from one (version
 * 3 or 5, which anyone holding the name can make again) is none.
 */
export function isRandomId(value: string | undefined): value is string {
	return (
		value !== undefined &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
	);
}

/** The release as the span's attribute: `name@version`, or the version alone. */
function releaseName(release: Release | undefined): string | undefined {
	if (!release) return undefined;
	if (typeof release === "string") return release || undefined;
	if (release.name && release.version) return `${release.name}@${release.version}`;
	return release.version || release.name || undefined;
}

/**
 * The span attributes for a visitor and release: `user.id`, the visitor's
 * anonymous id, and `session.id`, which Workers Issues shows on each
 * occurrence, and plovent's own beside them. Only random ids
 * (`isRandomId`): never the distinct id, and no id where the visitor's is
 * not random, or unknown.
 */
export function spanAttributes(
	visitor: Visitor | undefined,
	release?: Release,
): Record<string, string | boolean> {
	const attributes: Record<string, string | boolean> = {};
	if (visitor) {
		if (isRandomId(visitor.anonymousId)) attributes["user.id"] = visitor.anonymousId;
		attributes["plovent.identified"] = visitor.isIdentified;
		if (isRandomId(visitor.sessionId)) attributes["session.id"] = visitor.sessionId;
		if (isRandomId(visitor.windowId)) attributes["plovent.window_id"] = visitor.windowId;
	}
	const name = releaseName(release);
	if (name) attributes["plovent.release"] = name;
	if (release && typeof release === "object" && release.commit) {
		attributes["plovent.commit"] = release.commit;
	}
	return attributes;
}

let runtimeTracing: Promise<TracingLike | undefined> | undefined;
/** `tracing` from `cloudflare:workers`, where the runtime has it; undefined anywhere else. */
const workersTracing = (): Promise<TracingLike | undefined> =>
	(runtimeTracing ??= import("cloudflare:workers").then(
		(module) => (module as { tracing?: TracingLike }).tracing,
		() => undefined,
	));

/**
 * Sets the visitor and release on the request's span: the invocation's root
 * span, where no custom span is active, which Cloudflare's traces and Issues
 * show. Nothing where tracing is off or the runtime has none.
 */
export async function annotateSpan(
	visitor: Visitor | undefined,
	options: Pick<WorkerOptions, "release" | "tracing"> = {},
): Promise<void> {
	const attributes = spanAttributes(visitor, options.release);
	if (Object.keys(attributes).length === 0 || options.tracing === null) {
		return;
	}
	try {
		const tracing = options.tracing ?? (await workersTracing());
		// A runtime from before the span API (workerd 2026-09-04) has `tracing` without it.
		if (typeof tracing?.getActiveSpan === "function") {
			tracing.getActiveSpan()?.setAttributes(attributes);
		}
	} catch {
		// tracing is Cloudflare's to keep; a request never fails for it
	}
}

const RAY_ID = /^[0-9a-f]{16}(-[A-Z]{3})?$/i;

/**
 * The response, naming its request's Ray ID in `Server-Timing`
 * (`cf-ray;desc="…"`), which the page's performance entries carry, and so a
 * session recording's network capture. The response unchanged where the
 * request has no Ray ID, or the response cannot take headers.
 */
export function withRayTiming(request: Request, response: Response): Response {
	const ray = request.headers.get("cf-ray");
	if (!ray || !RAY_ID.test(ray) || response.status === 101 || response.webSocket) {
		return response;
	}
	try {
		const headers = new Headers(response.headers);
		headers.append("Server-Timing", `cf-ray;desc="${ray}"`);
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	} catch {
		return response;
	}
}

/** Whether a request is a page's own navigation: a GET for HTML. */
const isPageRequest = (request: Request): boolean =>
	request.method === "GET" &&
	((request.headers.get("sec-fetch-dest") ?? "") === "document" ||
		(request.headers.get("accept") ?? "").includes("text/html"));

const bootstrapOptionsOf = (options: WorkerOptions): BootstrapOptions | undefined =>
	options.bootstrap === false
		? undefined
		: typeof options.bootstrap === "object"
			? options.bootstrap
			: {};

/**
 * The bootstrap script for a visitor's page, as `window.__PLOVENT_BOOTSTRAP__`:
 * what was decided of their consent, where consent is handled, and their
 * flags, evaluated now, where the visitor is known and there is a host.
 * Undefined where there is neither, or `/flags` did not answer in time and
 * there is no consent to tell: the page then loads its flags in the browser.
 */
export async function bootstrapFor(
	visitor: Visitor | undefined,
	options: WorkerOptions,
	consent?: VisitorConsent,
): Promise<string | undefined> {
	const bootstrap = bootstrapOptionsOf(options);
	if (!bootstrap) {
		return undefined;
	}
	const decided =
		consent?.required === undefined
			? {}
			: { consent: { required: consent.required, country: consent.country } };
	const consentOnly = decided.consent ? bootstrapScript(decided) : undefined;
	// Flags only for a visitor with an identity of their own: a server asking for the sentinel would
	// be hashed as itself, not the visitor.
	if (!visitor || !options.host || visitor.distinctId === COOKIELESS_SENTINEL) {
		return consentOnly;
	}
	const timeoutMs = bootstrap.timeoutMs ?? 500;
	const response = await fetchFlags({
		apiHost: `${options.host.replace(/\/+$/u, "")}/posthog`,
		projectToken: options.projectToken,
		distinctId: visitor.distinctId,
		timeoutMs,
		...(bootstrap.flagKeys ? { flagKeys: bootstrap.flagKeys } : {}),
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	if (!response) {
		return consentOnly;
	}
	return bootstrapScript({
		distinctId: visitor.distinctId,
		isIdentified: visitor.isIdentified,
		response,
		...decided,
	});
}

/** The page's Content-Security-Policy nonce for scripts, where it has one, so the bootstrap runs under it. */
function scriptNonce(response: Response): string | undefined {
	const policy = response.headers.get("content-security-policy") ?? "";
	return /'nonce-([A-Za-z0-9+/=_-]+)'/u.exec(policy)?.[1];
}

/**
 * The response with `script` written first into its `<head>`, while the page
 * streams: the head waits for the script, and nothing else does. The response
 * unchanged where it is not HTML, or the runtime has no `HTMLRewriter`.
 */
export function injectBootstrap(response: Response, script: Promise<string | undefined>): Response {
	if (typeof HTMLRewriter === "undefined") {
		return response;
	}
	if (!(response.headers.get("content-type") ?? "").includes("text/html")) {
		return response;
	}
	const nonce = scriptNonce(response);
	return new HTMLRewriter()
		.on("head", {
			async element(head) {
				const text = await script.catch(() => undefined);
				if (text) {
					head.prepend(`<script${nonce ? ` nonce="${nonce}"` : ""}>${text}</script>`, {
						html: true,
					});
				}
			},
		})
		.transform(response);
}

/**
 * plovent around a Worker's own handler: the visitor and release set on the
 * request's span, a returning visitor's flags written into their page, and
 * the Ray ID named for recordings. `next` is the handler.
 */
export async function handle(
	request: Request,
	next: () => Promise<Response> | Response,
	options: WorkerOptions,
): Promise<Response> {
	const page = isPageRequest(request);
	let consent: Promise<VisitorConsent | undefined> = Promise.resolve(undefined);
	try {
		if (options.consent !== false) {
			// A page's first request may need the deployment's word on the visitor's country;
			// anything else goes by what the request carries.
			consent = consentOf(request, options, { ask: page }).catch(() => undefined);
		}
	} catch {
		// the page is served whatever happens here
	}
	// The page renders while the deployment is asked.
	const rendering = (async () => next())();
	rendering.catch(() => {});
	let visitor: Visitor | undefined;
	let flags: Promise<string | undefined> | undefined;
	try {
		const decided = await consent;
		// A no, the visitor's or their browser's, names no one.
		visitor =
			decided?.choice === "denied"
				? undefined
				: visitorOf(request, options.projectToken, Date.now(), {
						cookies: decided ? decided.mayRead : true,
					});
		await annotateSpan(visitor, options);
		if ((visitor || decided?.required !== undefined) && page && bootstrapOptionsOf(options)) {
			// Asked while the page renders, not after.
			flags = bootstrapFor(visitor, options, decided).catch(() => undefined);
		}
	} catch {
		// the page is served whatever happens here
	}
	const served = await rendering;
	let response = served;
	try {
		if (flags) {
			response = injectBootstrap(response, flags);
		}
		if (options.serverTiming !== false) {
			response = withRayTiming(request, response);
		}
		// Told of the response served, after both: the Ray ID's wraps the bootstrap's body.
		if (options.derive && served.body && response.body && response.body !== served.body) {
			response = options.derive(served, response);
		}
	} catch {
		// the page is served whatever happens here
	}
	return response;
}
