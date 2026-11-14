/**
 * `/flags` v3 asked by a server rendering a page, so the page can start with
 * the flags it was rendered with (`FlagsBootstrap.response`): in a
 * TanStack Start or Astro server, a Worker, or anything with `fetch`.
 *
 * It asks as the browser would (`evaluation_runtime: "client"`), so flags for
 * the browser alone are among them, and it imports nothing of the browser
 * client.
 */

import type { FlagsResponse } from "./types.ts";

export interface FetchFlagsOptions {
	/** The deployment's PostHog origin, as the client's `apiHost`: `https://<host>/posthog`. */
	apiHost: string;
	/** The project token, as the client's. */
	projectToken: string;
	/** Who the flags are for: the visitor the page is rendered for. */
	distinctId: string;
	/** Person properties to evaluate with, over the stored person's. */
	personProperties?: Record<string, unknown>;
	/** Group memberships, by group type, as `$groups`. */
	groups?: Record<string, string>;
	/** Group properties by group type. */
	groupProperties?: Record<string, Record<string, unknown>>;
	/** Only these flags, and what they depend on. */
	flagKeys?: readonly string[];
	/** Only flags sharing one of these tags. */
	evaluationContexts?: readonly string[];
	/**
	 * Leave the `$geoip_*` properties out rather than have Plovent fill them
	 * from where the request came from, which on a server is the server.
	 */
	disableGeoip?: boolean;
	/**
	 * The visitor's sealed cookieless visit, from their identity cookie
	 * (`IdentityCookie.cookielessCarry`): the page then answers as their
	 * browser does, with the buckets of the visit they said yes on (API.md §5.46).
	 */
	cookielessCarry?: string;
	/**
	 * The page the flags are for, Plovent's `page` (FLAGS.md §3): its URL,
	 * referrer and whether the visitor was here before, from which the
	 * deployment works out its `$request.*` properties. A server's request is
	 * not the visitor's, so nothing else of it is read: what the server read
	 * of the visitor's own request goes in `personProperties`.
	 */
	page?: { url?: string; referrer?: string; returning?: boolean };
	/** Abort after this many milliseconds. Default 3000. */
	timeoutMs?: number;
	/** The `fetch` to use; the global one by default. */
	fetch?: typeof globalThis.fetch;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The flags `distinctId` gets, or undefined where `/flags` could not be asked
 * or did not answer v3: the page then loads them in the browser, as without
 * a bootstrap. Never throws.
 */
export async function fetchFlags(options: FetchFlagsOptions): Promise<FlagsResponse | undefined> {
	const fetcher = options.fetch ?? globalThis.fetch;
	if (typeof fetcher !== "function" || !options.projectToken || !options.distinctId) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL("./flags/?v=3", `${options.apiHost.replace(/\/+$/, "")}/`);
	} catch {
		return undefined;
	}
	const body: Record<string, unknown> = {
		token: options.projectToken,
		distinct_id: options.distinctId,
		evaluation_runtime: "client",
		...(options.personProperties ? { person_properties: options.personProperties } : {}),
		...(options.groups ? { groups: options.groups } : {}),
		...(options.groupProperties ? { group_properties: options.groupProperties } : {}),
		...(options.flagKeys ? { flag_keys: options.flagKeys } : {}),
		...(options.evaluationContexts?.length
			? { evaluation_contexts: options.evaluationContexts }
			: {}),
		...(options.disableGeoip ? { geoip_disable: true } : {}),
		...(options.cookielessCarry ? { cookieless_carry: options.cookielessCarry } : {}),
		...(options.page ? { page: options.page } : {}),
	};
	const controller = typeof AbortController === "function" ? new AbortController() : undefined;
	const timer = controller
		? setTimeout(() => controller.abort(), options.timeoutMs ?? 3000)
		: undefined;
	try {
		const response = await fetcher(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			...(controller ? { signal: controller.signal } : {}),
		});
		if (response.status !== 200) {
			return undefined;
		}
		const json: unknown = await response.json();
		return isRecord(json) && isRecord(json.flags) ? (json as unknown as FlagsResponse) : undefined;
	} catch {
		return undefined;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** Where a server-rendered page leaves its bootstrap for the client: `window.__PLOVENT_BOOTSTRAP__`. */
export const BOOTSTRAP_GLOBAL = "__PLOVENT_BOOTSTRAP__";

/**
 * A script's text that leaves `value` where the client and the flags
 * extension read it as they start (`window.__PLOVENT_BOOTSTRAP__`), for a
 * server to put in the page's head. Safe to inline: `<`, U+2028 and U+2029
 * are escaped, so nothing in it ends the script.
 */
export function bootstrapScript(value: unknown): string {
	const json = JSON.stringify(value ?? null)
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
	return `window.${BOOTSTRAP_GLOBAL}=${json};`;
}
