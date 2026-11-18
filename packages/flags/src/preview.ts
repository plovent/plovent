/**
 * Preview links (the internal plan's A5, API.md §5.46): a link that
 * shows one flag's variant on the site's own pages to whoever opens it, a
 * draft experiment's among them, so a person with no account anywhere sees
 * the variant before it is launched. Plovent's own; PostHog's nearest is a
 * toolbar override set in the browser, GrowthBook's its "include drafts".
 *
 * The link is the site's page with `__plovent_preview=<token>` in its query.
 * The token says the project, the flag, the variant and until when, signed
 * by the deployment with HMAC-SHA-256 under the project's preview key:
 * `pv1.<payload>.<signature>`, the payload base64url of
 * `{"p":project,"f":flag,"v":variant,"x":expiry}` (`x` in epoch seconds),
 * the signature base64url over `pv1.` and the payload. It grants nothing but
 * the variant shown on a page: no API reads it, and the site's Worker
 * honours it only for the flag and variant it names, until it lapses.
 *
 * The project's preview key is HKDF-SHA-256 over the deployment's key, the
 * one each project's carry key is derived from (`CookielessStore.carryKey`,
 * `carryKeyFor`), with a label of its own and the project's id: a PRF of the
 * deployment's key, so one project's tells nothing of another's or of the
 * deployment's. The site's own server is given its project's in the local
 * flags feed, as it is given the carry key, through the deployment's `Site`
 * binding or with a token holding `feature_flag:read`, and checks a link
 * there, with no call per page.
 */

/** The query parameter a preview link carries its token in. */
export const PREVIEW_PARAMETER = "__plovent_preview";

/** What a preview link's query says to stop previewing: the site's Worker forgets it and sends the page without. */
export const PREVIEW_EXIT = "exit";

/** How long a link lasts unless asked: an hour. */
export const PREVIEW_DEFAULT_SECONDS = 3600;

/** The longest a link may last: seven days, what an approver's review takes at most. */
export const PREVIEW_MAX_SECONDS = 7 * 24 * 3600;

/** The shortest: a minute. */
export const PREVIEW_MIN_SECONDS = 60;

const PREFIX = "pv1.";

/** HKDF's salt: what keeps these keys apart from any other derived from the deployment's key. */
const LABEL = new TextEncoder().encode("plovent-preview-link-v1");

/** What a preview link shows, as its token says. */
export interface PreviewGrant {
	readonly project: string;
	readonly flag: string;
	readonly variant: string;
	/** Until when, epoch milliseconds. */
	readonly expiresAt: number;
}

/** Why a token shows nothing: not one at all, not signed by this key for this project, or lapsed. */
export type PreviewRefusal = "malformed" | "forged" | "expired";

/** Bytes as WebCrypto's DOM typing takes them: over an `ArrayBuffer`, as every array here is. */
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

/** The project's preview key: 32 bytes of HKDF-SHA-256 over the deployment's key, for the project. */
export async function previewKeyFor(deployment: Uint8Array, project: string): Promise<Uint8Array> {
	const base = await crypto.subtle.importKey("raw", bytes(deployment), "HKDF", false, [
		"deriveBits",
	]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: LABEL, info: new TextEncoder().encode(project) },
		base,
		256,
	);
	return new Uint8Array(bits);
}

/** A project's preview key as the local flags feed gives it: base64url. */
export const encodePreviewKey = (key: Uint8Array): string => base64url(key);

/** A key the local flags feed gave; null for anything that is not 32 bytes of base64url. */
export function decodePreviewKey(text: unknown): Uint8Array | null {
	if (typeof text !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(text)) return null;
	try {
		const key = fromBase64url(text);
		return key.length === 32 ? key : null;
	} catch {
		return null;
	}
}

const hmacKey = (key: Uint8Array, use: "sign" | "verify") =>
	crypto.subtle.importKey("raw", bytes(key), { name: "HMAC", hash: "SHA-256" }, false, [use]);

/** A link's token for `grant`, signed under the project's preview key (`previewKeyFor`). */
export async function mintPreview(key: Uint8Array, grant: PreviewGrant): Promise<string> {
	const payload = base64url(
		new TextEncoder().encode(
			JSON.stringify({
				p: grant.project,
				f: grant.flag,
				v: grant.variant,
				x: Math.floor(grant.expiresAt / 1000),
			}),
		),
	);
	const signed = `${PREFIX}${payload}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("HMAC", await hmacKey(key, "sign"), new TextEncoder().encode(signed)),
	);
	return `${signed}.${base64url(signature)}`;
}

/** The longest token read: far more than any flag key and variant need, short of a cookie's 4 KB. */
const MAX_TOKEN = 2048;

/**
 * What a token shows, where it is one signed under `key` for `project` and
 * has not lapsed by `now` (epoch ms); else why not. A token naming a lapse
 * further off than `PREVIEW_MAX_SECONDS` is refused too, as none is minted
 * so. The signature is checked before anything of the payload is read.
 */
export async function readPreview(
	key: Uint8Array,
	project: string,
	token: string,
	now: number,
): Promise<PreviewGrant | PreviewRefusal> {
	if (token.length > MAX_TOKEN || !token.startsWith(PREFIX)) return "malformed";
	const parts = token.slice(PREFIX.length).split(".");
	const [payload, signature] = parts;
	if (parts.length !== 2 || !payload || !signature) return "malformed";
	if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]{43}$/u.test(signature)) {
		return "malformed";
	}
	let valid = false;
	try {
		valid = await crypto.subtle.verify(
			"HMAC",
			await hmacKey(key, "verify"),
			bytes(fromBase64url(signature)),
			new TextEncoder().encode(`${PREFIX}${payload}`),
		);
	} catch {
		return "malformed";
	}
	if (!valid) return "forged";
	let read: { p?: unknown; f?: unknown; v?: unknown; x?: unknown };
	try {
		read = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as typeof read;
	} catch {
		return "malformed";
	}
	const { p, f, v, x } = read ?? {};
	if (
		typeof p !== "string" ||
		typeof f !== "string" ||
		typeof v !== "string" ||
		f === "" ||
		v === "" ||
		typeof x !== "number" ||
		!Number.isSafeInteger(x)
	) {
		return "malformed";
	}
	// Signed for another project, under a key that happens to be this one's: never.
	if (p !== project) return "forged";

	const expiresAt = x * 1000;
	if (expiresAt <= now) return "expired";
	if (expiresAt > now + PREVIEW_MAX_SECONDS * 1000 + 60_000) return "forged";
	return { project: p, flag: f, variant: v, expiresAt };
}

/**
 * A props editor's session (the internal plan's B7, API.md §5.67): a
 * preview link's kin that a signed-in person's app opens the site's page
 * with, inside a frame of the app's own page. `pe1.<payload>.<signature>`,
 * signed as a preview link is, under the project's preview key, the prefix
 * inside what is signed, so neither kind of token is ever read as the other.
 * The payload is `{"p":project,"u":person,"o":origin,"f":flag,"v":variant,"x":expiry}`,
 * `f` and `v` both null where the page shows whatever it decides.
 *
 * It grants the site's Worker nothing a preview link does not, and three
 * things more, each only for the page it is opened in: being framed by the
 * one origin it names (the deployment's app, which the API alone puts in it,
 * never the caller), the editor's outlines of the page's slots (a script the
 * Worker serves to this session alone), and its cookie kept for a framed
 * page. It names the person it was made for, so whose session it was is
 * said; it carries no credential of theirs, and no write is made with it.
 */
export const EDIT_PREFIX = "pe1.";

/** How long an editor's session lasts unless asked: fifteen minutes. */
export const EDIT_SESSION_DEFAULT_SECONDS = 15 * 60;

/** The longest one may: an hour, the app making another as it reloads the frame. */
export const EDIT_SESSION_MAX_SECONDS = 3600;

/** What an editor's session grants, as its token says. */
export interface EditGrant {
	readonly project: string;
	/** The person it was made for: `oauth:<id>`. */
	readonly person: string;
	/** The one origin that may frame the page: the deployment's app. */
	readonly origin: string;
	/** The flag and variant the page shows, a slot experiment's; both null for the page as decided. */
	readonly flag: string | null;
	readonly variant: string | null;
	/** Until when, epoch milliseconds. */
	readonly expiresAt: number;
}

const LOCAL_ORIGIN =
	/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(?::\d{1,5})?$/u;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u;

/** Whether `text` is an origin an editor may be framed by: `https:`, or `http:` on this machine; nothing after the host. */
export const editorOriginOk = (text: string): boolean =>
	HTTPS_ORIGIN.test(text) || LOCAL_ORIGIN.test(text);

/** Whether a token is an editor's session's, by its prefix alone (unchecked). */
export const isEditToken = (token: string): boolean => token.startsWith(EDIT_PREFIX);

/** A session's token for `grant`, signed under the project's preview key (`previewKeyFor`). */
export async function mintEditSession(key: Uint8Array, grant: EditGrant): Promise<string> {
	if (!editorOriginOk(grant.origin))
		throw new Error("an editor's origin is https:, or http: on this machine");
	if ((grant.flag === null) !== (grant.variant === null)) {
		throw new Error("an editor's session names a flag and its variant, or neither");
	}
	const payload = base64url(
		new TextEncoder().encode(
			JSON.stringify({
				p: grant.project,
				u: grant.person,
				o: grant.origin,
				f: grant.flag,
				v: grant.variant,
				x: Math.floor(grant.expiresAt / 1000),
			}),
		),
	);
	const signed = `${EDIT_PREFIX}${payload}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("HMAC", await hmacKey(key, "sign"), new TextEncoder().encode(signed)),
	);
	return `${signed}.${base64url(signature)}`;
}

/**
 * What an editor's token grants, where it is one signed under `key` for
 * `project`, names a person and an origin an editor may be, and has not
 * lapsed by `now`; else why not. The signature is checked before anything
 * of the payload is read, and a lapse further off than an hour is forged.
 */
export async function readEditSession(
	key: Uint8Array,
	project: string,
	token: string,
	now: number,
): Promise<EditGrant | PreviewRefusal> {
	if (token.length > MAX_TOKEN || !token.startsWith(EDIT_PREFIX)) return "malformed";
	const parts = token.slice(EDIT_PREFIX.length).split(".");
	const [payload, signature] = parts;
	if (parts.length !== 2 || !payload || !signature) return "malformed";
	if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]{43}$/u.test(signature)) {
		return "malformed";
	}
	let valid = false;
	try {
		valid = await crypto.subtle.verify(
			"HMAC",
			await hmacKey(key, "verify"),
			bytes(fromBase64url(signature)),
			new TextEncoder().encode(`${EDIT_PREFIX}${payload}`),
		);
	} catch {
		return "malformed";
	}
	if (!valid) return "forged";
	let read: { p?: unknown; u?: unknown; o?: unknown; f?: unknown; v?: unknown; x?: unknown };
	try {
		read = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as typeof read;
	} catch {
		return "malformed";
	}
	const { p, u, o, f, v, x } = read ?? {};
	const named = (value: unknown) => value === null || (typeof value === "string" && value !== "");
	if (
		typeof p !== "string" ||
		typeof u !== "string" ||
		!u.startsWith("oauth:") ||
		typeof o !== "string" ||
		!editorOriginOk(o) ||
		!named(f) ||
		!named(v) ||
		(f === null) !== (v === null) ||
		typeof x !== "number" ||
		!Number.isSafeInteger(x)
	) {
		return "malformed";
	}
	if (p !== project) return "forged";
	const expiresAt = x * 1000;
	if (expiresAt <= now) return "expired";
	if (expiresAt > now + EDIT_SESSION_MAX_SECONDS * 1000 + 60_000) return "forged";
	return {
		project: p,
		person: u,
		origin: o,
		flag: f as string | null,
		variant: v as string | null,
		expiresAt,
	};
}
