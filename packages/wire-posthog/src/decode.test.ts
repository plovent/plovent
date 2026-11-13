import { describe, expect, it } from "vitest";
import { decodeRequest, MAX_BATCH_EVENTS } from "./decode.ts";
import { WireDecodeError } from "./types.ts";

const TOKEN = "phc_test";

function browserEvent(distinctId = "visitor_1") {
	return {
		event: "$pageview",
		properties: { distinct_id: distinctId, token: TOKEN, $current_url: "https://example.com/" },
		timestamp: "2026-09-17T12:00:00.000Z",
		uuid: "0193f2c0-0000-7000-8000-000000000001",
	};
}

async function gzipped(text: string): Promise<Uint8Array> {
	const stream = new Response(new TextEncoder().encode(text)).body?.pipeThrough(
		new CompressionStream("gzip"),
	);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function post(body: BodyInit, init: { headers?: Record<string, string>; url?: string } = {}) {
	return new Request(init.url ?? "https://ingest.example.com/e/", {
		method: "POST",
		body,
		headers: init.headers,
	});
}

describe("decodeRequest", () => {
	it("reads a plain JSON batch envelope", async () => {
		const payload = await decodeRequest(
			post(
				JSON.stringify({
					api_key: TOKEN,
					batch: [browserEvent()],
					sent_at: "2026-09-17T12:00:01.000Z",
				}),
				{
					headers: { "content-type": "application/json" },
				},
			),
		);

		expect(payload.token).toBe(TOKEN);
		expect(payload.events).toHaveLength(1);
		expect(payload.sent_at).toBe("2026-09-17T12:00:01.000Z");
		expect(payload.bytes).toBeGreaterThan(0);
	});

	// The single most important case: modern posthog-js gzips the body, labels it
	// text/plain, sends no Content-Encoding, and deliberately strips the
	// compression query param. Only the magic bytes identify it.
	it("decodes gzip sent as text/plain with no Content-Encoding and no compression param", async () => {
		const body = JSON.stringify({ api_key: TOKEN, batch: [browserEvent(), browserEvent("v2")] });
		const payload = await decodeRequest(
			post(await gzipped(body), { headers: { "content-type": "text/plain" } }),
		);

		expect(payload.token).toBe(TOKEN);
		expect(payload.events).toHaveLength(2);
	});

	it("decodes gzip that does announce itself, from server SDKs", async () => {
		const body = JSON.stringify({ api_key: TOKEN, batch: [browserEvent()] });
		const payload = await decodeRequest(
			post(await gzipped(body), {
				headers: { "content-type": "application/json", "content-encoding": "gzip" },
			}),
		);
		expect(payload.events).toHaveLength(1);
	});

	it("decodes form-encoded base64, which is how /flags/ arrives uncompressed", async () => {
		const json = JSON.stringify({ token: TOKEN, distinct_id: "visitor_1" });
		const body = `data=${encodeURIComponent(btoa(json))}`;
		const payload = await decodeRequest(
			post(body, {
				url: "https://ingest.example.com/flags/?v=2&compression=base64",
				headers: { "content-type": "application/x-www-form-urlencoded" },
			}),
		);

		expect(payload.token).toBe(TOKEN);
	});

	it("restores '+' characters that form decoding turned into spaces", async () => {
		// Base64 only emits '+' for particular bit patterns, so this distinct_id
		// was chosen because it produces one. Form decoding turns that '+' into a
		// space, which makes the string invalid base64 unless it is put back.
		const encoded = btoa(
			unescape(
				encodeURIComponent(JSON.stringify({ api_key: TOKEN, batch: [browserEvent("v10e\u02FE")] })),
			),
		);
		expect(encoded).toContain("+");

		const payload = await decodeRequest(
			post(`data=${encoded.replaceAll("+", " ")}`, {
				headers: { "content-type": "application/x-www-form-urlencoded" },
			}),
		);
		expect(payload.events).toHaveLength(1);
		expect(payload.token).toBe(TOKEN);
	});

	it("reads a bare array, as posthog-js sends when it does not compress", async () => {
		const payload = await decodeRequest(
			post(JSON.stringify([browserEvent()]), {
				headers: { "content-type": "application/json" },
			}),
		);
		expect(payload.token).toBe(TOKEN);
		expect(payload.events).toHaveLength(1);
	});

	it("reads a bare single event", async () => {
		const payload = await decodeRequest(
			post(JSON.stringify(browserEvent()), {
				headers: { "content-type": "application/json" },
			}),
		);
		expect(payload.events).toHaveLength(1);
	});

	it("finds the token in properties, where browser SDKs put it", async () => {
		const payload = await decodeRequest(
			post(JSON.stringify({ batch: [browserEvent()] }), {
				headers: { "content-type": "application/json" },
			}),
		);
		expect(payload.token).toBe(TOKEN);
	});

	it("finds the token at the top level, where server SDKs put it", async () => {
		const payload = await decodeRequest(
			post(
				JSON.stringify({
					batch: [{ event: "signed_up", distinct_id: "u1", token: TOKEN, properties: {} }],
				}),
				{ headers: { "content-type": "application/json" } },
			),
		);
		expect(payload.token).toBe(TOKEN);
	});

	// Picking either token would write one project's events into another's table.
	it("rejects a batch carrying two different project tokens", async () => {
		const body = JSON.stringify({
			batch: [
				{ event: "a", properties: { distinct_id: "x", token: "phc_one" } },
				{ event: "b", properties: { distinct_id: "y", token: "phc_two" } },
			],
		});

		await expect(
			decodeRequest(post(body, { headers: { "content-type": "application/json" } })),
		).rejects.toBeInstanceOf(WireDecodeError);
	});

	// Legacy forms no current SDK sends are refused, not half-decoded.
	it("refuses lz64, which posthog-js replaced with gzip in 2020", async () => {
		let error: unknown;
		try {
			await decodeRequest(
				post("N4IgLgpgzgLgPgUwgWwGYC4QG0C6QA", {
					url: "https://ingest.example.com/e/?compression=lz64",
				}),
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(WireDecodeError);
		expect(String(error)).toContain("lz64 compression is not supported");
	});

	it("reads the body, never a ?data= query parameter", async () => {
		const json = JSON.stringify({ api_key: TOKEN, batch: [browserEvent()] });
		const request = new Request(
			`https://ingest.example.com/e/?data=${encodeURIComponent(btoa(json))}`,
			{
				method: "POST",
				body: JSON.stringify({ api_key: "phc_body", batch: [] }),
				headers: { "content-type": "application/json" },
			},
		);

		const payload = await decodeRequest(request);
		expect(payload.token).toBe("phc_body");
	});

	it("takes sent_at from the query as epoch milliseconds", async () => {
		const sentAt = Date.parse("2026-09-17T12:00:01.000Z");
		const payload = await decodeRequest(
			post(JSON.stringify({ api_key: TOKEN, batch: [browserEvent()] }), {
				url: `https://ingest.example.com/e/?sent_at=${sentAt}`,
				headers: { "content-type": "application/json" },
			}),
		);
		expect(payload.sent_at).toBe(sentAt);
	});

	it("ignores a seconds-looking sent_at that would push events decades back", async () => {
		const seconds = Math.floor(Date.parse("2026-09-17T12:00:01.000Z") / 1000);
		const payload = await decodeRequest(
			post(JSON.stringify({ api_key: TOKEN, batch: [browserEvent()] }), {
				url: `https://ingest.example.com/e/?sent_at=${seconds}`,
				headers: { "content-type": "application/json" },
			}),
		);
		expect(payload.sent_at).toBeNull();
	});

	it("refuses more events than one request may carry, 413, in any envelope", async () => {
		const many = (n: number) => Array.from({ length: n }, (_, i) => browserEvent(`v${i}`));
		const refused = async (body: unknown) => {
			try {
				await decodeRequest(post(JSON.stringify(body)));
				return null;
			} catch (error) {
				return error;
			}
		};
		const batch = await refused({ api_key: TOKEN, batch: many(MAX_BATCH_EVENTS + 1) });
		expect(batch).toBeInstanceOf(WireDecodeError);
		expect((batch as WireDecodeError).status).toBe(413);
		expect(await refused(many(MAX_BATCH_EVENTS + 1))).toBeInstanceOf(WireDecodeError);
		expect(await refused({ api_key: TOKEN, batch: many(MAX_BATCH_EVENTS) })).toBeNull();
	});

	it("rejects an empty payload", async () => {
		await expect(
			decodeRequest(post("", { headers: { "content-type": "application/json" } })),
		).rejects.toBeInstanceOf(WireDecodeError);
	});

	it("refuses an event that is no object, 400, in a batch or a bare array", async () => {
		const json = { headers: { "content-type": "application/json" } };
		for (const junk of [null, 1, "event", true, [], [browserEvent()]]) {
			for (const body of [
				{ api_key: TOKEN, batch: [browserEvent(), junk] },
				[browserEvent(), junk],
			]) {
				const error = await decodeRequest(post(JSON.stringify(body), json)).catch(
					(e: unknown) => e,
				);
				expect(error, JSON.stringify(junk)).toBeInstanceOf(WireDecodeError);
				expect((error as WireDecodeError).status).toBe(400);
				expect((error as WireDecodeError).message).toBe("Batch has an event that is not an object");
			}
		}
	});

	it("refuses an event whose timestamp is neither text nor a number, 400, in any envelope", async () => {
		const json = { headers: { "content-type": "application/json" } };
		// The first is what `Date.parse` throws on being given: taken, it failed ingest.
		for (const timestamp of [{ toString: 1 }, {}, [], ["2026-09-17T12:00:00.000Z"], true, false]) {
			const event = { ...browserEvent(), timestamp };
			for (const body of [{ api_key: TOKEN, batch: [browserEvent(), event] }, [event], event]) {
				const error = await decodeRequest(post(JSON.stringify(body), json)).catch(
					(e: unknown) => e,
				);
				expect(error, JSON.stringify(timestamp)).toBeInstanceOf(WireDecodeError);
				expect((error as WireDecodeError).status).toBe(400);
				expect((error as WireDecodeError).message).toBe(
					"An event's timestamp is neither a string nor a number",
				);
			}
		}
		// As an SDK sends one, or none: text, epoch seconds or milliseconds, null, absent.
		const { timestamp: _none, ...untimed } = browserEvent();
		const sent = ["2026-09-17T12:00:00.000Z", "", 1_789_646_400, 1_789_646_400_000, null];
		const batch = [...sent.map((timestamp) => ({ ...browserEvent(), timestamp })), untimed];
		const payload = await decodeRequest(post(JSON.stringify({ api_key: TOKEN, batch }), json));
		expect(payload.events).toHaveLength(6);
	});

	it("rejects malformed JSON with a 400 rather than a 500", async () => {
		const error = await decodeRequest(
			post("{not json", { headers: { "content-type": "application/json" } }),
		).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(WireDecodeError);
		expect((error as WireDecodeError).status).toBe(400);
	});
});
