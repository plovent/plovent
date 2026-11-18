/**
 * A landing page's preview link (the internal plan's F1, API.md
 * §5.68): the site's own landing route, showing a version of a page entry no
 * visitor is shown yet, to whoever opens it — an approver with no account
 * anywhere, the app's page editor in its frame.
 *
 * The link is the page's own URL with `__plovent_page=<token>` in its query.
 * The token says the project, the page's slug, the content hash of the
 * version shown and until when, signed with HMAC-SHA-256 under the
 * project's preview key, as a slot's preview link is (`preview.ts`):
 * `pg1.<payload>.<signature>`, the payload base64url of
 * `{"p":project,"s":slug,"h":hash,"x":expiry}`, the signature over `pg1.`
 * and the payload, so a slot's link is never read as a page's nor one as
 * it. It grants one thing: that version, on that slug's page, until it
 * lapses. The site's Worker checks it with the key the local flags feed
 * gives it; the page it shows is out of search and kept by no cache.
 */

/** The query parameter a page's preview link carries its token in. */
export const PAGE_PREVIEW_PARAMETER = "__plovent_page";

/** A page's preview token's prefix. */
export const PAGE_PREVIEW_PREFIX = "pg1.";

/** How long a page's preview link lasts unless asked: an hour. */
export const PAGE_PREVIEW_DEFAULT_SECONDS = 3600;

/** The longest it may last: seven days, an approver's review at most, as a slot's link. */
export const PAGE_PREVIEW_MAX_SECONDS = 7 * 24 * 3600;

/** What a page's preview link shows. */
export interface PagePreviewGrant {
	readonly project: string;
	readonly slug: string;
	/** The content hash of the version shown. */
	readonly hash: string;
	/** Until when, epoch milliseconds. */
	readonly expiresAt: number;
}

/** Why a token shows nothing. */
export type PagePreviewRefusal = "malformed" | "forged" | "expired";

const bytes = (array: Uint8Array): Uint8Array<ArrayBuffer> => array as Uint8Array<ArrayBuffer>;

function base64url(data: Uint8Array): string {
	let binary = "";
	for (const byte of data) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64url(text: string): Uint8Array {
	const standard = text.replaceAll("-", "+").replaceAll("_", "/");
	const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

const hmacKey = (key: Uint8Array, use: "sign" | "verify") =>
	crypto.subtle.importKey("raw", bytes(key), { name: "HMAC", hash: "SHA-256" }, false, [use]);

/** Whether a token is a page's preview's, by its prefix. */
export const isPagePreview = (token: string): boolean => token.startsWith(PAGE_PREVIEW_PREFIX);

/** A page's preview token for `grant`, signed under the project's preview key (`previewKeyFor`). */
export async function mintPagePreview(key: Uint8Array, grant: PagePreviewGrant): Promise<string> {
	const payload = base64url(
		new TextEncoder().encode(
			JSON.stringify({
				p: grant.project,
				s: grant.slug,
				h: grant.hash,
				x: Math.floor(grant.expiresAt / 1000),
			}),
		),
	);
	const signed = `${PAGE_PREVIEW_PREFIX}${payload}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("HMAC", await hmacKey(key, "sign"), new TextEncoder().encode(signed)),
	);
	return `${signed}.${base64url(signature)}`;
}

const MAX_TOKEN = 2048;

/**
 * What a token shows, where it is a page's, signed under `key` for
 * `project`, and has not lapsed by `now`; else why not. The signature is
 * checked before anything of the payload is read; a lapse further off than
 * `PAGE_PREVIEW_MAX_SECONDS` is refused, as none is minted so.
 */
export async function readPagePreview(
	key: Uint8Array,
	project: string,
	token: string,
	now: number,
): Promise<PagePreviewGrant | PagePreviewRefusal> {
	if (token.length > MAX_TOKEN || !token.startsWith(PAGE_PREVIEW_PREFIX)) return "malformed";
	const parts = token.slice(PAGE_PREVIEW_PREFIX.length).split(".");
	const [payload, signature] = parts;
	if (parts.length !== 2 || !payload || !signature) return "malformed";
	if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]{43}$/u.test(signature)) {
		return "malformed";
	}
	let mac: Uint8Array;
	try {
		mac = fromBase64url(signature);
	} catch {
		return "malformed";
	}
	const valid = await crypto.subtle.verify(
		"HMAC",
		await hmacKey(key, "verify"),
		bytes(mac),
		new TextEncoder().encode(`${PAGE_PREVIEW_PREFIX}${payload}`),
	);
	if (!valid) return "forged";
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
	} catch {
		return "malformed";
	}
	const { p, s, h, x } = (body ?? {}) as Record<string, unknown>;
	if (
		typeof p !== "string" ||
		typeof s !== "string" ||
		typeof h !== "string" ||
		!/^[0-9a-f]{64}$/u.test(h) ||
		typeof x !== "number" ||
		!Number.isSafeInteger(x)
	) {
		return "malformed";
	}
	if (p !== project) return "forged";
	const expiresAt = x * 1000;
	if (expiresAt <= now) return "expired";
	if (expiresAt > now + PAGE_PREVIEW_MAX_SECONDS * 1000 + 60_000) return "forged";
	return { project: p, slug: s, hash: h, expiresAt };
}
