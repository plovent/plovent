/**
 * A REST request by a limited credential, or by a full-access token where
 * the project's `agent_calls` asks, recorded as an MCP tool call is (API.md
 * §5.48): its operation's id for the tool, `via: "api"`, its status, its
 * answer's bytes as sent and how long it took to answer, the credential and
 * its template, and the names of its query's parameters and its JSON body's
 * fields. Never a value: not a query's, a path's or a body's, nor the
 * answer, nor the token.
 *
 * Only a request the deployment hands a recorder for is recorded, and only
 * one from outside: one the MCP server asks in-process, with its caller or
 * its `via`, is its tool call's, recorded once as that.
 */

import type { AgentCall } from "@plovent/library";
import { ADMIN, type Caller, isLimited } from "./auth.ts";
import { refuseNul } from "./nul.ts";

/** At most this many names are kept, as a tool call's arguments' are. */
const MOST_ARG_KEYS = 20;

/** What the router learned of a request on its way: its operation, who asked, and of which project. */
export interface RouteSeen {
	operation?: string;
	caller?: Caller;
	project?: string;
	/** Refused a limited credential and asked of a person instead (§5.45): not a failure. */
	escalated?: boolean;
	/**
	 * Whether the project records full access's requests too (its
	 * `agent_calls.full_access`), read while the request is answered; asked
	 * only for a caller `mayRecordFullAccess` allows.
	 */
	fullAccess?: Promise<boolean>;
}

/** Whether this caller's requests are always recorded: a limited credential's, an agent's (§3.2). */
export const recorded = (caller: Caller): boolean => isLimited(caller);

/**
 * Whether this caller's requests are recorded where the project asks for
 * full access's too: an issued token's with full access. Never
 * `ADMIN_TOKEN`'s, the deployment's own scripts' and health checks'.
 */
export const mayRecordFullAccess = (caller: Caller): boolean =>
	!isLimited(caller) && caller.id !== ADMIN.id;

/** A name that reads as a parameter's, not a value put where a name goes: the MCP server's own test. */
const PARAMETER_NAME = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/;

/** The top-level names of each request's JSON body, as its operation read it. */
const BODY_KEYS = new WeakMap<Request, string[]>();

/**
 * A JSON body's top-level names noted against its request, as the
 * operation's own reader parses it, so its record names them without
 * reading the body again. Never a value; nothing for a body that is not an
 * object.
 *
 * And, being where every reader hands a body it has parsed, where one
 * holding a NUL is refused, once for every route (`nul.ts`, §3.6): after its
 * names are noted, so the refused request's record still has them.
 */
export function noteBody(request: Request, body: unknown): void {
	if (body !== null && typeof body === "object" && !Array.isArray(body)) {
		BODY_KEYS.set(request, Object.keys(body));
	}
	refuseNul(body);
}

/**
 * The query's parameters' names, then the body's fields' as its operation
 * read them, each once, as a tool call's arguments' are kept: any that does
 * not read as a name one `[redacted]`, twenty at most. Never their values.
 */
export function argKeysOf(url: URL, body: readonly string[] = []): string[] {
	const names = [...new Set([...url.searchParams.keys(), ...body])];
	const kept = names.filter((name) => PARAMETER_NAME.test(name));
	if (kept.length < names.length) kept.push("[redacted]");
	return kept.slice(0, MOST_ARG_KEYS);
}

/** The code an error's JSON says, where it says one. */
function codeOf(bytes: Uint8Array): string | null {
	try {
		const body = JSON.parse(new TextDecoder().decode(bytes)) as { code?: unknown };
		return typeof body?.code === "string" ? body.code.slice(0, 64) : null;
	} catch {
		return null;
	}
}

/**
 * A response as sent, and its size once it is: an error's read whole, being
 * small, for its code; a sized one's from its `content-length`; any other
 * counted as it streams, without holding it. A client that leaves early is
 * counted to where it left.
 */
async function measured(
	response: Response,
	thrownCode: string | null,
): Promise<{ response: Response; bytes: Promise<number>; code: string | null }> {
	if (response.status >= 400) {
		const bytes = new Uint8Array(await response.arrayBuffer());
		return {
			response: new Response(bytes, response),
			bytes: Promise.resolve(bytes.byteLength),
			code: thrownCode ?? codeOf(bytes) ?? `http_${response.status}`,
		};
	}
	const length = response.headers.get("content-length");
	if (!response.body || length !== null) {
		return { response, bytes: Promise.resolve(Number(length ?? 0)), code: null };
	}
	let bytes = 0;
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			bytes += chunk.byteLength;
			controller.enqueue(chunk);
		},
	});
	const sent = response.body.pipeTo(writable).then(
		() => bytes,
		() => bytes,
	);
	return { response: new Response(readable, response), bytes: sent, code: null };
}

export interface ApiCallRecording {
	request: Request;
	seen: RouteSeen;
	/** When it was asked, epoch ms, by the API's clock; and the wall clock's start, for `ms`. */
	at: number;
	started: number;
	response: Response;
	/** The code of an error thrown on the way, which the answer's body says too. */
	thrownCode: string | null;
	record: (project: string, call: AgentCall) => void;
	waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * The response, recorded once its last byte is sent: off the response path,
 * kept alive by `waitUntil`. A request no operation answered, or no
 * credential asked, or one not recorded, is answered as it was.
 */
export async function recordApiCall(r: ApiCallRecording): Promise<Response> {
	const { seen } = r;
	if (!seen.operation || !seen.caller || !seen.project) return r.response;
	if (!recorded(seen.caller) && !(await seen.fullAccess)) return r.response;
	const ms = Date.now() - r.started;
	const { response, bytes, code } = await measured(r.response, r.thrownCode);
	const status = response.status;
	const call: Omit<AgentCall, "bytes"> = {
		at: r.at,
		tool: seen.operation,
		via: "api",
		outcome: status >= 400 ? "error" : "ok",
		code: seen.escalated && status === 202 ? "approval_required" : code,
		status,
		ms,
		credential: seen.caller.id,
		template: seen.caller.template ?? null,
		auth: "token",
		client: null,
		client_version: null,
		user_agent: r.request.headers.get("user-agent")?.slice(0, 200) || null,
		protocol: null,
		arg_keys: argKeysOf(new URL(r.request.url), BODY_KEYS.get(r.request)),
	};
	const project = seen.project;
	const kept = bytes.then((sent) => {
		// Best effort, as a tool call's record is: never the request's failure.
		try {
			r.record(project, { ...call, bytes: sent });
		} catch (error) {
			console.error("a REST call not recorded", error instanceof Error ? error.message : "error");
		}
	});
	r.waitUntil?.(kept);
	return response;
}
