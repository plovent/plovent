/**
 * A page's views, as its beacon reports them (`@plovent/browser/beacon`), for
 * a site with no server of its own that records them (API.md §5.46): through
 * its domain's `/_p` (the capture Worker "Serve capture from your domain" on
 * /start puts there, or a proxy of its own), as `/posthog/v`, or from the
 * page straight to the deployment. And the beacon's script for the page's
 * own tag, `/posthog/v.js`, a site's `/_p/v.js`, which reports
 * beside itself with the project its tag names:
 *
 *     <script defer src="/_p/v.js" data-token="phc_…"></script>
 *
 * Each view is the `$pageview` a site's own Worker records of a page it
 * serves (`@plovent/worker`'s `pageviews`), as a batch sent to `/batch/`:
 * cookieless, its visitor and session worked out from their address and user
 * agent; with the page, referrer, campaign and browser (`pageViewProperties`)
 * and what only the page measured; and for the project the beacon names. An
 * event of the site's own (`capture`, a click's `data-plovent-event`) goes
 * the same way under its own name, its properties beside the page's, and the
 * beacon's id as its uuid, so a retry of it is dropped as a copy.
 *
 * Where the project counts the visitor by the count cookie (API.md §5.46,
 * `countingFor`'s `cookie`), the view carries the cookie's id
 * (`$count_id`): the one the beacon sent (`c`), else one made here, which
 * the answer gives the beacon to keep (`c`); elsewhere, and where the
 * visitor's browser sends its privacy signal, none, and the answer tells a
 * beacon that sent one to remove it (`c: null`).
 */

import { beaconScript } from "@plovent/browser/beacon-script";
import {
	BEACON_MAX_BYTES,
	oneSite,
	pageViewProperties,
	readBeacon,
} from "@plovent/browser/page-view";
import { COUNT_ID_PROPERTY, type CountingMode } from "@plovent/cookieless/portable";
import {
	COOKIELESS_SENTINEL,
	corsHeaders,
	cutUserAgent,
	errorResponse,
} from "@plovent/wire-posthog";

/** Where a page's beacon reports its view: `/posthog/v`, a site's `/_p/v`. */
export const BEACON_PATH = "/v";

/**
 * The beacon's script, for a page's own tag: `/posthog/v.js`, a site's
 * `/_p/v.js`. It was `/beacon.js`, which EasyPrivacy blocks wherever it is
 * served, the site's own address included; that name is still served
 * (`BEACON_SCRIPT_FORMER_PATH`) for a tag written before.
 */
export const BEACON_SCRIPT_PATH = "/v.js";

/** The beacon script's name before `/v.js`, still served for a tag that names it. */
export const BEACON_SCRIPT_FORMER_PATH = "/beacon.js";

/** What a view a beacon reported names as its `$lib`. */
export const BEACON_LIBRARY = "plovent-beacon";

/** A day: the script changes only with a release, and a beacon it sent is read by every release after. */
const SCRIPT_CACHE = "public, max-age=86400";

/** A body as text, read no further than `max` bytes: undefined for one longer, whatever it says it is. */
export async function boundedText(request: Request, max: number): Promise<string | undefined> {
	const declared = Number(request.headers.get("content-length") ?? Number.NaN);
	if (declared > max) return undefined;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > max) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** posthog-js's "no", as the browser library keeps it: `0`, `false` or `no` (@posthog/core's `isNoLike`). */
const NO = new Set(["0", "false", "no"]);

/**
 * Whether the visitor said no to the project (its consent cookie,
 * `__ph_opt_in_out_<token>`, sent where the beacon goes to the site's own
 * domain): nothing of theirs is recorded. Global Privacy Control is no such
 * no: a beacon keeps nothing on the device, and is counted cookieless.
 */
function saidNo(request: Request, token: string): boolean {
	const name = `__ph_opt_in_out_${token}=`;
	for (const cookie of (request.headers.get("cookie") ?? "").split(";")) {
		const kept = cookie.trim();
		if (!kept.startsWith(name)) continue;
		try {
			if (NO.has(decodeURIComponent(kept.slice(name.length)).trim().toLowerCase())) return true;
		} catch {
			// A value that is no answer.
		}
	}
	return false;
}

/** An `Origin`'s host; undefined for one that is none. */
function originHost(origin: string): string | undefined {
	try {
		return new URL(origin).host;
	} catch {
		return undefined;
	}
}

/**
 * A page's beacon as the batch its view, or its event, is ingested as: the
 * request, its visitor's headers and place kept, its body that batch; or the
 * answer for what is none. Refused, 400: what is no beacon (an event named
 * as the deployment's own among it), one longer than a beacon is, one that
 * names no project, and one a page of another site sent (its `Origin`,
 * which a page cannot change, not the page's or `www.` the other). One from
 * a visitor who said no, by the project's consent cookie, is answered as
 * taken and recorded nowhere. `countingOf` says how the project the beacon
 * names counts this visitor before they answer: where it says `cookie`,
 * the view carries the count cookie's id, the beacon's or one made here.
 */
export async function beaconBatch(
	request: Request,
	countingOf?: (token: string) => Promise<CountingMode | undefined>,
): Promise<BeaconBatch | Response> {
	if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
	const text = await boundedText(request, BEACON_MAX_BYTES);
	const view = text === undefined ? undefined : readBeacon(text);
	if (!view) return errorResponse(request, 400, "Not a page's beacon");
	if (!view.token) {
		return errorResponse(request, 400, "A beacon names its project: its tag's data-token");
	}
	const origin = request.headers.get("origin");
	if (origin && origin !== "null" && !oneSite(originHost(origin) ?? "", view.url.host)) {
		return errorResponse(request, 400, "A beacon reports a page of the site that sent it");
	}
	// Answered as taken, and nothing recorded, where the visitor said no.
	if (saidNo(request, view.token)) {
		return new Response(JSON.stringify({ status: "Ok" }), {
			headers: { "content-type": "application/json", ...corsHeaders(request) },
		});
	}
	// By the count cookie where the project counts the visitor so, and their browser sends no privacy
	// signal, which keeps nothing: the beacon's id, else one made here for the beacon to keep.
	const signalled = request.headers.get("sec-gpc")?.trim() === "1";
	const counted = !signalled && (await countingOf?.(view.token)) === "cookie";
	const countId = counted ? (view.countId ?? newCountId()) : undefined;
	const placed = (request as { cf?: { timezone?: unknown } }).cf?.timezone;
	const agent = request.headers.get("user-agent");
	const properties = {
		...pageViewProperties({
			url: view.url.href,
			referrer: view.referrer,
			// Cut before its browser is named from it, as the view's `$raw_user_agent` is cut after.
			userAgent: agent === null ? null : cutUserAgent(agent),
			acceptLanguage: request.headers.get("accept-language"),
			// The page's own, from an older beacon; else where Cloudflare placed the visitor.
			timezone: view.timezone ?? (typeof placed === "string" ? placed : undefined),
			title: view.title,
		}),
		...view.measured,
		...view.properties,
		...(countId ? { [COUNT_ID_PROPERTY]: countId } : {}),
		$lib: BEACON_LIBRARY,
		$cookieless_mode: true,
		$process_person_profile: false,
	};
	const headers = new Headers(request.headers);
	for (const name of ["content-length", "content-encoding", "content-type"]) headers.delete(name);
	headers.set("content-type", "application/json");
	// From the request itself, so what Cloudflare said of it (`cf`) goes with it.
	const batch = new Request(request, {
		method: "POST",
		headers,
		body: JSON.stringify({
			api_key: view.token,
			batch: [
				{
					event: view.event ?? "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					...(view.id ? { uuid: view.id } : {}),
					properties,
				},
			],
		}),
	});
	// The answer's `c`: an id made here, to keep; null, to remove the one the beacon sent; else nothing.
	const keep =
		countId && countId !== view.countId ? countId : !countId && view.countId ? null : undefined;
	return keep === undefined ? { request: batch } : { request: batch, keep };
}

/** A beacon's view as the batch it is ingested as, and what its answer tells the beacon to keep of its count cookie. */
export interface BeaconBatch {
	readonly request: Request;
	/** The count cookie's id the beacon is to keep, or null to remove it; absent where it is to do nothing. */
	readonly keep?: string | null;
}

/** A count cookie's id, as the browser library makes one: 16 random bytes, base64url, 22 letters. */
function newCountId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/**
 * The answer to a beacon, with what it is to keep of its count cookie
 * (`c`) where the capture it went to answered 200 with JSON: as it was
 * otherwise, and where there is nothing to say.
 */
export async function beaconAnswer(
	answer: Response,
	keep: string | null | undefined,
): Promise<Response> {
	if (keep === undefined || answer.status !== 200) return answer;
	let said: unknown;
	try {
		said = await answer.clone().json();
	} catch {
		return answer;
	}
	if (typeof said !== "object" || said === null || Array.isArray(said)) return answer;
	const headers = new Headers(answer.headers);
	headers.delete("content-length");
	return new Response(JSON.stringify({ ...said, c: keep }), { status: 200, headers });
}

/** The beacon's script, for a page's own tag: as any script is fetched, `GET` or `HEAD`. */
export function beaconScriptResponse(request: Request): Response {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return errorResponse(request, 405, "Method not allowed");
	}
	return new Response(request.method === "HEAD" ? null : beaconScript, {
		headers: {
			"content-type": "text/javascript; charset=utf-8",
			"cache-control": SCRIPT_CACHE,
			"access-control-allow-origin": "*",
			"x-content-type-options": "nosniff",
		},
	});
}
