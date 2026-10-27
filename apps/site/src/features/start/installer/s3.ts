/**
 * R2's S3 API, for what Cloudflare's own can't do: abort an upload a sink left
 * half done, which no listing of objects shows but which keeps a bucket from
 * being deleted. Signed (AWS Signature Version 4) with the S3 credentials of
 * an API token: its id, and the SHA-256 of its value.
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

/** A signed call to an account's R2 over S3: `key` within `bucket`, with `query`. */
export async function s3Call(
	credentials: S3,
	account: string,
	method: "POST" | "DELETE",
	bucket: string,
	key: string,
	query: Record<string, string>,
	fetcher: typeof fetch = fetch,
) {
	const host = `${account}.r2.cloudflarestorage.com`;
	const path = `/${escape(bucket)}/${key.split("/").map(escape).join("/")}`;
	const search = Object.entries(query)
		.map(([name, value]) => `${escape(name)}=${escape(value)}`)
		.sort()
		.join("&");
	const date = new Date().toISOString().replaceAll(/[-:]|\.\d{3}/gu, "");
	const day = date.slice(0, 8);
	const scope = `${day}/auto/s3/aws4_request`;
	const headers = { host, "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": date };
	const signed = Object.keys(headers).join(";");
	const request = [
		method,
		path,
		search,
		...Object.entries(headers).map(([name, value]) => `${name}:${value}`),
		"",
		signed,
		"UNSIGNED-PAYLOAD",
	].join("\n");
	const toSign = ["AWS4-HMAC-SHA256", date, scope, await sha256(request)].join("\n");
	let signing = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), day);
	for (const part of ["auto", "s3", "aws4_request"]) signing = await hmac(signing, part);
	const signature = hex(await hmac(signing, toSign));
	return fetcher(`https://${host}${path}${search ? `?${search}` : ""}`, {
		method,
		headers: {
			"x-amz-content-sha256": "UNSIGNED-PAYLOAD",
			"x-amz-date": date,
			Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
		},
	});
}
