/**
 * Values the site hands the browser to keep for it, sealed: AES-GCM under a
 * key derived from the site's secret, so a cookie can carry a Cloudflare
 * token without the site storing it anywhere, and comes back unread and
 * unchanged or not at all. Each says when it lapses, inside the seal.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");

function unbase64url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The AES key a secret makes: its SHA-256, so any length of secret will do. */
async function keyOf(secret: string): Promise<CryptoKey> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
	return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** `value`, sealed until `expiresAt` (ms since the epoch). */
export async function seal(value: unknown, secret: string, expiresAt: number): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = encoder.encode(JSON.stringify({ v: value, exp: expiresAt }));
	const sealed = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(secret), plain),
	);
	const out = new Uint8Array(iv.length + sealed.length);
	out.set(iv);
	out.set(sealed, iv.length);
	return base64url(out);
}

/** What `seal` sealed, or null: tampered with, under another secret, lapsed, or not a seal. */
export async function unseal<T>(text: string | undefined, secret: string, now = Date.now()) {
	if (!text) return null;
	try {
		const bytes = unbase64url(text);
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.subarray(0, 12) },
			await keyOf(secret),
			bytes.subarray(12),
		);
		const { v, exp } = JSON.parse(decoder.decode(plain)) as { v: T; exp: number };
		return exp > now ? v : null;
	} catch {
		return null;
	}
}

/** A random string for OAuth's state and PKCE's verifier: 32 bytes, base64url. */
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** PKCE's S256 challenge of a verifier (RFC 7636). */
export async function challengeOf(verifier: string): Promise<string> {
	return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}
