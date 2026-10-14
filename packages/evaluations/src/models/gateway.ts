/**
 * Cloudflare AI Gateway in front of a provider (API.md §5.43): where the
 * deployment names a gateway (`AI_GATEWAY`), each provider's calls go to
 * the gateway's endpoint for it rather than the provider's own, so the
 * gateway's logs, rate limits, retries and spend limits apply. The gateway
 * forwards the key a request carries unchanged; an authenticated gateway
 * also wants its token (`AI_GATEWAY_TOKEN`) as `cf-aig-authorization`.
 * Payloads are not logged: an evaluation reads whole conversations.
 *
 * The endpoint comes from the binding (`env.AI.gateway(id).getUrl(provider)`),
 * which knows the account: `https://gateway.ai.cloudflare.com/v1/{account}/
 * {gateway}/{provider}`. Workers AI goes through the binding's own
 * `gateway` option instead (`workers-ai.ts`).
 */

import type { ModelTransport } from "./types.ts";

/** AI Gateway's name for each provider that can sit behind it; `openai_compatible` cannot. */
export const GATEWAY_PROVIDERS: Readonly<Record<string, string>> = {
	openai: "openai",
	anthropic: "anthropic",
	gemini: "google-ai-studio",
	azure_openai: "azure-openai",
	openrouter: "openrouter",
};

export interface Endpoint {
	/** The base URL requests are made under, without a trailing slash. */
	base: string;
	/** Headers the gateway reads: its token, and logging off. None without a gateway. */
	headers: Record<string, string>;
	/** Whether the call goes through the gateway. */
	gateway: boolean;
}

/**
 * Where a provider's calls go: the gateway's endpoint for it, where the
 * transport names a gateway and the provider can sit behind one; else
 * `direct`, the provider's own.
 */
export async function providerEndpoint(
	transport: ModelTransport,
	provider: string,
	direct: string,
): Promise<Endpoint> {
	const name = GATEWAY_PROVIDERS[provider];
	const { gateway, ai } = transport;
	if (!gateway || !name || !ai?.gateway)
		return { base: direct.replace(/\/+$/, ""), headers: {}, gateway: false };
	const base = (await ai.gateway(gateway.id).getUrl(name)).replace(/\/+$/, "");
	return { base, headers: gatewayHeaders(transport), gateway: true };
}

/** The headers a call through the gateway sends: its token where it has one, and no logging. */
export function gatewayHeaders(transport: ModelTransport): Record<string, string> {
	const headers: Record<string, string> = { "cf-aig-collect-log": "false" };
	if (transport.gateway?.token)
		headers["cf-aig-authorization"] = `Bearer ${transport.gateway.token}`;
	return headers;
}

/** The `gateway` option of the `AI` binding's `run`, where the transport names one: logs off. */
export const bindingGateway = (
	transport: ModelTransport,
): { gateway: { id: string; collectLog: boolean } } | undefined =>
	transport.gateway ? { gateway: { id: transport.gateway.id, collectLog: false } } : undefined;
