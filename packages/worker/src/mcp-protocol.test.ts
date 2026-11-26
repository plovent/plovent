/**
 * MCP's envelope (`mcp-protocol.ts`), which Plovent's own MCP server and a
 * site's tools both speak: a body read as one JSON-RPC request, its era
 * told, a 2026-07-28 request's headers held to its body, a 2025-era
 * client's version held to its era, and answers written as each era reads
 * them.
 */

import { describe, expect, it } from "vitest";
import {
	clientOf,
	complete,
	decodeHeader,
	eraOf,
	HEADER_MISMATCH,
	initializeResult,
	INVALID_PARAMS,
	LEGACY,
	legacyChecked,
	META,
	MODERN,
	modernChecked,
	PARSE_ERROR,
	Reply,
	readMessage,
	replyResponse,
	type RpcRequest,
	SUPPORTED,
	UNSUPPORTED_PROTOCOL_VERSION,
} from "./mcp-protocol.ts";

const post = (body: unknown, headers: Record<string, string> = {}) =>
	new Request("https://site.example.com/_p/mcp", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});

const modernParams = (more: Record<string, unknown> = {}) => ({
	...more,
	_meta: {
		[META.version]: MODERN,
		[META.capabilities]: {},
		[META.clientInfo]: { name: "Example", version: "1.2.3" },
	},
});

const modernHeaders = (method: string, name?: string) => ({
	"mcp-protocol-version": MODERN,
	"mcp-method": method,
	...(name === undefined ? {} : { "mcp-name": name }),
});

const errorOf = (reply: unknown) =>
	(reply as Reply).body as { error: { code: number; message: string } };

describe("a request's body", () => {
	it("is one JSON-RPC request: its id, method and params", async () => {
		const read = await readMessage(post({ jsonrpc: "2.0", id: 7, method: "tools/list" }), 1024);
		expect(read).toEqual({ id: 7, method: "tools/list", params: {} });
	});

	it("is read no further than its limit: refused by its Content-Length unread, and a longer stream cut off", async () => {
		/** A body streamed a kibibyte a chunk: how many chunks were asked for, and whether it was cut off. */
		const streamed = (chunks: number, headers: Record<string, string> = {}) => {
			const state = { pulled: 0, cancelled: false };
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						state.pulled += 1;
						if (state.pulled > chunks) controller.close();
						else controller.enqueue(new Uint8Array(1024).fill(0x20));
					},
					cancel() {
						state.cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const request = new Request("https://site.example.com/_p/mcp", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body,
				duplex: "half",
			} as RequestInit);
			return { request, state };
		};
		// Said to be too long: refused before a byte of it is read.
		const declared = streamed(4096, { "content-length": String(4096 * 1024) });
		const refused = (await readMessage(declared.request, 2048)) as Reply;
		expect(refused.status).toBe(413);
		expect(errorOf(refused).error.message).toBe("a message is at most 2048 bytes");
		expect(declared.state.pulled).toBe(0);
		// Not said, or said short: read to the limit and no further, whatever is still to come.
		const unsaid: Array<Record<string, string>> = [{}, { "content-length": "10" }];
		for (const headers of unsaid) {
			const long = streamed(4096, headers);
			expect(((await readMessage(long.request, 2048)) as Reply).status).toBe(413);
			expect(long.state.pulled).toBeLessThanOrEqual(4);
			expect(long.state.cancelled).toBe(true);
		}
		// Counted in bytes, as the limit is said: 600 characters of two bytes each are past 1,024.
		expect(((await readMessage(post(`"${"é".repeat(600)}"`), 1024)) as Reply).status).toBe(413);
		// Within it, the message is read as before, streamed or not.
		const message = new TextEncoder().encode(
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		);
		const small = new Request("https://site.example.com/_p/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(message.subarray(0, 10));
					controller.enqueue(message.subarray(10));
					controller.close();
				},
			}),
			duplex: "half",
		} as RequestInit);
		expect(await readMessage(small, 2048)).toEqual({ id: 1, method: "ping", params: {} });
	});

	it("is refused where it is not JSON, too large, a batch or no request; a notification is answered 202", async () => {
		const text = new Request("https://site.example.com/", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "{}",
		});
		expect(((await readMessage(text, 1024)) as Reply).status).toBe(415);
		expect(((await readMessage(post("x".repeat(2000)), 1024)) as Reply).status).toBe(413);
		const unparsed = await readMessage(post("{not json"), 1024);
		expect(errorOf(unparsed).error.code).toBe(PARSE_ERROR);
		expect(((await readMessage(post([{ jsonrpc: "2.0" }]), 1024)) as Reply).status).toBe(400);
		expect(((await readMessage(post({ jsonrpc: "1.0", method: "x" }), 1024)) as Reply).status).toBe(
			400,
		);
		const notified = await readMessage(post({ jsonrpc: "2.0", method: "notifications/x" }), 1024);
		expect(notified).toBeInstanceOf(Reply);
		expect((notified as Reply).status).toBe(202);
		expect(replyResponse(notified as Reply).status).toBe(202);
	});
});

describe("a request's era", () => {
	const rpc = (method: string, params: Record<string, unknown> = {}): RpcRequest => ({
		id: 1,
		method,
		params,
	});

	it("is 2026-07-28 where its `_meta` says a version, 2025's `initialize`, else a 2025-era request", () => {
		expect(eraOf(post({}), rpc("tools/list", modernParams()))).toBe("modern");
		expect(eraOf(post({}), rpc("initialize", { protocolVersion: "2025-11-25" }))).toBe(
			"initialize",
		);
		expect(eraOf(post({}, { "mcp-protocol-version": "2025-11-25" }), rpc("tools/list"))).toBe(
			"legacy",
		);
		// A modern header without the body's metadata: modern, and refused as missing it.
		const bare = post({}, { "mcp-protocol-version": MODERN });
		expect(eraOf(bare, rpc("tools/list"))).toBe("modern");
		expect(errorOf(modernChecked(bare, rpc("tools/list"))).error.code).toBe(INVALID_PARAMS);
	});

	it("names the client as its `_meta` says, at most 64 characters", () => {
		expect(clientOf(modernParams())).toBe("Example 1.2.3");
		expect(clientOf({})).toBeUndefined();
		expect(clientOf({ _meta: { [META.clientInfo]: { name: "x".repeat(100) } } })?.length).toBe(64);
	});
});

describe("a 2026-07-28 request", () => {
	it("passes where its headers say what its body does, with its capabilities", () => {
		const checked = modernChecked(post({}, modernHeaders("tools/call", "get_page")), {
			id: 1,
			method: "tools/call",
			params: modernParams({ name: "get_page" }),
		});
		expect(checked).toEqual({ capabilities: {} });
	});

	it("is refused, -32020, where a header is missing or says otherwise; a Base64 name is decoded first", () => {
		const call = { id: 1, method: "tools/call", params: modernParams({ name: "get_pagé" }) };
		const missing = modernChecked(post({}, modernHeaders("tools/call")), call);
		expect((missing as Reply).status).toBe(400);
		expect(errorOf(missing).error.code).toBe(HEADER_MISMATCH);
		const other = modernChecked(post({}, modernHeaders("tools/list", "get_pagé")), call);
		expect(errorOf(other).error.message).toContain("Mcp-Method");
		const encoded = `=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode("get_pagé")))}?=`;
		expect(decodeHeader(encoded)).toBe("get_pagé");
		expect(modernChecked(post({}, modernHeaders("tools/call", encoded)), call)).toEqual({
			capabilities: {},
		});
		expect(decodeHeader("=?base64?!!?=")).toBeNull();
	});

	it("is refused, -32022, in a version not served, naming those that are", () => {
		const params = {
			_meta: { [META.version]: "2027-01-01", [META.capabilities]: {} },
		};
		const refused = modernChecked(
			post({}, { "mcp-protocol-version": "2027-01-01", "mcp-method": "tools/list" }),
			{ id: 1, method: "tools/list", params },
		);
		expect(errorOf(refused).error.code).toBe(UNSUPPORTED_PROTOCOL_VERSION);
		expect(((refused as Reply).body as { error: { data: unknown } }).error.data).toEqual({
			supported: SUPPORTED,
			requested: "2027-01-01",
		});
	});

	it("is answered complete, the server named in its `_meta`", () => {
		const reply = complete(3, { tools: [] }, { name: "site", version: "1" });
		expect(reply.body).toEqual({
			jsonrpc: "2.0",
			id: 3,
			result: {
				resultType: "complete",
				tools: [],
				_meta: { [META.serverInfo]: { name: "site", version: "1" } },
			},
		});
	});
});

describe("a 2025-era client", () => {
	it("is answered `initialize` in its own version, else the newest of its era", () => {
		const server = { capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } };
		const own = initializeResult(
			{ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
			server,
		);
		expect((own.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
			"2025-06-18",
		);
		const older = initializeResult(
			{ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
			{ ...server, instructions: "Read pages." },
		);
		expect((older.body as { result: Record<string, unknown> }).result).toMatchObject({
			protocolVersion: LEGACY[0],
			instructions: `Read pages. This server also speaks MCP ${MODERN}.`,
		});
	});

	it("says its version on every request after it, one of its era", () => {
		expect(legacyChecked(post({}, { "mcp-protocol-version": "2025-11-25" }), 1)).toBeNull();
		expect(errorOf(legacyChecked(post({}), 1)).error.code).toBe(HEADER_MISMATCH);
		expect(
			errorOf(legacyChecked(post({}, { "mcp-protocol-version": "2024-11-05" }), 1)).error.code,
		).toBe(UNSUPPORTED_PROTOCOL_VERSION);
	});
});
