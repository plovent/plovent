/**
 * S3, as a batch export writes to it: Signature Version 4 over `fetch`
 * (`AWS4-HMAC-SHA256`, AWS's own signing process), and the multipart upload
 * PostHog's S3 consumer makes of every file
 * (`products/batch_exports/backend/temporal/destinations/s3_batch_export.py`
 * at `6e7cc9f`, MIT): create, parts in order, complete, or abort on any
 * failure; and a plain put for a manifest. AWS is addressed virtual-hosted
 * (`bucket.s3.region.amazonaws.com`); an S3-compatible endpoint, Cloudflare
 * R2's included, by path unless virtual-hosted addressing is asked for.
 */

export interface S3Target {
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** An S3-compatible service's endpoint; none for AWS. */
	endpointUrl?: string | null;
	virtualHosted?: boolean;
}

/** The error codes botocore retries, as transient or throttling (`botocore/retries/standard.py`). */
const RETRIED_CODES = new Set([
	"RequestTimeout",
	"RequestTimeoutException",
	"PriorRequestNotComplete",
	"InternalError",
	"ServiceUnavailable",
	"SlowDown",
	"Throttling",
	"ThrottlingException",
	"ThrottledException",
	"RequestThrottled",
	"RequestThrottledException",
	"TooManyRequestsException",
	"RequestLimitExceeded",
	"BandwidthLimitExceeded",
]);

/**
 * S3's refusal, as botocore raises it: a `ClientError`, "An error occurred
 * (NoSuchBucket) when calling the PutObject operation: …". Retryable where
 * botocore would retry it: S3 busy, throttling or failing.
 */
export class S3Error extends Error {
	override name = "ClientError";
	readonly status: number;
	readonly code: string | null;
	constructor(status: number, code: string | null, operation: string, message: string) {
		super(
			`An error occurred (${code ?? status}) when calling the ${operation} operation: ${message}`,
		);
		this.status = status;
		this.code = code;
	}

	get retryable(): boolean {
		return (
			this.status >= 500 ||
			this.status === 429 ||
			(this.code !== null && RETRIED_CODES.has(this.code))
		);
	}
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function sha256Hex(data: string | Uint8Array): Promise<string> {
	return hex(
		await crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data),
	);
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
	const imported = await crypto.subtle.importKey(
		"raw",
		key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return crypto.subtle.sign("HMAC", imported, encoder.encode(data));
}

/** RFC 3986 percent-encoding, as SigV4 wants it: unreserved characters only, `/` kept in a path. */
function uriEncode(text: string, keepSlash: boolean): string {
	let out = "";
	for (const byte of encoder.encode(text)) {
		const char = String.fromCharCode(byte);
		if (/[A-Za-z0-9\-._~]/.test(char) || (keepSlash && char === "/")) out += char;
		else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

export interface SignInput {
	method: string;
	url: URL;
	headers: Record<string, string>;
	/** The body's SHA-256, hex, or `UNSIGNED-PAYLOAD`. */
	payloadHash: string;
	region: string;
	service?: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Epoch ms. */
	now: number;
}

/** The request's headers, signed: `x-amz-date`, `x-amz-content-sha256` and `Authorization` added. */
export async function signV4(input: SignInput): Promise<Record<string, string>> {
	const service = input.service ?? "s3";
	const amzDate = new Date(input.now)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}/, "");
	const date = amzDate.slice(0, 8);
	const headers: Record<string, string> = {
		...input.headers,
		host: input.url.host,
		"x-amz-date": amzDate,
		"x-amz-content-sha256": input.payloadHash,
	};
	const canonicalHeaders = Object.entries(headers)
		.map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const signedHeaders = canonicalHeaders.map(([name]) => name).join(";");
	const query = [...input.url.searchParams]
		.map(([key, value]) => [uriEncode(key, false), uriEncode(value, false)] as const)
		.sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
		.map(([key, value]) => `${key}=${value}`)
		.join("&");
	const canonicalRequest = [
		input.method,
		uriEncode(decodeURIComponent(input.url.pathname), true),
		query,
		canonicalHeaders.map(([name, value]) => `${name}:${value}\n`).join(""),
		signedHeaders,
		input.payloadHash,
	].join("\n");
	const scope = `${date}/${input.region}/${service}/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
	const kDate = await hmac(encoder.encode(`AWS4${input.secretAccessKey}`), date);
	const kRegion = await hmac(kDate, input.region);
	const kService = await hmac(kRegion, service);
	const kSigning = await hmac(kService, "aws4_request");
	const signature = hex(await hmac(kSigning, toSign));
	return {
		...headers,
		authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
	};
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** An object's URL: virtual-hosted on AWS, by path on an endpoint unless asked otherwise. */
export function objectUrl(target: S3Target, key: string): URL {
	const path = key
		.split("/")
		.map((part) => uriEncode(part, false))
		.join("/");
	if (!target.endpointUrl)
		return new URL(`https://${target.bucket}.s3.${target.region}.amazonaws.com/${path}`);
	const endpoint = new URL(target.endpointUrl);
	if (target.virtualHosted)
		return new URL(`${endpoint.protocol}//${target.bucket}.${endpoint.host}/${path}`);
	const base = endpoint.pathname.replace(/\/+$/, "");
	return new URL(
		`${endpoint.protocol}//${endpoint.host}${base}/${uriEncode(target.bucket, false)}/${path}`,
	);
}

/** An S3 error answer's code and message, from its XML. */
async function failure(response: Response, operation: string): Promise<S3Error> {
	const text = await response.text().catch(() => "");
	const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? null;
	const message =
		/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? (text.slice(0, 200) || response.statusText);
	return new S3Error(response.status, code, operation, message);
}

const xmlEscape = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export class S3Client {
	readonly target: S3Target;
	private readonly fetch: Fetch;
	private readonly now: () => number;

	constructor(target: S3Target, fetch: Fetch, now: () => number = Date.now) {
		this.target = target;
		this.fetch = fetch;
		this.now = now;
	}

	private async send(
		operation: string,
		method: string,
		url: URL,
		body: Uint8Array | string | null,
		headers: Record<string, string> = {},
	): Promise<Response> {
		const bytes =
			body === null ? new Uint8Array() : typeof body === "string" ? encoder.encode(body) : body;
		const signed = await signV4({
			method,
			url,
			headers,
			payloadHash: await sha256Hex(bytes),
			region: this.target.region,
			accessKeyId: this.target.accessKeyId,
			secretAccessKey: this.target.secretAccessKey,
			now: this.now(),
		});
		const { host: _host, ...sent } = signed;
		const response = await this.fetch(url.toString(), {
			method,
			headers: sent,
			...(body === null ? {} : { body: bytes }),
		});
		if (!response.ok) throw await failure(response, operation);
		return response;
	}

	/** Starts a multipart upload, with server-side encryption where asked; its upload id. */
	async createMultipartUpload(
		key: string,
		options: { encryption?: string | null; kmsKeyId?: string | null; contentType?: string } = {},
	): Promise<string> {
		const url = objectUrl(this.target, key);
		url.search = "uploads=";
		const headers: Record<string, string> = {};
		if (options.contentType) headers["content-type"] = options.contentType;
		if (options.encryption) headers["x-amz-server-side-encryption"] = options.encryption;
		if (options.kmsKeyId) headers["x-amz-server-side-encryption-aws-kms-key-id"] = options.kmsKeyId;
		const response = await this.send("CreateMultipartUpload", "POST", url, null, headers);
		const id = /<UploadId>([^<]*)<\/UploadId>/.exec(await response.text())?.[1];
		if (!id)
			throw new S3Error(
				response.status,
				null,
				"CreateMultipartUpload",
				"the answer has no UploadId",
			);
		return id;
	}

	/** A part; its ETag. */
	async uploadPart(
		key: string,
		uploadId: string,
		partNumber: number,
		body: Uint8Array,
	): Promise<string> {
		const url = objectUrl(this.target, key);
		url.search = `partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`;
		const response = await this.send("UploadPart", "PUT", url, body);
		const etag = response.headers.get("etag");
		if (!etag)
			throw new S3Error(
				response.status,
				null,
				"UploadPart",
				`the answer to part ${partNumber} has no ETag`,
			);
		return etag;
	}

	async completeMultipartUpload(
		key: string,
		uploadId: string,
		etags: readonly string[],
	): Promise<void> {
		const url = objectUrl(this.target, key);
		url.search = `uploadId=${encodeURIComponent(uploadId)}`;
		const parts = etags
			.map(
				(etag, index) =>
					`<Part><PartNumber>${index + 1}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`,
			)
			.join("");
		const response = await this.send(
			"CompleteMultipartUpload",
			"POST",
			url,
			`<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
			{
				"content-type": "application/xml",
			},
		);
		// S3 can answer 200 with an error in the body.
		const text = await response.text();
		if (text.includes("<Error>")) {
			const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? null;
			throw new S3Error(
				200,
				code,
				"CompleteMultipartUpload",
				/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? "",
			);
		}
	}

	/** Best effort: an upload that failed, abandoned. */
	async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
		const url = objectUrl(this.target, key);
		url.search = `uploadId=${encodeURIComponent(uploadId)}`;
		await this.send("AbortMultipartUpload", "DELETE", url, null).catch(() => undefined);
	}

	async putObject(key: string, body: Uint8Array | string, contentType: string): Promise<void> {
		await this.send("PutObject", "PUT", objectUrl(this.target, key), body, {
			"content-type": contentType,
		});
	}
}
