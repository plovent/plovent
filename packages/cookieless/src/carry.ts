/**
 * A cookieless visit carried over when the visitor says yes (API.md §5.46):
 * the day's hash their flags were bucketed by, and the running experiments
 * that held them in their control, sealed by the deployment so that their
 * flags stay where they were. Plovent's own; PostHog has no such thing.
 *
 * The visitor's client keeps it, once they have said yes, and sends it with
 * each `/flags` request (`cookieless_carry`); the site's server reads it from
 * their identity cookie. Sealed — AES-256-GCM under the project's carry key,
 * derived from the deployment's (`CookielessStore.carryKey`, `carryKeyFor`),
 * and bound to the project — so the client never learns the hash, which
 * names that day's cookieless events, and cannot choose its own bucket. The
 * site's own server, trusted through its service binding or a token with
 * `feature_flag:read`, is given its project's key in the local flags feed
 * (API.md §5.46), to answer a page as `/flags` does; never another
 * project's, nor the deployment's. Nothing is kept on the server: the
 * visitor's no, or their reset, forgets it with the rest of what their
 * client kept.
 *
 * Sealed: `c2.` and the base64url of the IV and the ciphertext with its tag.
 */

/** What is carried: the visit's daily hash, and the experiments holding them in their control. */
export interface CarriedVisit {
	/** The daily hash the visit was bucketed by: what the person's rules hash from now on. */
	hash: string;
	/** The running experiments that held them in their control when they said yes, by the id their rule carries. */
	held: number[];
	/**
	 * The variants the visit was shown of the experiments that kept them for
	 * it (`visits`, API.md §5.46), by the id their rule carries: what each
	 * shows the person from now on, while it runs. Absent where none kept any.
	 */
	kept?: Record<string, string>;
}

const PREFIX = "c2.";
const IV_BYTES = 12;

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64url(text: string): Uint8Array {
	const standard = text.replaceAll("-", "+").replaceAll("_", "/");
	const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

const boundTo = (project: string) =>
	new TextEncoder().encode(`plovent-cookieless-carry:${project}`);

async function keyOf(raw: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * The project's carry key: 32 bytes of HKDF-SHA-256 over the deployment's
 * key, for the project. What seals and opens its visits, and all a site's
 * server is given: it opens no other project's, and makes none.
 */
export async function carryKeyFor(deployment: Uint8Array, project: string): Promise<Uint8Array> {
	const base = await crypto.subtle.importKey("raw", deployment, "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new TextEncoder().encode("plovent-cookieless-carry"),
			info: new TextEncoder().encode(project),
		},
		base,
		256,
	);
	return new Uint8Array(bits);
}

/** A project's carry key as the local flags feed gives it: base64url. */
export const encodeCarryKey = (key: Uint8Array): string => base64url(key);

/** A key the local flags feed gave; null for anything that is not 32 bytes of base64url. */
export function decodeCarryKey(text: unknown): Uint8Array | null {
	if (typeof text !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(text)) return null;
	try {
		const key = fromBase64url(text);
		return key.length === 32 ? key : null;
	} catch {
		return null;
	}
}

/** The visit, sealed for the project, under its key (`carryKeyFor`). */
export async function sealCarry(
	key: Uint8Array,
	project: string,
	visit: CarriedVisit,
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const plain = new TextEncoder().encode(
		JSON.stringify({
			h: visit.hash,
			e: visit.held,
			...(visit.kept && Object.keys(visit.kept).length > 0 ? { k: visit.kept } : {}),
		}),
	);
	const sealed = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: boundTo(project) },
			await keyOf(key),
			plain,
		),
	);
	const out = new Uint8Array(IV_BYTES + sealed.length);
	out.set(iv);
	out.set(sealed, IV_BYTES);
	return `${PREFIX}${base64url(out)}`;
}

/** The visit a token carries for the project, under its key (`carryKeyFor`); null for one this key did not seal for it, or anything else. */
export async function openCarry(
	key: Uint8Array,
	project: string,
	token: string,
): Promise<CarriedVisit | null> {
	if (!token.startsWith(PREFIX)) return null;
	try {
		const bytes = fromBase64url(token.slice(PREFIX.length));
		if (bytes.length <= IV_BYTES) return null;
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.slice(0, IV_BYTES), additionalData: boundTo(project) },
			await keyOf(key),
			bytes.slice(IV_BYTES),
		);
		const parsed = JSON.parse(new TextDecoder().decode(plain)) as {
			h?: unknown;
			e?: unknown;
			k?: unknown;
		};
		if (typeof parsed.h !== "string" || parsed.h === "" || !Array.isArray(parsed.e)) return null;
		const held = parsed.e.filter(
			(id): id is number => typeof id === "number" && Number.isSafeInteger(id),
		);
		const kept =
			typeof parsed.k === "object" && parsed.k !== null && !Array.isArray(parsed.k)
				? Object.fromEntries(
						Object.entries(parsed.k).filter(
							(entry): entry is [string, string] => typeof entry[1] === "string",
						),
					)
				: {};
		return { hash: parsed.h, held, ...(Object.keys(kept).length > 0 ? { kept } : {}) };
	} catch {
		return null;
	}
}
