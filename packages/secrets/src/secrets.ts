/**
 * Secrets kept encrypted, as PostHog keeps them in its encrypted fields
 * (`EncryptedJSONStringField`): a destination's secret inputs, a batch
 * export's credentials. Here AES-256-GCM under a key the deployment holds
 * as a Worker secret, `ENCRYPTION_KEY`, 32 random bytes in base64. Each
 * sealing has its own random IV, and is bound to what it belongs to, so a
 * sealed value moved to another function or export does not open.
 *
 * Sealed: `v1.` and the base64url of the IV and the ciphertext with its tag.
 */

const VERSION = "v1.";
const IV_BYTES = 12;

export class SecretKeyError extends Error {
	override name = "SecretKeyError";
}

export interface SecretBox {
	/** A value, as JSON, encrypted for what `boundTo` names. */
	seal<T>(value: T, boundTo: string): Promise<string>;
	/** The value `seal` encrypted for the same; throws where it was not. */
	open<T = Record<string, Record<string, unknown> | null | undefined>>(
		sealed: string,
		boundTo: string,
	): Promise<T>;
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(text: string): Uint8Array {
	const standard = text.replaceAll("-", "+").replaceAll("_", "/");
	const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/** A box for the key, `ENCRYPTION_KEY`'s value: 32 bytes in base64. */
export async function secretBox(keyBase64: string): Promise<SecretBox> {
	let raw: Uint8Array;
	try {
		raw = fromBase64(keyBase64.trim());
	} catch {
		throw new SecretKeyError("ENCRYPTION_KEY is not base64");
	}
	if (raw.length !== 32) throw new SecretKeyError("ENCRYPTION_KEY must be 32 bytes, in base64");
	const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
	const encoder = new TextEncoder();
	return {
		async seal(value, boundTo) {
			const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
			const sealed = await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData: encoder.encode(boundTo) },
				key,
				encoder.encode(JSON.stringify(value)),
			);
			const out = new Uint8Array(IV_BYTES + sealed.byteLength);
			out.set(iv);
			out.set(new Uint8Array(sealed), IV_BYTES);
			return VERSION + base64url(out);
		},
		async open(sealed, boundTo) {
			if (!sealed.startsWith(VERSION)) throw new SecretKeyError("not a sealed value");
			const bytes = fromBase64(sealed.slice(VERSION.length));
			const opened = await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: bytes.slice(0, IV_BYTES), additionalData: encoder.encode(boundTo) },
				key,
				bytes.slice(IV_BYTES),
			);
			return JSON.parse(new TextDecoder().decode(opened));
		},
	};
}
