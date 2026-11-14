/**
 * A change request at the MCP endpoint (API.md §5.45 and §9): what the agent
 * policy refused a tool's call, asked of a person instead. The API answers
 * the call 202 with the request; here it becomes, for a 2026-07-28 client
 * that takes URL elicitation, an `InputRequiredResult` (multi round-trip
 * requests): the client shows its user the approval page, and retries the
 * call with the request state this endpoint signed. The retry reads what came
 * of the request, and never makes the call again: a person's approval made
 * it, as theirs. Any other client is told the page in the tool's result.
 *
 * The request state is attacker-controlled input (MRTR's server
 * requirements): it is signed with HMAC-SHA-256 under a key derived from the
 * deployment's secret, and bound to the principal, the tool and a digest of
 * its arguments, and to the request's expiry. A request is used once on the
 * server's side, whatever the state.
 */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** What a 202 from the API says: the request, and where a person decides it. */
export interface ApprovalRequired {
	approval_required: true;
	detail: string;
	/** What the policy held, as a refusal says it: its status, code, words and every blocker. */
	refused?: { status?: number; code: string; detail: string; blockers?: unknown[] };
	request: {
		id: number;
		status: string;
		expires_at: string;
		approve_url: string | null;
		item_key: string;
		refused: { code: string; detail: string };
	};
}

export const isApprovalRequired = (body: unknown): body is ApprovalRequired =>
	isObject(body) && body.approval_required === true && isObject(body.request);

/** What answering a tool's call about a request needs. */
export interface ApprovalCall {
	/** Whether the request speaks 2026-07-28, where results may ask for input. */
	modern: boolean;
	/** The client's capabilities, from the request's `_meta`. */
	capabilities: Json | undefined;
	/** Who is calling: the request state is theirs alone. */
	principal: string;
	/** The deployment's secret the state is signed under; without one, no state is made. */
	secret: string | undefined;
	tool: string;
	args: Json;
	/** A request read through the API, as the caller. */
	read(id: number): Promise<{ status: number; body: unknown }>;
	now(): number;
}

/** Whether the client takes URL elicitation: it says so in its capabilities. */
function takesUrl(capabilities: Json | undefined): boolean {
	const elicitation = capabilities?.elicitation;
	return isObject(elicitation) && isObject(elicitation.url);
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(text: string): Uint8Array {
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

const keys = new Map<string, Promise<CryptoKey>>();

/** The state's key: HKDF of the deployment's secret, for this use only. */
function stateKey(secret: string): Promise<CryptoKey> {
	let key = keys.get(secret);
	if (!key) {
		key = crypto.subtle
			.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
			.then((material) =>
				crypto.subtle.deriveKey(
					{
						name: "HKDF",
						hash: "SHA-256",
						salt: encoder.encode("plovent"),
						info: encoder.encode("mcp request state v1"),
					},
					material,
					{ name: "HMAC", hash: "SHA-256", length: 256 },
					false,
					["sign", "verify"],
				),
			);
		keys.set(secret, key);
	}
	return key;
}

/** A digest of a tool's arguments: what binds the state to the call it was made for. */
async function digestOf(tool: string, args: Json): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([tool, args])));
	return base64url(new Uint8Array(bytes));
}

interface State {
	v: 1;
	/** The change request. */
	r: number;
	/** The principal. */
	p: string;
	/** The call's digest. */
	d: string;
	/** Until when, epoch ms: the request's expiry. */
	x: number;
}

async function signState(secret: string, state: State): Promise<string> {
	const payload = base64url(encoder.encode(JSON.stringify(state)));
	const signature = await crypto.subtle.sign(
		"HMAC",
		await stateKey(secret),
		encoder.encode(payload),
	);
	return `${payload}.${base64url(new Uint8Array(signature))}`;
}

/** The state as signed, if it verifies, is the caller's, for this call, and has not lapsed; else why not. */
async function readState(call: ApprovalCall, given: string): Promise<State | string> {
	if (!call.secret) return "this endpoint keeps no request state";
	const [payload, signature, extra] = given.split(".");
	if (!payload || !signature || extra !== undefined)
		return "the request state is not one this endpoint made";
	let valid = false;
	try {
		valid = await crypto.subtle.verify(
			"HMAC",
			await stateKey(call.secret),
			unbase64url(signature),
			encoder.encode(payload),
		);
	} catch {
		valid = false;
	}
	if (!valid) return "the request state failed verification";
	let state: State;
	try {
		state = JSON.parse(new TextDecoder().decode(unbase64url(payload))) as State;
	} catch {
		return "the request state failed verification";
	}
	if (state.v !== 1 || typeof state.r !== "number") return "the request state failed verification";
	if (state.p !== call.principal) return "the request state was made for another caller";
	if (state.d !== (await digestOf(call.tool, call.args)))
		return "the request state was made for another call: retry the same tool with the same arguments";
	if (state.x <= call.now()) return "the request state has lapsed: its change request expired";
	return state;
}

/** A tool's result saying so, to the model. */
const told = (text: string, isError = true): Json => ({
	content: [{ type: "text", text }],
	isError,
});

/**
 * A writing tool's refusal, said to the model and kept for its code: the
 * policy's `refused` (`agent_guardrail_breached`, `agent_rollout_ceiling`, …)
 * and the change request a person decides, in `structuredContent`, as the
 * tool's output schema allows a refusal (`REFUSED_ANSWER`, §5.45).
 */
const toldRefused = (
	text: string,
	refused: { code: string; detail: string; status?: number; blockers?: unknown[] },
	request: { id: number; status: string; approve_url?: string | null; expires_at?: string },
): Json => {
	const structured = {
		refused,
		change_request: {
			id: request.id,
			status: request.status,
			...(request.approve_url === undefined ? {} : { approve_url: request.approve_url }),
			...(request.expires_at === undefined ? {} : { expires_at: request.expires_at }),
		},
	};
	// The words, then what they say as the structure says it: one shape, a refusal's.
	return {
		content: [{ type: "text", text: `${text} ${JSON.stringify(structured)}` }],
		structuredContent: structured,
		isError: true,
	};
};

/** The URL elicitation that shows the person the approval page. */
function asking(required: ApprovalRequired["request"], url: string): Json {
	return {
		method: "elicitation/create",
		params: {
			mode: "url",
			url,
			message: `An agent asks to change ${required.item_key}, past what this project lets agents do alone: ${required.refused.detail} Open Plovent's page to approve or deny it, then return here.`,
		},
	};
}

/**
 * A tool's call the policy refused, answered with its change request: an
 * `InputRequiredResult` where the client can show the page, else the page
 * in the tool's result.
 */
export async function approvalNeeded(call: ApprovalCall, body: ApprovalRequired): Promise<Json> {
	const { request } = body;
	const url = request.approve_url;
	if (call.modern && url && call.secret && takesUrl(call.capabilities)) {
		const expires = Date.parse(request.expires_at);
		const state = await signState(call.secret, {
			v: 1,
			r: request.id,
			p: call.principal,
			d: await digestOf(call.tool, call.args),
			x: Number.isFinite(expires) ? expires : call.now() + 15 * 60_000,
		});
		return {
			resultType: "input_required",
			inputRequests: { approval: asking(request, url) },
			requestState: state,
		};
	}
	// Not made, and nothing to retry: the person decides on the page, and `change_requests` with its `id` says what came of it.
	return toldRefused(
		`${body.detail} This is not a failed call: do not retry it. Change request ${request.id} waits for a person.`,
		isObject(body.refused) && typeof body.refused.code === "string"
			? body.refused
			: request.refused,
		request,
	);
}

/**
 * A retry of a call whose request a person was shown: what came of the
 * request. Made: its route's own answer, as the tool's result. Waiting: the
 * page again, unless the person declined to open it. Denied, expired or
 * failed: said so. The call itself is never made again here.
 */
export async function approvalRetried(
	call: ApprovalCall,
	given: string,
	responses: unknown,
): Promise<Json | { invalid: string }> {
	const state = await readState(call, given);
	if (typeof state === "string") return { invalid: state };
	const read = await call.read(state.r);
	if (read.status !== 200 || !isObject(read.body)) {
		return told(`change request ${state.r} could not be read: the API answered ${read.status}`);
	}
	const request = read.body as Json & {
		status: string;
		approve_url: string | null;
		expires_at: string;
		item_key: string;
		refused: { code: string; detail: string };
		decided_by: { label: string } | null;
		note: string | null;
		outcome: string | null;
		result: { status: number; body: unknown } | null;
	};
	const by = request.decided_by ? ` by ${request.decided_by.label}` : "";
	const said = request.note ? ` They said: ${request.note}` : "";
	switch (request.status) {
		case "applied": {
			const answer = request.result?.body;
			return {
				content: [
					{
						type: "text",
						text: `Approved${by} and made, as theirs.${said} ${JSON.stringify(answer ?? null)}`,
					},
				],
				...(isObject(answer) ? { structuredContent: answer } : {}),
				isError: false,
			};
		}
		case "applying":
			return toldRefused(
				`Change request ${state.r} was approved${by} and is being made: retry in a moment.`,
				request.refused,
				{ id: state.r, status: request.status },
			);
		case "denied":
			return toldRefused(
				`Not made: change request ${state.r} was denied${by}.${said}`,
				request.refused,
				{ id: state.r, status: request.status },
			);
		case "expired":
			return toldRefused(
				`Not made: change request ${state.r} expired before a person decided it.`,
				request.refused,
				{ id: state.r, status: request.status },
			);
		case "failed":
			return toldRefused(
				`Not made: change request ${state.r} was approved${by}, and could not be made: ${request.outcome ?? "it failed"}.`,
				request.refused,
				{ id: state.r, status: request.status },
			);
		default: {
			const answer = isObject(responses) ? responses.approval : undefined;
			const action = isObject(answer) ? answer.action : undefined;
			if (action === "decline" || action === "cancel" || !request.approve_url) {
				return toldRefused(
					`Not made yet: change request ${state.r} waits for a person until ${request.expires_at}.${request.approve_url ? ` It can still be approved at ${request.approve_url}.` : ""} This is not a failed call: do not make it again.`,
					request.refused,
					{
						id: state.r,
						status: request.status,
						approve_url: request.approve_url,
						expires_at: request.expires_at,
					},
				);
			}
			// Still waiting: the page again, for when the person has decided.
			return {
				resultType: "input_required",
				inputRequests: {
					approval: asking(
						{
							id: state.r,
							status: request.status,
							expires_at: request.expires_at,
							approve_url: request.approve_url,
							item_key: request.item_key,
							refused: request.refused,
						},
						request.approve_url,
					),
				},
				requestState: given,
			};
		}
	}
}
