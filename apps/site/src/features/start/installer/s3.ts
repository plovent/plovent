/**
 * R2's S3 API, for what Cloudflare's own can't do, or does one object a call:
 * abort an upload a sink left half done, which no listing of objects shows
 * but which keeps a bucket from being deleted; and delete a bucket's objects
 * up to a thousand a call (`DeleteObjects`), where Cloudflare's API takes a
 * call each and its rate limit with them. Signed (AWS Signature Version 4)
 * with the S3 credentials of an API token: its id, and the SHA-256 of its
 * value.
 */

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const sha256 = async (text: string) =>
	hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

const hmac = async (key: ArrayBuffer | Uint8Array<ArrayBuffer>, text: string) =>
	crypto.subtle.sign(
		"HMAC",
		await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
		encoder.encode(text),
	);

/** RFC 3986, as S3 signs: everything but unreserved characters escaped. */
const escape = (text: string) =>
	encodeURIComponent(text).replace(
		/[!'()*]/gu,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);

export interface S3 {
	accessKeyId: string;
	secretAccessKey: string;
}

/** An API token's S3 credentials. */
export const s3Of = async (token: { id: string; value: string }): Promise<S3> => ({
	accessKeyId: token.id,
	secretAccessKey: await sha256(token.value),
});

/**
 * A signed call to an account's R2 over S3: `key` within `bucket` (none for
 * the bucket itself), with `query`. With a `body`, XML: its SHA-256 is signed
 * and its MD5 sent as `Content-MD5`, signed too, which S3 requires of a
 * multi-object delete and asks of nothing it is harmless to.
 */
export async function s3Call(
	credentials: S3,
	account: string,
	method: "POST" | "DELETE",
	bucket: string,
	key: string,
	query: Record<string, string>,
	fetcher: typeof fetch = fetch,
	body?: string,
) {
	const host = `${account}.r2.cloudflarestorage.com`;
	const path = `/${escape(bucket)}${key === "" ? "" : `/${key.split("/").map(escape).join("/")}`}`;
	const search = Object.entries(query)
		.map(([name, value]) => `${escape(name)}=${escape(value)}`)
		.sort()
		.join("&");
	const date = new Date().toISOString().replaceAll(/[-:]|\.\d{3}/gu, "");
	const day = date.slice(0, 8);
	const scope = `${day}/auto/s3/aws4_request`;
	const payload = body === undefined ? "UNSIGNED-PAYLOAD" : await sha256(body);
	// Signed headers, in the order SigV4 signs them: by name.
	const headers: Record<string, string> = {
		...(body === undefined ? {} : { "content-md5": md5Base64(encoder.encode(body)) }),
		host,
		"x-amz-content-sha256": payload,
		"x-amz-date": date,
	};
	const signed = Object.keys(headers).join(";");
	const request = [
		method,
		path,
		search,
		...Object.entries(headers).map(([name, value]) => `${name}:${value}`),
		"",
		signed,
		payload,
	].join("\n");
	const toSign = ["AWS4-HMAC-SHA256", date, scope, await sha256(request)].join("\n");
	let signing = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), day);
	for (const part of ["auto", "s3", "aws4_request"]) signing = await hmac(signing, part);
	const signature = hex(await hmac(signing, toSign));
	const { host: _host, ...sent } = headers;
	return fetcher(`https://${host}${path}${search ? `?${search}` : ""}`, {
		method,
		headers: {
			...sent,
			...(body === undefined ? {} : { "content-type": "application/xml" }),
			Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
		},
		...(body === undefined ? {} : { body }),
	});
}

// ---------------------------------------------------------------------------
// MD5, for `Content-MD5`: Workers' `crypto.subtle` has it, Node's, which the
// tests run in, does not, so it is written out (RFC 1321). Never for a secret.

const MD5_SHIFTS = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
	20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
	10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
/** `floor(abs(sin(i + 1)) × 2³²)`, each round's constant. */
const MD5_SINES = Array.from(
	{ length: 64 },
	(_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);

/** The MD5 of bytes, in base64, as `Content-MD5` carries it. */
export function md5Base64(data: Uint8Array): string {
	// The message, a 1 bit, zeros, and its length in bits as 64 bits little-endian.
	const blocks = Math.ceil((data.length + 9) / 64);
	const padded = new Uint8Array(blocks * 64);
	padded.set(data);
	padded[data.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, (data.length * 8) >>> 0, true);
	view.setUint32(padded.length - 4, Math.floor(data.length / 0x2000_0000), true);
	const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
	for (let block = 0; block < blocks; block++) {
		let [a, b, c, d] = state as [number, number, number, number];
		for (let i = 0; i < 64; i++) {
			let f: number;
			let g: number;
			if (i < 16) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (i < 48) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			const word = view.getUint32(block * 64 + g * 4, true);
			const sum = (a + f + (MD5_SINES[i] as number) + word) | 0;
			const shift = MD5_SHIFTS[i] as number;
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
		}
		state[0] = ((state[0] as number) + a) | 0;
		state[1] = ((state[1] as number) + b) | 0;
		state[2] = ((state[2] as number) + c) | 0;
		state[3] = ((state[3] as number) + d) | 0;
	}
	const digest = new Uint8Array(16);
	const out = new DataView(digest.buffer);
	for (const [i, word] of state.entries()) out.setUint32(i * 4, word >>> 0, true);
	return btoa(String.fromCharCode(...digest));
}

// ---------------------------------------------------------------------------
// DeleteObjects: up to a thousand of a bucket's objects a call.

/** The most keys one `DeleteObjects` names: S3's own limit. */
export const DELETED_A_CALL = 1000;

/**
 * Whether a key can be named in a `DeleteObjects` body: XML 1.0 can't carry
 * most control characters, U+FFFE, U+FFFF or half a surrogate pair, even
 * escaped.
 */
export function sayable(key: string): boolean {
	for (let i = 0; i < key.length; i++) {
		const unit = key.charCodeAt(i);
		if (unit < 0x20 && unit !== 0x9 && unit !== 0xa && unit !== 0xd) return false;
		if (unit === 0xfffe || unit === 0xffff) return false;
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = key.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
	}
	return true;
}

const xmlEscape = (text: string) =>
	text.replace(/[&<>"'\t\n\r]/gu, (char) =>
		char === "&"
			? "&amp;"
			: char === "<"
				? "&lt;"
				: char === ">"
					? "&gt;"
					: char === '"'
						? "&quot;"
						: char === "'"
							? "&apos;"
							: `&#${char.charCodeAt(0)};`,
	);

const xmlUnescape = (text: string) =>
	text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/gu, (_, name: string) =>
		name === "amp"
			? "&"
			: name === "lt"
				? "<"
				: name === "gt"
					? ">"
					: name === "quot"
						? '"'
						: name === "apos"
							? "'"
							: String.fromCodePoint(
									name.startsWith("#x")
										? Number.parseInt(name.slice(2), 16)
										: Number.parseInt(name.slice(1), 10),
								),
	);

const inside = (xml: string, tag: string) =>
	xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u"))?.[1];

/**
 * What a `DeleteObjects` came to: answered, with the keys it said it could
 * not delete and why (a key that was not there is deleted, as S3 says it);
 * or not, with the status and S3's error code, where it gave one.
 */
export type DeletedObjects =
	| { ok: true; failed: { key: string; code: string }[] }
	| { ok: false; status: number; code: string | null };

/**
 * Deletes up to `DELETED_A_CALL` of a bucket's objects in one call
 * (`POST /<bucket>?delete`), each key sayable in XML. As S3 documents it: the
 * keys in a `Delete` document, the answer 200 with a `DeleteResult` naming
 * each key deleted or, as an `Error`, not; a 200 whose document is anything
 * else is S3 refusing the request, and read as not answered.
 */
export async function deleteObjects(
	credentials: S3,
	account: string,
	bucket: string,
	keys: readonly string[],
	fetcher: typeof fetch = fetch,
): Promise<DeletedObjects> {
	if (keys.length === 0) return { ok: true, failed: [] };
	if (keys.length > DELETED_A_CALL) throw new Error("DeleteObjects names a thousand keys at most");
	const body = `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${keys
		.map((key) => `<Object><Key>${xmlEscape(key)}</Key></Object>`)
		.join("")}</Delete>`;
	const response = await s3Call(
		credentials,
		account,
		"POST",
		bucket,
		"",
		{ delete: "" },
		fetcher,
		body,
	);
	const xml = await response.text().catch(() => "");
	if (!response.ok || !/<DeleteResult[\s>/]/u.test(xml))
		return {
			ok: false,
			status: response.status,
			code: xmlUnescape(inside(xml, "Code") ?? "") || null,
		};
	const failed: { key: string; code: string }[] = [];
	for (const [, error = ""] of xml.matchAll(/<Error>([\s\S]*?)<\/Error>/gu)) {
		const key = inside(error, "Key");
		if (key !== undefined)
			failed.push({ key: xmlUnescape(key), code: xmlUnescape(inside(error, "Code") ?? "") });
	}
	return { ok: true, failed };
}
