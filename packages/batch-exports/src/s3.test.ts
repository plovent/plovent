/**
 * Signature Version 4 against AWS's own worked examples ("Signature
 * Calculations for the Authorization Header: Transferring Payload in a
 * Single Chunk", Amazon S3's API reference), and the multipart upload
 * against a stand-in S3 that checks every signature it is sent.
 */

import { describe, expect, it } from "vitest";
import { objectUrl, S3Client, S3Error, signV4 } from "./s3.ts";

const EXAMPLE = {
	region: "us-east-1",
	accessKeyId: "AKIAIOSFODNN7EXAMPLE",
	secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
	now: Date.UTC(2013, 4, 24),
};
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const signature = (headers: Record<string, string>) =>
	/Signature=([0-9a-f]+)/.exec(headers.authorization ?? "")?.[1];

describe("SigV4, AWS's examples", () => {
	it("GET Object", async () => {
		const headers = await signV4({
			...EXAMPLE,
			method: "GET",
			url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
			headers: { range: "bytes=0-9" },
			payloadHash: EMPTY,
		});
		expect(headers.authorization).toContain(
			"Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request",
		);
		expect(headers.authorization).toContain(
			"SignedHeaders=host;range;x-amz-content-sha256;x-amz-date",
		);
		expect(signature(headers)).toBe(
			"f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
		);
	});

	it("PUT Object", async () => {
		const headers = await signV4({
			...EXAMPLE,
			method: "PUT",
			url: new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),
			headers: {
				date: "Fri, 24 May 2013 00:00:00 GMT",
				"x-amz-storage-class": "REDUCED_REDUNDANCY",
			},
			payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
		});
		expect(signature(headers)).toBe(
			"98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
		);
	});

	it("GET Bucket Lifecycle", async () => {
		const headers = await signV4({
			...EXAMPLE,
			method: "GET",
			url: new URL("https://examplebucket.s3.amazonaws.com/?lifecycle"),
			headers: {},
			payloadHash: EMPTY,
		});
		expect(signature(headers)).toBe(
			"fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
		);
	});

	it("Get Bucket (List Objects)", async () => {
		const headers = await signV4({
			...EXAMPLE,
			method: "GET",
			url: new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
			headers: {},
			payloadHash: EMPTY,
		});
		expect(signature(headers)).toBe(
			"34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
		);
	});
});

describe("addressing", () => {
	const target = { bucket: "exports", region: "auto", accessKeyId: "k", secretAccessKey: "s" };
	it("is virtual-hosted on AWS, by path on an endpoint unless asked", () => {
		expect(objectUrl({ ...target, region: "eu-west-1" }, "a b/c.jsonl").toString()).toBe(
			"https://exports.s3.eu-west-1.amazonaws.com/a%20b/c.jsonl",
		);
		expect(
			objectUrl(
				{ ...target, endpointUrl: "https://acct.r2.cloudflarestorage.com" },
				"x/2023-01-01 00:00:00.jsonl",
			).toString(),
		).toBe("https://acct.r2.cloudflarestorage.com/exports/x/2023-01-01%2000%3A00%3A00.jsonl");
		expect(
			objectUrl(
				{ ...target, endpointUrl: "https://storage.example", virtualHosted: true },
				"k",
			).toString(),
		).toBe("https://exports.storage.example/k");
	});
});

describe("a multipart upload", () => {
	/** A stand-in S3: it signs each request again and compares, then answers as S3 does. */
	function fakeS3() {
		const objects = new Map<string, Uint8Array>();
		const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
		const calls: string[] = [];
		const fetch = async (url: string, init: RequestInit) => {
			const parsed = new URL(url);
			const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>));
			const { authorization, ...rest } = headers;
			const resigned = await signV4({
				method: init.method ?? "GET",
				url: parsed,
				headers: Object.fromEntries(
					Object.entries(rest).filter(
						([name]) => name !== "x-amz-date" && name !== "x-amz-content-sha256",
					),
				),
				payloadHash: rest["x-amz-content-sha256"] as string,
				region: "auto",
				accessKeyId: "key",
				secretAccessKey: "secret",
				now: Date.UTC(2024, 0, 1),
			});
			if (resigned.authorization !== authorization)
				return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
			const key = decodeURIComponent(parsed.pathname.replace(/^\/exports\//, ""));
			const body = init.body ? new Uint8Array(init.body as Uint8Array) : new Uint8Array();
			calls.push(`${init.method} ${parsed.search}`);
			if (init.method === "POST" && parsed.searchParams.has("uploads")) {
				const id = `upload-${uploads.size + 1}`;
				uploads.set(id, { key, parts: new Map() });
				return new Response(
					`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
				);
			}
			const uploadId = parsed.searchParams.get("uploadId");
			if (init.method === "PUT" && uploadId) {
				uploads.get(uploadId)?.parts.set(Number(parsed.searchParams.get("partNumber")), body);
				return new Response(null, {
					headers: { etag: `"etag-${parsed.searchParams.get("partNumber")}"` },
				});
			}
			if (init.method === "POST" && uploadId) {
				const upload = uploads.get(uploadId);
				if (!upload)
					return new Response("<Error><Code>NoSuchUpload</Code><Message>gone</Message></Error>", {
						status: 404,
					});
				const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
				const joined = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
				let at = 0;
				for (const part of parts) {
					joined.set(part, at);
					at += part.length;
				}
				objects.set(upload.key, joined);
				uploads.delete(uploadId);
				return new Response("<CompleteMultipartUploadResult/>");
			}
			if (init.method === "DELETE" && uploadId) {
				uploads.delete(uploadId);
				return new Response(null, { status: 204 });
			}
			if (init.method === "PUT") {
				objects.set(key, body);
				return new Response(null);
			}
			return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
		};
		return { objects, uploads, calls, fetch };
	}

	const target = {
		bucket: "exports",
		region: "auto",
		accessKeyId: "key",
		secretAccessKey: "secret",
		endpointUrl: "https://acct.r2.cloudflarestorage.com",
	};

	it("creates, uploads the parts in order, and completes", async () => {
		const s3 = fakeS3();
		const client = new S3Client(target, s3.fetch, () => Date.UTC(2024, 0, 1));
		const id = await client.createMultipartUpload("events/a.jsonl");
		const encoder = new TextEncoder();
		const etags = [
			await client.uploadPart("events/a.jsonl", id, 1, encoder.encode("one\n")),
			await client.uploadPart("events/a.jsonl", id, 2, encoder.encode("two\n")),
		];
		await client.completeMultipartUpload("events/a.jsonl", id, etags);
		expect(new TextDecoder().decode(s3.objects.get("events/a.jsonl"))).toBe("one\ntwo\n");
		await client.putObject("events/manifest.json", '{"files":[]}', "application/json");
		expect(s3.objects.has("events/manifest.json")).toBe(true);
	});

	it("says what S3 refused", async () => {
		const s3 = fakeS3();
		const client = new S3Client({ ...target, secretAccessKey: "wrong" }, s3.fetch, () =>
			Date.UTC(2024, 0, 1),
		);
		const refused = await client.createMultipartUpload("k").catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(S3Error);
		expect(refused).toMatchObject({
			name: "ClientError",
			status: 403,
			code: "SignatureDoesNotMatch",
			retryable: false,
		});
		expect((refused as Error).message).toMatch(
			/^An error occurred \(SignatureDoesNotMatch\) when calling the CreateMultipartUpload operation: /,
		);
	});

	it("leaves to retry what botocore retries: S3 busy, throttling or failing", () => {
		expect(
			new S3Error(503, "SlowDown", "PutObject", "Please reduce your request rate.").retryable,
		).toBe(true);
		expect(
			new S3Error(500, "InternalError", "UploadPart", "We encountered an internal error.")
				.retryable,
		).toBe(true);
		expect(
			new S3Error(
				200,
				"InternalError",
				"CompleteMultipartUpload",
				"We encountered an internal error.",
			).retryable,
		).toBe(true);
		expect(
			new S3Error(
				400,
				"RequestTimeout",
				"UploadPart",
				"Your socket connection to the server was not read from or written to within the timeout period.",
			).retryable,
		).toBe(true);
		expect(
			new S3Error(
				404,
				"NoSuchBucket",
				"CreateMultipartUpload",
				"The specified bucket does not exist",
			).retryable,
		).toBe(false);
	});
});
