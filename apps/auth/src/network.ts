/**
 * How the authorization server fetches a client's metadata document (CIMD):
 * a `client_id` is an HTTPS URL a client hosts, which this fetches. That is a
 * request to an address a stranger chose, so Better Auth asks its transport
 * to resolve the host once, refuse special-use addresses and pin the one it
 * checked, and refuse redirects.
 *
 * A Worker cannot pin an address: `fetch` resolves for itself. What stands in
 * for it here: a Worker's requests leave from Cloudflare's network, which
 * does not route them to private, loopback or link-local space, so a host
 * that resolves there cannot be reached; and before the request, the host's
 * answers are looked up over DNS-over-HTTPS and any special-use one refused,
 * as is a literal special-use address. Redirects are never followed, the
 * document is capped, read no further than its cap whatever length it says
 * or goes on sending, and so is the wait.
 */

import { isPublicRoutableHost } from "@better-auth/core/utils/host";

const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;
const DOH = "https://cloudflare-dns.com/dns-query";

async function answers(host: string, type: "A" | "AAAA"): Promise<string[]> {
	const url = `${DOH}?name=${encodeURIComponent(host)}&type=${type}`;
	const response = await fetch(url, {
		headers: { accept: "application/dns-json" },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new TypeError(`could not resolve ${host}`);
	const body = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
	const wanted = type === "A" ? 1 : 28;
	return (body.Answer ?? []).filter((a) => a.type === wanted).map((a) => a.data);
}

export async function fetchClientMetadataResource(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (url.protocol !== "https:")
		throw new TypeError("a client metadata document is fetched over HTTPS only");
	if (request.method !== "GET" && request.method !== "HEAD") {
		throw new TypeError("a client metadata document is fetched with GET or HEAD only");
	}
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const literal = /^[\d.]+$/.test(host) || host.includes(":");
	const addresses = literal
		? [host]
		: [...(await answers(host, "A")), ...(await answers(host, "AAAA"))];
	if (addresses.length === 0) throw new TypeError(`${host} has no address`);
	for (const address of addresses) {
		if (!isPublicRoutableHost(address))
			throw new TypeError(`${host} resolves to a special-use address`);
	}
	const response = await fetch(request, {
		redirect: "manual",
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	// Redirects go back to the caller, which refuses them.
	if (response.status >= 300 && response.status < 400) return response;
	const length = Number(response.headers.get("content-length") ?? 0);
	if (length > MAX_BYTES) {
		await response.body?.cancel();
		throw new TypeError("the client metadata document is too large");
	}
	return new Response(await capped(response), {
		status: response.status,
		headers: response.headers,
	});
}

/**
 * A response's body, read as it arrives and no further than `MAX_BYTES`:
 * past that the read is cancelled, so a body with no length, or more than
 * the one it said, is never held whole.
 */
async function capped(response: Response): Promise<Uint8Array<ArrayBuffer>> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_BYTES) {
			await reader.cancel();
			throw new TypeError("the client metadata document is too large");
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		body.set(chunk, at);
		at += chunk.byteLength;
	}
	return body;
}
