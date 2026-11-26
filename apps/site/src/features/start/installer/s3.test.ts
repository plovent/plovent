/**
 * R2's S3 API as the installer speaks it: the `Content-MD5` it sends against
 * Node's own MD5, which keys a `DeleteObjects` body can name, and its answer
 * read as S3 documents it. The signing itself is checked by the stand-in
 * Cloudflare of installer.test.ts, which works the signature out apart.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { DELETED_A_CALL, deleteObjects, md5Base64, sayable } from "./s3.ts";

const CREDENTIALS = { accessKeyId: "id", secretAccessKey: "secret" };

describe("Content-MD5", () => {
	it("is RFC 1321's digest in base64, at every length about a block's edge", () => {
		// RFC 1321's own: MD5("abc") = 900150983cd24fb0d6963f7d28e17f72.
		expect(md5Base64(new TextEncoder().encode("abc"))).toBe(
			Buffer.from("900150983cd24fb0d6963f7d28e17f72", "hex").toString("base64"),
		);
		for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_001]) {
			const bytes = Uint8Array.from({ length }, (_, at) => (at * 131 + length) % 256);
			expect(md5Base64(bytes), String(length)).toBe(
				createHash("md5").update(bytes).digest("base64"),
			);
		}
	});
});

describe("a key in a DeleteObjects body", () => {
	it("is any XML 1.0 can carry: no control character but tab, line feed and return, no half pair", () => {
		expect(sayable("plovent/events/data/a b&c<d>.parquet")).toBe(true);
		expect(sayable("tab\there\nline\rreturn")).toBe(true);
		expect(sayable("🎈 ünï")).toBe(true);
		expect(sayable("nul\u0000")).toBe(false);
		expect(sayable("bell\u0007")).toBe(false);
		expect(sayable("￿")).toBe(false);
		expect(sayable("half \uD83C")).toBe(false);
		expect(sayable("\uDF88 half")).toBe(false);
	});
});

describe("DeleteObjects", () => {
	const answering = (status: number, xml: string) => {
		const sent: { url: string; init: RequestInit }[] = [];
		const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
			sent.push({ url: input instanceof Request ? input.url : input.toString(), init });
			return new Response(xml, { status });
		}) as typeof fetch;
		return { sent, fetcher };
	};

	it("posts the keys as S3's Delete document, escaped, with the body's MD5 and hash signed", async () => {
		const { sent, fetcher } = answering(
			200,
			'<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Deleted><Key>a</Key></Deleted></DeleteResult>',
		);
		const answer = await deleteObjects(
			CREDENTIALS,
			"acct",
			"bucket",
			["a&b", "c<d>\r", `"e'`],
			fetcher,
		);
		expect(answer).toEqual({ ok: true, failed: [] });
		const [{ url, init } = { url: "", init: {} }] = sent;
		expect(url).toBe("https://acct.r2.cloudflarestorage.com/bucket?delete=");
		expect(init.method).toBe("POST");
		const body = typeof init.body === "string" ? init.body : "";
		expect(body).toBe(
			'<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
				"<Object><Key>a&amp;b</Key></Object><Object><Key>c&lt;d&gt;&#13;</Key></Object>" +
				"<Object><Key>&quot;e&apos;</Key></Object></Delete>",
		);
		const headers = new Headers(init.headers);
		expect(headers.get("content-md5")).toBe(createHash("md5").update(body).digest("base64"));
		expect(headers.get("x-amz-content-sha256")).toBe(
			createHash("sha256").update(body).digest("hex"),
		);
		expect(headers.get("authorization")).toContain(
			"SignedHeaders=content-md5;host;x-amz-content-sha256;x-amz-date,",
		);
	});

	it("reads the keys S3 said it could not delete, each with its code", async () => {
		const { fetcher } = answering(
			200,
			`<?xml version="1.0" encoding="UTF-8"?>
<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Deleted><Key>sample1.txt</Key></Deleted>
<Error>
<Key>a&amp;b&#13;</Key>
<Code>AccessDenied</Code>
<Message>Access Denied</Message>
</Error>
</DeleteResult>`,
		);
		expect(
			await deleteObjects(CREDENTIALS, "acct", "bucket", ["sample1.txt", "a&b\r"], fetcher),
		).toEqual({ ok: true, failed: [{ key: "a&b\r", code: "AccessDenied" }] });
	});

	it("reads a refusal by its status and code, a 200 that is no DeleteResult among them", async () => {
		const missing = answering(
			400,
			"<Error><Code>MissingContentMD5</Code><Message>Missing required header</Message></Error>",
		);
		expect(await deleteObjects(CREDENTIALS, "acct", "bucket", ["a"], missing.fetcher)).toEqual({
			ok: false,
			status: 400,
			code: "MissingContentMD5",
		});
		// As S3 answers a document it can't read: 200, its error the whole of it.
		const malformed = answering(
			200,
			'<?xml version="1.0" encoding="UTF-8"?><Error><Code>MalformedXML</Code></Error>',
		);
		expect(await deleteObjects(CREDENTIALS, "acct", "bucket", ["a"], malformed.fetcher)).toEqual({
			ok: false,
			status: 200,
			code: "MalformedXML",
		});
		const silent = answering(501, "");
		expect(await deleteObjects(CREDENTIALS, "acct", "bucket", ["a"], silent.fetcher)).toEqual({
			ok: false,
			status: 501,
			code: null,
		});
	});

	it("asks nothing for no keys, and refuses more than a call names", async () => {
		const { sent, fetcher } = answering(200, "");
		expect(await deleteObjects(CREDENTIALS, "acct", "bucket", [], fetcher)).toEqual({
			ok: true,
			failed: [],
		});
		expect(sent).toEqual([]);
		await expect(
			deleteObjects(
				CREDENTIALS,
				"acct",
				"bucket",
				Array.from({ length: DELETED_A_CALL + 1 }, (_, at) => String(at)),
				fetcher,
			),
		).rejects.toThrow(/thousand/u);
	});
});
