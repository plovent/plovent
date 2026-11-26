/**
 * MCP's JSON-RPC over Streamable HTTP, without any server's tools: what
 * Plovent's own MCP server (`@plovent/mcp`, the deployment's `/v0/mcp`) and
 * a site's tools for agents (`site-tools.ts`, the site's `/_p/mcp`) both
 * speak, read and answered the same way, so the two never drift apart.
 *
 * It follows the 2026-07-28 revision of the protocol (modelcontextprotocol.io,
 * Streamable HTTP, read 2026-11-23), which is stateless: every request
 * carries its protocol version and the client's capabilities in `_meta`,
 * and mirrors its method, and a tool call's name, into headers the server
 * must check (`modernChecked`). There is no session and no handshake;
 * `server/discover` says what the server speaks. And it serves clients
 * still on the 2025 era, which open with `initialize` (`initializeResult`)
 * and say their version in a header on each request after it
 * (`legacyChecked`), statelessly too: a server that spoke only 2026-07-28
 * would fail every one of them.
 *
 * What is here is the envelope alone: a request's body read as one JSON-RPC
 * message (`readMessage`), its era told (`eraOf`), its headers held to its
 * body, and an answer written (`Reply`, `rpcError`, `complete`, `replied`).
 * Which methods a server answers, how it authenticates, which origins it
 * takes and what its tools do stay each server's own.
 */

import { boundedText } from "./bounded.ts";

type Json = Record<string, unknown>;
/** A JSON-RPC request's id. */
export type RpcId = string | number;

/** The revision spoken statelessly, per request. */
export const MODERN = "2026-07-28";
/** The `initialize` revisions, served to clients that open with the handshake. */
export const LEGACY = ["2025-11-25", "2025-06-18"] as const;
/** Every revision served, newest first, as `server/discover` and a version's refusal list them. */
export const SUPPORTED: readonly string[] = [MODERN, ...LEGACY];

/** JSON-RPC's own error codes. */
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
/** MCP's: the headers do not say what the body does, or one is missing. */
export const HEADER_MISMATCH = -32020;
/** MCP's: a version the server does not speak, its `data` naming those it does. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** Implementation-defined (`-32000` to `-32019`): a caller over its rate. */
export const RATE_LIMITED = -32000;

/** The `_meta` keys a 2026-07-28 request and answer carry. */
export const META = {
	version: "io.modelcontextprotocol/protocolVersion",
	capabilities: "io.modelcontextprotocol/clientCapabilities",
	clientInfo: "io.modelcontextprotocol/clientInfo",
	serverInfo: "io.modelcontextprotocol/serverInfo",
} as const;

/** The headers a browser-based client sends beside its body, which a preflight allows. */
export const MCP_REQUEST_HEADERS =
	"content-type, accept, mcp-protocol-version, mcp-method, mcp-name";

/** A server's name, title and version, as `serverInfo` says them. */
export interface ServerInfo {
	name: string;
	title?: string;
	version: string;
}

/** An answer before it is a `Response`: its status, its JSON body (none for 202 or 204) and headers. */
export class Reply {
	readonly status: number;
	readonly body: unknown;
	readonly headers: Record<string, string>;

	constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
		this.status = status;
		this.body = body;
		this.headers = headers;
	}
}

/** A JSON-RPC error, with no `id` where the request's could not be read. */
export const rpcError = (
	status: number,
	id: RpcId | null,
	code: number,
	message: string,
	data?: unknown,
): Reply =>
	new Reply(status, {
		jsonrpc: "2.0",
		...(id === null ? {} : { id }),
		error: { code, message, ...(data === undefined ? {} : { data }) },
	});

/** A reply as a `Response`, its body JSON where it has one, with `headers` beside its own. */
export function replyResponse(reply: Reply, headers: Record<string, string> = {}): Response {
	const all: Record<string, string> = { ...headers, ...reply.headers };
	if (reply.body === undefined) return new Response(null, { status: reply.status, headers: all });
	all["content-type"] = "application/json";
	return new Response(JSON.stringify(reply.body), { status: reply.status, headers: all });
}

/** One JSON-RPC request, read: its id, method and params (`{}` where it sent none). */
export interface RpcRequest {
	id: RpcId;
	method: string;
	params: Json;
}

/**
 * A request's body as one JSON-RPC request, or the reply that refuses it:
 * not JSON (`415`, `400`), past `maxBytes` (`413`: by its `Content-Length`
 * unread, else read to the limit and cut off), a batch, which MCP has
 * none of, or not a JSON-RPC request. A notification is answered 202 with
 * nothing: none is defined over HTTP now, and a 2025-era
 * `notifications/initialized` needs nothing either.
 */
export async function readMessage(request: Request, maxBytes: number): Promise<RpcRequest | Reply> {
	const type = request.headers.get("content-type") ?? "";
	if (!/^application\/json\b/i.test(type)) {
		return rpcError(415, null, INVALID_REQUEST, "send the message as `application/json`");
	}
	// Read no further than the limit: one that says it is longer is refused unread.
	const text = await boundedText(request, maxBytes);
	if (text === undefined) {
		return rpcError(413, null, INVALID_REQUEST, `a message is at most ${maxBytes} bytes`);
	}
	let message: unknown;
	try {
		message = JSON.parse(text);
	} catch {
		return rpcError(400, null, PARSE_ERROR, "the body is not JSON");
	}
	if (Array.isArray(message)) {
		return rpcError(
			400,
			null,
			INVALID_REQUEST,
			"batches are not part of MCP: one message a request",
		);
	}
	if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
		return rpcError(400, null, INVALID_REQUEST, "not a JSON-RPC 2.0 request or notification");
	}
	if (!("id" in message)) return new Reply(202, undefined);
	const id = message.id;
	if (typeof id !== "string" && typeof id !== "number") {
		return rpcError(400, null, INVALID_REQUEST, "a request's `id` is a string or a number");
	}
	return { id, method: message.method, params: isObject(message.params) ? message.params : {} };
}

/** A request's era: 2026-07-28's, a 2025-era client's `initialize`, or a 2025-era request after it. */
export type Era = "modern" | "initialize" | "legacy";

/**
 * The era is how the request is written: per-request metadata is
 * 2026-07-28, where `initialize` no longer exists; a bare `initialize`
 * opens a 2025-era client; a request without metadata whose header says
 * 2026-07-28 is a modern one missing its `_meta`, which `modernChecked`
 * refuses as such.
 */
export function eraOf(request: Request, rpc: RpcRequest): Era {
	if (META.version in metaOf(rpc.params)) return "modern";
	if (rpc.method === "initialize") return "initialize";
	if (request.headers.get("mcp-protocol-version") === MODERN) return "modern";
	return "legacy";
}

/** A request's `_meta`, `{}` where it has none. */
export const metaOf = (params: Json): Json => (isObject(params._meta) ? params._meta : {});

/**
 * What the client says it is, where its request's `_meta` says: its name
 * and version, at most 64 characters, kept as its claim; undefined where
 * it says nothing.
 */
export function clientOf(params: Json): string | undefined {
	const clientInfo = metaOf(params)[META.clientInfo];
	if (!isObject(clientInfo) || typeof clientInfo.name !== "string") return undefined;
	return [clientInfo.name, clientInfo.version]
		.filter((part) => typeof part === "string" && part !== "")
		.join(" ")
		.slice(0, 64);
}

/**
 * A 2026-07-28 request held to the revision: its `_meta` carrying its
 * version and capabilities, its headers saying what its body does
 * (`HEADER_MISMATCH`), and its version one served. Its declared
 * capabilities where it passes; else the reply that refuses it.
 */
export function modernChecked(request: Request, rpc: RpcRequest): { capabilities: Json } | Reply {
	const { id, method, params } = rpc;
	const meta = metaOf(params);
	const version = meta[META.version];
	if (typeof version !== "string" || !isObject(meta[META.capabilities])) {
		return rpcError(
			400,
			id,
			INVALID_PARAMS,
			`every request carries \`_meta\` with \`${META.version}\` and \`${META.capabilities}\``,
		);
	}
	// The headers mirror the body so that intermediaries can route on them:
	// they must say what the body says.
	const mismatch = headerMismatch(request, method, params, version);
	if (mismatch) return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: ${mismatch}`);
	if (version !== MODERN) {
		return rpcError(400, id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
			supported: SUPPORTED,
			requested: version,
		});
	}
	return { capabilities: meta[META.capabilities] as Json };
}

/**
 * A 2025-era request after `initialize`, held to its era: it says its
 * version on every request, and one that does not is older than this
 * server serves. Null where it passes; else the reply that refuses it.
 */
export function legacyChecked(request: Request, id: RpcId): Reply | null {
	const header = request.headers.get("mcp-protocol-version");
	if (header === null) {
		return rpcError(
			400,
			id,
			HEADER_MISMATCH,
			`the MCP-Protocol-Version header is missing: this server speaks ${SUPPORTED.join(", ")}`,
		);
	}
	if (!(LEGACY as readonly string[]).includes(header)) {
		return rpcError(400, id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
			supported: SUPPORTED,
			requested: header,
		});
	}
	return null;
}

/**
 * `initialize`'s answer to a 2025-era client: the client's version if it is
 * one of ours, else our newest of its era, and the server's capabilities,
 * name and instructions, which say it speaks 2026-07-28 too.
 */
export function initializeResult(
	rpc: RpcRequest,
	server: { capabilities: Json; serverInfo: ServerInfo; instructions?: string },
): Reply {
	const asked = rpc.params.protocolVersion;
	const version =
		typeof asked === "string" && (LEGACY as readonly string[]).includes(asked) ? asked : LEGACY[0];
	return new Reply(200, {
		jsonrpc: "2.0",
		id: rpc.id,
		result: {
			protocolVersion: version,
			capabilities: server.capabilities,
			serverInfo: server.serverInfo,
			...(server.instructions === undefined
				? {}
				: { instructions: `${server.instructions} This server also speaks MCP ${MODERN}.` }),
		},
	});
}

/** A 2026-07-28 result: `resultType: "complete"`, and the server's name in its `_meta`. */
export function complete(id: RpcId, result: Json, serverInfo: ServerInfo): Reply {
	return new Reply(200, {
		jsonrpc: "2.0",
		id,
		result: {
			resultType: "complete",
			...result,
			_meta: { ...(isObject(result._meta) ? result._meta : {}), [META.serverInfo]: serverInfo },
		},
	});
}

/** A 2025-era result, as it is. */
export const replied = (id: RpcId, result: Json): Reply =>
	new Reply(200, { jsonrpc: "2.0", id, result });

/** A tool execution error: what the model is told, so that it can correct the call. */
export const toolFailed = (text: string): Json => ({
	content: [{ type: "text", text }],
	isError: true,
});

/** What differs between the headers and the body, if anything. */
export function headerMismatch(
	request: Request,
	method: string,
	params: Json,
	version: string,
): string | null {
	const header = request.headers.get("mcp-protocol-version");
	if (header === null) return "the MCP-Protocol-Version header is missing";
	if (header !== version) {
		return `MCP-Protocol-Version header value '${header}' does not match body value '${version}'`;
	}
	const said = request.headers.get("mcp-method");
	if (said === null) return "the Mcp-Method header is missing";
	if (said !== method)
		return `Mcp-Method header value '${said}' does not match body value '${method}'`;
	if (method === "tools/call" || method === "resources/read" || method === "prompts/get") {
		const source = method === "resources/read" ? params.uri : params.name;
		const raw = request.headers.get("mcp-name");
		if (raw === null) return "the Mcp-Name header is missing";
		const name = decodeHeader(raw);
		if (name === null) return "the Mcp-Name header is not a valid encoded value";
		if (name !== source) {
			return `Mcp-Name header value '${name}' does not match body value '${String(source)}'`;
		}
	}
	return null;
}

/** A header value as the client meant it: `=?base64?…?=` is UTF-8 in Base64. */
export function decodeHeader(value: string): string | null {
	const encoded = /^=\?base64\?(.*)\?=$/.exec(value);
	if (!encoded) return value;
	try {
		const bytes = Uint8Array.from(atob(encoded[1] as string), (c) => c.charCodeAt(0));
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		return null;
	}
}

/** Whether a value is a JSON object: not null, not an array. */
export function isObject(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
