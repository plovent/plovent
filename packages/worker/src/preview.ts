/**
 * Preview links at the site's edge (the internal plan's A5, API.md
 * §5.46): what a link's query or its cookie asks, the cookie that keeps a
 * preview across the site's pages, the way out of one, and the small bar a
 * previewed page shows. The token itself is checked by `local.ts`'
 * `previewOf`, with the project's preview key from the local flags feed.
 *
 * A preview is a person looking at one variant on purpose, never a visitor
 * split into it: its page is theirs alone (`private, no-store`), kept out of
 * search (`X-Robots-Tag: noindex`), never served from or kept in the
 * variant cache, and reports no exposure.
 */

import { editCookie, editCookieOf, forgetEditCookie, isEditSession } from "./editor.ts";
import { PREVIEW_EXIT, PREVIEW_PARAMETER } from "./local.ts";

export { PREVIEW_PARAMETER };

/** The cookie a preview link's token is kept in, so the site's other pages keep showing it. */
export const PREVIEW_COOKIE = "plovent_preview";

/** How long the cookie keeps a preview: an hour from the link's opening, never past the link's own lapse. */
export const PREVIEW_COOKIE_SECONDS = 3600;

/** How long a page with a preview's token waits for the project's feed where it is not had yet. */
export const PREVIEW_FEED_WAIT_MS = 2000;

/** What a page's request asks of a preview: one by a link's token or by the cookie's, or to stop. */
export type PreviewAsked =
	| { readonly token: string; readonly from: "link" | "cookie" }
	| { readonly exit: true };

/** The cookie's value, where the request carries one. */
function previewCookieOf(request: Request): string | undefined {
	for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
		const at = pair.indexOf("=");
		if (at < 0 || pair.slice(0, at).trim() !== PREVIEW_COOKIE) continue;
		const value = pair.slice(at + 1).trim();
		if (value === "") return undefined;
		try {
			return decodeURIComponent(value);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/**
 * What a page's request asks of a preview: its link's query first, then an
 * editor's session's cookie (§5.67), then a preview's; undefined for none.
 * Which a token is, a link's or an editor's session's, its prefix says.
 */
export function previewAsked(request: Request): PreviewAsked | undefined {
	const linked = new URL(request.url).searchParams.get(PREVIEW_PARAMETER);
	if (linked === PREVIEW_EXIT) return { exit: true };
	if (linked) return { token: linked, from: "link" };
	const kept = editCookieOf(request) ?? previewCookieOf(request);
	return kept ? { token: kept, from: "cookie" } : undefined;
}

const secureOn = (url: string) => (new URL(url).protocol === "https:" ? "; Secure" : "");

/**
 * The cookie keeping a link's preview: its token, `HttpOnly` (the page is
 * told of the preview in its bootstrap, and no script needs the token),
 * `SameSite=Lax`, the whole site, an hour or the link's own lapse if sooner.
 */
export function previewCookie(token: string, url: string, expiresAt: number, now: number): string {
	const seconds = Math.max(
		1,
		Math.min(PREVIEW_COOKIE_SECONDS, Math.floor((expiresAt - now) / 1000)),
	);
	return `${PREVIEW_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secureOn(url)}`;
}

/** The cookie forgotten: a preview exited, or one that no longer shows anything. */
export const forgetPreviewCookie = (url: string): string =>
	`${PREVIEW_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureOn(url)}`;

/** The page's address without a preview's query: where exiting goes, and what the bar's exit is made from. */
export function withoutPreview(url: string): URL {
	const page = new URL(url);
	if (page.searchParams.has(PREVIEW_PARAMETER)) page.searchParams.delete(PREVIEW_PARAMETER);
	return page;
}

/**
 * The way out of a preview, `?__plovent_preview=exit`: the cookie forgotten
 * and the same page asked again without the query, as a `303` the browser
 * follows at once, so the next page is the visitor's own.
 */
export function exitPreview(request: Request): Response {
	const headers = new Headers({
		location: withoutPreview(request.url).href,
		"cache-control": "private, no-store",
		"x-robots-tag": "noindex",
	});
	headers.append("set-cookie", forgetPreviewCookie(request.url));
	// An editor's session too, where the page is in the app's frame (§5.67).
	if (editCookieOf(request) !== undefined) headers.append("set-cookie", forgetEditCookie());
	return new Response(null, { status: 303, headers });
}

/** The cookie a token is kept in forgotten: an editor's session's, or a preview's. */
export const forgetCookieOf = (token: string, url: string): string =>
	isEditSession(token) ? forgetEditCookie() : forgetPreviewCookie(url);

/**
 * A link's opening answered: its token kept in the cookie where it shows
 * something (or could not be checked yet, as on a cold isolate, the cookie
 * checked again on each page), and a `303` to the same page without the
 * query, so the token never stays in the address bar, the history, a
 * `Referer` or an analytics event's `$current_url`. One redirect only: the
 * page it lands on carries no token, so a browser that refuses the cookie
 * is shown the page as its own, never sent round again. A token that shows
 * nothing sets no cookie.
 */
export function openPreview(
	request: Request,
	token: string,
	kept: { readonly expiresAt: number } | "unchecked" | undefined,
	now: number,
	timing?: string,
): Response {
	const headers = new Headers({
		location: withoutPreview(request.url).href,
		"cache-control": "private, no-store",
		"x-robots-tag": "noindex",
		// Not even the token's host is told where the link came from.
		"referrer-policy": "no-referrer",
	});
	if (kept) {
		const until = kept === "unchecked" ? now + PREVIEW_COOKIE_SECONDS * 1000 : kept.expiresAt;
		headers.append(
			"set-cookie",
			// An editor's session is kept in the app's frame alone (`editor.ts`).
			isEditSession(token)
				? editCookie(token, until, now)
				: previewCookie(token, request.url, until, now),
		);
	}
	if (timing) headers.append("server-timing", timing);
	return new Response(null, { status: 303, headers });
}

const ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};
const escaped = (text: string): string =>
	text.replace(/[&<>"']/gu, (char) => ESCAPES[char] ?? char);

/**
 * The bar, as it is styled: a pill fixed to the bottom of the viewport, in
 * the top of the stacking order and out of the page's flow, so nothing
 * shifts; its own font and colours, light on dark in either scheme, at a
 * contrast well past 4.5:1; and no motion. `all: revert` keeps the site's own
 * rules for `dialog`, `a` or `button` off it. Where the page's policy refuses
 * the style, the bar is still a dialog the browser places out of the flow.
 */
const BAR_STYLE = [
	"#plovent-preview{all:revert;position:fixed;inset:auto 0 12px 0;margin:0 auto;z-index:2147483647;",
	"width:max-content;max-width:calc(100% - 32px);box-sizing:border-box;padding:4px 4px 4px 14px;",
	"border:1px solid rgb(255 255 255/.14);border-radius:999px;background:rgb(17 17 17/.94);color:#f5f5f5;",
	"font:500 12px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:0;",
	"box-shadow:0 4px 16px rgb(0 0 0/.24)}",
	"#plovent-preview form{all:revert;display:flex;align-items:center;gap:8px;margin:0}",
	"#plovent-preview span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
	"#plovent-preview code{font:600 12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}",
	"#plovent-preview a{all:revert;color:#fff;text-decoration:underline;text-underline-offset:2px;font-weight:600}",
	"#plovent-preview button{all:revert;display:grid;place-items:center;min-width:24px;min-height:24px;",
	"padding:0;border:0;border-radius:999px;background:transparent;color:#d4d4d4;font:inherit;cursor:pointer}",
	"#plovent-preview button:hover{background:rgb(255 255 255/.12);color:#fff}",
	"#plovent-preview :focus-visible{outline:2px solid #8ab4ff;outline-offset:2px}",
].join("");

/**
 * The bar a previewed page shows: "Previewing `flag` = `variant` · Exit",
 * and a button that hides it. A non-modal `<dialog open>` whose hide button
 * submits `method="dialog"`, so it is dismissed without any script, which a
 * page's policy may refuse; Exit is a link to the page with
 * `?__plovent_preview=exit`, which forgets the cookie. Its style runs under
 * the page's nonce where it has one.
 */
export function previewBar(
	preview: { readonly flag: string; readonly variant: string },
	url: string,
	nonce?: string,
): string {
	const exit = withoutPreview(url);
	exit.searchParams.set(PREVIEW_PARAMETER, PREVIEW_EXIT);
	const flag = escaped(preview.flag);
	const variant = escaped(preview.variant);
	return (
		`<dialog open id="plovent-preview" aria-label="Plovent preview">` +
		`<style${nonce ? ` nonce="${escaped(nonce)}"` : ""}>${BAR_STYLE}</style>` +
		`<form method="dialog">` +
		`<span>Previewing <code>${flag}</code> = <code>${variant}</code></span>` +
		`<span aria-hidden="true">·</span>` +
		`<a href="${escaped(exit.pathname + exit.search)}">Exit</a>` +
		`<button type="submit" aria-label="Hide the preview bar">✕</button>` +
		`</form></dialog>`
	);
}

/**
 * The response with the bar at the end of its `<body>`, as it streams. The
 * response unchanged where it is not HTML, or the runtime has no
 * `HTMLRewriter`.
 */
export function withPreviewBar(response: Response, bar: string): Response {
	if (
		typeof HTMLRewriter === "undefined" ||
		!(response.headers.get("content-type") ?? "").includes("text/html")
	) {
		return response;
	}
	return new HTMLRewriter()
		.on("body", {
			element(body) {
				body.append(bar, { html: true });
			},
		})
		.transform(response);
}

/**
 * A previewed page's headers: its own visitor's alone and kept nowhere
 * (`private, no-store`, the CDN's own caching headers dropped), and kept out
 * of search (`X-Robots-Tag: noindex`).
 */
export function previewHeaders(response: Response): Response {
	const own = new Response(response.body, response);
	own.headers.set("cache-control", "private, no-store");
	for (const name of response.headers.keys()) {
		if (/^(?:(?:[a-z0-9]+-)*cdn-cache-control|surrogate-control)$/iu.test(name)) {
			own.headers.delete(name);
		}
	}
	own.headers.delete("etag");
	own.headers.append("x-robots-tag", "noindex");
	return own;
}
