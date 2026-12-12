/**
 * What a site's own server says to the deployment in its own name, over the
 * internet, beside the visitors' capture it passes on (API.md §5.46): a page
 * it served (`/posthog/served`), a form's submission it checked
 * (`/posthog/form`) and a campaign link followed on its own address
 * (`/posthog/link`, §5.71). The proxy secret alone does not vouch for any: a
 * generic proxy (Next.js, Netlify, nginx) holds the same secret and passes
 * every `/_p/*` a visitor sends on to `/posthog/*` with it, so a visitor's
 * own request to one of these paths would arrive with the secret too. So
 * `@plovent/worker` signs each such body with a key derived from the secret
 * (`siteSignature`), which no proxy computes and no visitor can, and the
 * deployment takes one from the internet only with that signature
 * (`siteSigned`). Through the `Site` binding nothing is signed: only a Worker
 * on the deployment's account holds it, and a visitor's request through it is
 * marked theirs.
 */

/** The header a site's server signs its own requests' bodies in: base64url HMAC-SHA256. */
export const SITE_SIGNATURE_HEADER = "x-plovent-site-signature";

/** Where a site's server asks where a campaign link followed on its own address lands (API.md §5.71). */
export const LINK_INTAKE_PATH = "/posthog/link";

/** The paths the deployment takes from the internet only signed: a page served, a form's submission, a link followed. */
export const SITE_SIGNED_PATHS: readonly string[] = [
	"/posthog/served",
	"/posthog/form",
	LINK_INTAKE_PATH,
];

/** The most of a signed body the deployment reads: a form's submission is the longest, 256 KiB. */
export const SITE_SIGNED_MAX_BYTES = 256 * 1024;

const encoder = new TextEncoder();

/** What the secret's key is derived for, so the secret itself never signs anything a proxy forwards. */
const LABEL = "plovent site request v1";

const keys = new Map<string, Promise<CryptoKey>>();

/** The signing key a proxy secret derives: HMAC-SHA256 of the label under the secret, itself an HMAC key. */
function keyOf(secret: string): Promise<CryptoKey> {
	let key = keys.get(secret);
	if (!key) {
		key = (async () => {
			const root = await crypto.subtle.importKey(
				"raw",
				encoder.encode(secret),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const derived = await crypto.subtle.sign("HMAC", root, encoder.encode(LABEL));
			return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, [
				"sign",
				"verify",
			]);
		})();
		// A handful of secrets an isolate: a site's own, rotated now and then.
		if (keys.size >= 16) keys.clear();
		keys.set(secret, key);
	}
	return key;
}

/** What is signed: the path, so a page served's signature is no form's, and the body as sent. */
const signed = (path: string, body: string) => encoder.encode(`${path}\n${body}`);

const base64url = (bytes: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");

function fromBase64url(text: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]{43}$/u.test(text)) return null;
	try {
		return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
			char.charCodeAt(0),
		);
	} catch {
		return null;
	}
}

/** A body's signature, as `@plovent/worker` sends it in `SITE_SIGNATURE_HEADER`. */
export async function siteSignature(secret: string, path: string, body: string): Promise<string> {
	return base64url(await crypto.subtle.sign("HMAC", await keyOf(secret), signed(path, body)));
}

/** Whether `given` signs `body` for `path` under the key `secret` derives; compared in constant time. */
export async function siteSigned(
	secret: string,
	path: string,
	body: string,
	given: string | null,
): Promise<boolean> {
	const bytes = given === null ? null : fromBase64url(given.trim());
	if (!bytes) return false;
	return crypto.subtle.verify("HMAC", await keyOf(secret), bytes, signed(path, body));
}
