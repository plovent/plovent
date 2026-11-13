/**
 * How a client's metadata document is fetched (`network.ts`), in workerd: a
 * small document comes back whole, as the server sent it; one longer than
 * the cap is refused without being read past it, whether it says its length
 * or not; and the request goes nowhere a host should not send it. The
 * internet is a stand-in: DNS over HTTPS answering a public address, and the
 * document's server as each test has it.
 */

import { afterEach, describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "./network.ts";

const DOCUMENT = "https://client.example/oauth/client.json";
const CAP = 64 * 1024;
const CHUNK = 16 * 1024;

const real = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = real;
});

/** The internet as the fetch sees it: every host at a public address, and `serve` its server. */
function internet(serve: (request: Request) => Response | Promise<Response>) {
	const asked: string[] = [];
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.origin === "https://cloudflare-dns.com") {
			return Response.json({
				Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
			});
		}
		asked.push(request.url);
		return serve(request);
	};
	return asked;
}

/** A body of `chunks` 16 KiB chunks, sent as they are asked for: how much was, and whether it was cancelled. */
function streamed(chunks: number) {
	const sent = { bytes: 0, cancelled: false };
	let left = chunks;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (left <= 0) {
				controller.close();
				return;
			}
			left--;
			sent.bytes += CHUNK;
			controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
		},
		cancel() {
			sent.cancelled = true;
		},
	});
	return { body, sent };
}

describe("a client's metadata document", () => {
	it("comes back whole, as its server sent it", async () => {
		const document = { client_id: DOCUMENT, redirect_uris: ["https://client.example/callback"] };
		const asked = internet(() => Response.json(document, { headers: { etag: '"v1"' } }));
		const response = await fetchClientMetadataResource(DOCUMENT, {
			headers: { accept: "application/json" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(await response.json()).toEqual(document);
		expect(asked).toEqual([DOCUMENT]);

		// Not changed since it was last read: passed on as it is, with nothing to read.
		internet(() => new Response(null, { status: 304, headers: { etag: '"v1"' } }));
		const unchanged = await fetchClientMetadataResource(DOCUMENT, {
			headers: { "if-none-match": '"v1"' },
		});
		expect(unchanged.status).toBe(304);
		expect(unchanged.headers.get("etag")).toBe('"v1"');
	});

	it("is read no further than its cap, however much its server goes on sending", async () => {
		// 4 MiB with no length said: refused once past 64 KiB, the rest never asked for.
		const { body, sent } = streamed(256);
		internet(() => new Response(body, { headers: { "content-type": "application/json" } }));
		await expect(fetchClientMetadataResource(DOCUMENT)).rejects.toThrow("too large");
		expect(sent.cancelled).toBe(true);
		// The cap, the chunk that crossed it, and what a stream reads ahead of its reader.
		expect(sent.bytes).toBeLessThanOrEqual(CAP + 3 * CHUNK);

		// At the cap, whole.
		const whole = streamed(CAP / CHUNK);
		internet(() => new Response(whole.body));
		const response = await fetchClientMetadataResource(DOCUMENT);
		expect((await response.arrayBuffer()).byteLength).toBe(CAP);
	});

	it("is refused by the length it says, none of it read", async () => {
		const { body, sent } = streamed(8);
		internet(() => new Response(body, { headers: { "content-length": String(CAP + 1) } }));
		await expect(fetchClientMetadataResource(DOCUMENT)).rejects.toThrow("too large");
		expect(sent.cancelled).toBe(true);
		expect(sent.bytes).toBeLessThanOrEqual(2 * CHUNK);
	});

	it("is asked only over HTTPS, of a host with a public address, and no redirect is followed", async () => {
		const asked = internet(
			() =>
				new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
		);
		await expect(fetchClientMetadataResource("http://client.example/c.json")).rejects.toThrow(
			"HTTPS",
		);
		await expect(fetchClientMetadataResource("https://127.0.0.1/c.json")).rejects.toThrow(
			"special-use",
		);
		expect(asked).toEqual([]);
		// A redirect goes back as it is, for the caller to refuse.
		expect((await fetchClientMetadataResource(DOCUMENT)).status).toBe(302);
		expect(asked).toEqual([DOCUMENT]);
	});
});
