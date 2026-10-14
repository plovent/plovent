/**
 * The network, as the model adapters' tests stand it in: a `fetch` that
 * answers from a list and records each request as it was sent, where
 * PostHog's tests patch the SDK's client; the `AI` binding's gateway,
 * answering its endpoint as `env.AI.gateway(id).getUrl(provider)` does; and
 * PostHog's test models as response formats.
 */

import { StructuredOutputParseError } from "./errors.ts";
import { isRecord } from "./structured.ts";
import type { AiBinding, ModelTransport, ResponseFormat } from "./types.ts";

/** A request as `fetch` was asked to send it: header names lowercased, a JSON body parsed. */
export interface SentRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
	redirect: string | undefined;
}

/** What one `fetch` call answers: a response, a failure to throw, or a function of the request. */
export type Reply = Response | Error | ((request: SentRequest) => Response | Promise<Response>);

function recorded(url: string, init: RequestInit): SentRequest {
	const headers: Record<string, string> = {};
	new Headers(init.headers).forEach((value, name) => {
		headers[name] = value;
	});
	let body: unknown;
	if (typeof init.body === "string") {
		try {
			body = JSON.parse(init.body);
		} catch {
			body = init.body;
		}
	}
	return { url, method: init.method ?? "GET", headers, body, redirect: init.redirect };
}

/** A transport whose `fetch` answers `replies` in turn; `sent` holds what it was asked. */
export function stubTransport(
	replies: readonly Reply[],
	extra: Omit<ModelTransport, "fetch"> = {},
): { transport: ModelTransport; sent: SentRequest[] } {
	const sent: SentRequest[] = [];
	const queue = [...replies];
	const transport: ModelTransport = {
		...extra,
		fetch: async (url, init) => {
			const request = recorded(url, init);
			sent.push(request);
			const reply = queue.shift();
			if (reply === undefined) throw new Error(`No reply left for ${request.method} ${url}`);
			if (reply instanceof Error) throw reply;
			if (typeof reply === "function") return reply(request);
			return reply;
		},
	};
	return { transport, sent };
}

export const jsonResponse = (
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

/** A provider's error answer, OpenAI's shape: `{"error": {"message": ..., ...}}`. */
export const errorResponse = (
	status: number,
	message: string,
	extra: Record<string, unknown> = {},
	headers: Record<string, string> = {},
): Response => jsonResponse({ error: { message, ...extra } }, status, headers);

/** A chat completion's body, one choice. */
export function chatCompletion(
	content: string | null,
	options: { finishReason?: string; refusal?: string | null; usage?: unknown } = {},
): Record<string, unknown> {
	return {
		id: "chatcmpl-fixture",
		object: "chat.completion",
		created: 0,
		model: "gpt-5-mini",
		choices: [
			{
				index: 0,
				finish_reason: options.finishReason ?? "stop",
				message: { role: "assistant", content, refusal: options.refusal ?? null },
			},
		],
		usage:
			options.usage === undefined
				? {
						prompt_tokens: 10,
						completion_tokens: 5,
						total_tokens: 15,
						prompt_tokens_details: { cached_tokens: 3 },
					}
				: options.usage,
	};
}

/** A body that arrives in pieces and never ends: an endpoint that drips. */
export const drippingResponse = (headers: Record<string, string> = {}): Response =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(" "));
			},
		}),
		{ status: 200, headers: { "content-type": "application/json", ...headers } },
	);

/** Where the stubbed gateway puts a provider: AI Gateway's URL for the account's gateway `evals`. */
export const GATEWAY_BASE = "https://gateway.ai.cloudflare.com/v1/account-id/evals";

/** A deployment that names AI Gateway `evals`, with a token unless told otherwise. */
export function gatewayed(token: string | null = "gateway-token"): Omit<ModelTransport, "fetch"> {
	const ai: AiBinding = {
		run: () => Promise.reject(new Error("The binding's run is not used here")),
		gateway: (id) => ({
			getUrl: (provider) =>
				Promise.resolve(`https://gateway.ai.cloudflare.com/v1/account-id/${id}/${provider ?? ""}`),
		}),
	};
	return { ai, gateway: token === null ? { id: "evals" } : { id: "evals", token } };
}

/** PostHog's `_Verdict(BaseModel): verdict: bool`, its `model_json_schema()` as pydantic writes it. */
export const Verdict: ResponseFormat<{ verdict: boolean }> = {
	name: "_Verdict",
	schema: {
		properties: { verdict: { title: "Verdict", type: "boolean" } },
		required: ["verdict"],
		title: "_Verdict",
		type: "object",
	},
	parse(value) {
		if (!isRecord(value) || typeof value.verdict !== "boolean")
			throw new StructuredOutputParseError(
				"1 validation error for _Verdict\nverdict\n  Field required",
			);
		return { verdict: value.verdict };
	},
};

/**
 * PostHog's `_VerdictWithNA`: `applicable: bool`, `verdict: bool | None =
 * None`, and a validator a JSON schema cannot say — a verdict is required
 * when the generation is applicable.
 */
export const VerdictWithNA: ResponseFormat<{ applicable: boolean; verdict: boolean | null }> = {
	name: "_VerdictWithNA",
	schema: {
		properties: {
			applicable: { title: "Applicable", type: "boolean" },
			verdict: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, title: "Verdict" },
		},
		required: ["applicable"],
		title: "_VerdictWithNA",
		type: "object",
	},
	parse(value) {
		if (!isRecord(value) || typeof value.applicable !== "boolean")
			throw new StructuredOutputParseError("1 validation error for _VerdictWithNA");
		const verdict = typeof value.verdict === "boolean" ? value.verdict : null;
		if (value.applicable && verdict === null)
			throw new StructuredOutputParseError(
				"1 validation error for _VerdictWithNA\n  Value error, verdict is required when applicable is true",
			);
		return { applicable: value.applicable, verdict };
	},
};
