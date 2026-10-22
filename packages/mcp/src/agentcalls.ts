/**
 * The record of each tool call (API.md §5.48), what PostHog's MCP analytics
 * captures as `$mcp_tool_call` (`services/mcp/src/hono/tool-executor.ts` and
 * the `@posthog/mcp` SDK's `getToolInputProperties`, at `0899a94`): the tool,
 * how it ended and why, how long it took and how many bytes it answered, the
 * credential and its template, what the client says it is, and the
 * arguments' names, never their values nor the answer, which can hold
 * people's data and SQL. Kept in the project's library object, never as an
 * event, so it counts toward no quota and shows in no question.
 *
 * The server notes a call as it answers it and hands the note on once its
 * answer is written; the deployment keeps notes off the response path, a
 * batch a project at most every two seconds an isolate (`batchedCalls`).
 */

import type { AgentCall } from "@plovent/api";

type Json = Record<string, unknown>;

/** A call's record, and the project it was made of. */
export interface RecordedCall {
	project: string;
	call: AgentCall;
}

/** What the server knows of a call once it has answered it, before its size. */
export type CallNote = Omit<RecordedCall, "call"> & { call: Omit<AgentCall, "bytes"> };

/** At most this many argument names are kept, as PostHog's SDK keeps. */
export const MOST_ARG_KEYS = 20;

/** A name that reads as a parameter's, not a value someone put where a name goes. */
const PARAMETER_NAME = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/;

/**
 * The arguments' names as sent, as PostHog's `getToolInputProperties` keeps
 * them: those the tool declares first, then any other that reads as a
 * parameter's name; any other name is one `[redacted]`, as a name can be a
 * value put in the wrong place. At most 20.
 */
export function argKeys(args: unknown, declared: ReadonlySet<string>): string[] {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
	const names = Object.keys(args);
	const known = names.filter((name) => declared.has(name));
	const other = names.filter((name) => !declared.has(name));
	const kept = [...known, ...other.filter((name) => PARAMETER_NAME.test(name))];
	if (other.some((name) => !PARAMETER_NAME.test(name))) kept.push("[redacted]");
	return kept.slice(0, MOST_ARG_KEYS);
}

/** What the server saw of a call, once it answered it. */
export interface CallSeen {
	project: string;
	/** When it was asked, epoch ms, and how long it took. */
	at: number;
	ms: number;
	/** The tool's name and the arguments, as sent. */
	name: unknown;
	args: unknown;
	/** The names the tool by that name declares; null for no such tool. */
	declared: ReadonlySet<string> | null;
	/** Whether this token and deployment are offered it. */
	offered: boolean;
	/** Its result; null for a protocol error. */
	result: Json | null;
	/** What the API answered, where the call asked it. */
	answered?: { status: number; body: unknown };
	/** Why the server refused it before asking the API, where it did. */
	refusal?: string;
	credential: string;
	template: string | null;
	auth: "token" | "oauth";
	/** The request's `_meta`, where the client says what it is. */
	meta: unknown;
	userAgent: string | null;
	protocol: string | null;
}

/** How a call ended, and why: the API's `code` and status where it was asked, else the server's own. */
export function outcomeOf(seen: CallSeen): Pick<AgentCall, "outcome" | "code" | "status"> {
	const { result, answered } = seen;
	if (result === null) {
		const code =
			typeof seen.name !== "string"
				? "invalid_params"
				: seen.declared === null
					? "unknown_tool"
					: seen.offered
						? "invalid_params"
						: "not_offered";
		return { outcome: "error", code, status: null };
	}
	const status = answered?.status ?? null;
	// Asked of a person instead (§5.45): not a failure.
	if (status === 202) return { outcome: "ok", code: "approval_required", status };
	if (result.isError !== true) return { outcome: "ok", code: null, status };
	const body = answered?.body;
	const code =
		body !== null && typeof body === "object" && typeof (body as Json).code === "string"
			? ((body as Json).code as string).slice(0, 64)
			: answered
				? `http_${answered.status}`
				: (seen.refusal ?? "invalid_arguments");
	return { outcome: "error", code, status };
}

/** A string's first characters, or null for none. */
const clipped = (value: unknown, most: number): string | null =>
	typeof value === "string" && value !== "" ? value.slice(0, most) : null;

/** A call's note: what it was and how it ended, never what it asked or answered. */
export function noteOf(seen: CallSeen): CallNote {
	const meta =
		seen.meta !== null && typeof seen.meta === "object" ? (seen.meta as Json) : ({} as Json);
	const info = meta["io.modelcontextprotocol/clientInfo"];
	const client = info !== null && typeof info === "object" ? (info as Json) : {};
	return {
		project: seen.project,
		call: {
			at: seen.at,
			tool: typeof seen.name === "string" ? seen.name.slice(0, 64) : "",
			via: "mcp",
			...outcomeOf(seen),
			ms: seen.ms,
			credential: seen.credential,
			template: seen.template,
			auth: seen.auth,
			client: clipped(client.name, 64),
			client_version: clipped(client.version, 32),
			user_agent: clipped(seen.userAgent, 200),
			protocol: clipped(seen.protocol, 16),
			arg_keys: argKeys(seen.args, seen.declared ?? new Set()),
		},
	};
}

/**
 * Notes handed on in batches, each project's at most every `windowMs` an
 * isolate, or as soon as `most` wait: the first note of a batch keeps its
 * request alive (`waitUntil`) until the batch is written, so none is left
 * behind when the isolate goes. A batch that fails to be written is logged
 * and let go: the record is best effort, as endpoints' runs are.
 */
export function batchedCalls(
	write: (project: string, calls: AgentCall[]) => Promise<void>,
	options: { windowMs?: number; most?: number } = {},
) {
	const windowMs = options.windowMs ?? 2_000;
	const most = options.most ?? 100;
	const open = new Map<string, AgentCall[]>();
	const send = async (project: string, batch: AgentCall[]) => {
		try {
			await write(project, batch);
		} catch (error) {
			console.error(
				"agents' tool calls not recorded",
				error instanceof Error ? error.message : "error",
			);
		}
	};
	return (recorded: RecordedCall, waitUntil: (promise: Promise<unknown>) => void): void => {
		const { project, call } = recorded;
		const batch = open.get(project);
		if (batch) {
			batch.push(call);
			if (batch.length >= most) {
				open.delete(project);
				waitUntil(send(project, batch));
			}
			return;
		}
		const fresh = [call];
		open.set(project, fresh);
		waitUntil(
			new Promise((resolve) => setTimeout(resolve, windowMs)).then(() => {
				// Sent already, full; or a later batch's, which has its own timer.
				if (open.get(project) !== fresh) return;
				open.delete(project);
				return send(project, fresh);
			}),
		);
	};
}
