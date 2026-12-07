/**
 * Cloudflare's v4 API, as the installer calls it: one account, one OAuth
 * token, and every answer read from Cloudflare's envelope. A refusal keeps
 * its status and codes, so a step can tell "not there yet" from "not
 * allowed" from "try again".
 */

import { CloudflareError } from "../cloudflare.ts";

export const API = "https://api.cloudflare.com/client/v4";
export const CATALOG = "https://catalog.cloudflarestorage.com";

/** "Script startup exceeded CPU time limit": a Worker's upload refused at validation. */
export const STARTUP_LIMIT = 10021;

/** Cloudflare said no: its status, its error codes and its first message. */
export class ApiError extends CloudflareError {
	readonly status: number;
	readonly codes: readonly number[];
	readonly path: string;
	/** How long Cloudflare said to wait before asking again (`Retry-After`), where it said. */
	readonly retryAfterMs: number | undefined;

	constructor(
		status: number,
		codes: readonly number[],
		message: string,
		path: string,
		retryAfterMs?: number,
	) {
		super(message);
		this.status = status;
		this.codes = codes;
		this.path = path;
		this.retryAfterMs = retryAfterMs;
	}

	/**
	 * Whether another try could go differently: Cloudflare busy, rate limiting, or
	 * an upload refused for its startup's CPU time, which Cloudflare measures anew
	 * at each upload and which the same bundle passes most times and fails some
	 * (two of fourteen uploads of the main Worker on 2026-12-07, at 387 to 599 ms
	 * when it passed).
	 */
	get passing() {
		return this.status === 429 || this.status >= 500 || this.codes.includes(STARTUP_LIMIT);
	}

	/** Whether the thing asked for isn't there. */
	get missing() {
		return this.status === 404;
	}
}

interface Envelope<T> {
	success: boolean;
	result: T;
	errors?: { code: number; message: string }[];
}

export interface Rest {
	readonly accountId: string;
	/** `path` under the account, e.g. `/r2/buckets`. */
	get<T>(path: string): Promise<T>;
	/** As `get`, null where Cloudflare says it isn't there. */
	find<T>(path: string): Promise<T | null>;
	/**
	 * As `get`, for a list Cloudflare gives a page at a time, as an account's
	 * tokens: every page of it, `path` without its paging.
	 */
	all<T>(path: string): Promise<T[]>;
	post<T>(path: string, body?: unknown): Promise<T>;
	put<T>(path: string, body: unknown): Promise<T>;
	patch<T>(path: string, body: unknown): Promise<T>;
	delete<T>(path: string): Promise<T>;
	/** A multipart body, as a Worker's upload is. */
	form<T>(
		method: "PUT" | "POST",
		path: string,
		form: FormData,
		headers?: Record<string, string>,
	): Promise<T>;
	/**
	 * Basin's catalog, over Iceberg REST rather than the v4 API: `path` under
	 * the account's catalog endpoint, e.g. `/<bucket>/v1/config`.
	 */
	catalog<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T>;
	/** A call outside the account, as the assets upload is, with a token of its own. */
	raw<T>(url: string, init: RequestInit): Promise<T>;
	/** `path` under `/zones`, the account's domains', with the same token: `?name=…`, `/<id>/workers/routes`. */
	zone: <T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<T>;
}

/** How many of a list are asked for at a time, and the most pages read of one. */
const PER_PAGE = 50;
const MOST_PAGES = 40;

export function rest(token: string, accountId: string, fetcher: typeof fetch = fetch): Rest {
	const send = async <T>(url: string, init: RequestInit, path: string): Promise<T> => {
		let response: Response;
		try {
			response = await fetcher(url, init);
		} catch (error) {
			// No answer at all reads as Cloudflare busy: worth another try.
			throw new ApiError(
				503,
				[],
				`Cloudflare didn't answer: ${error instanceof Error ? error.message : String(error)}`,
				path,
			);
		}
		// Some calls, as disabling a catalog, say yes with nothing at all.
		if (response.status === 204) return undefined as T;
		const body = (await response.json().catch(() => null)) as Envelope<T> | null;
		if (!response.ok || !body?.success) {
			const first = body?.errors?.[0];
			const after = Number(response.headers.get("retry-after"));
			throw new ApiError(
				response.status,
				body?.errors?.map((error) => error.code) ?? [],
				first?.message ?? `Cloudflare answered ${response.status}`,
				path,
				Number.isFinite(after) && after > 0 ? after * 1000 : undefined,
			);
		}
		return body.result;
	};
	const call = <T>(
		method: string,
		path: string,
		body?: unknown,
		under = `/accounts/${accountId}`,
	) =>
		send<T>(
			`${API}${under}${path}`,
			{
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
					...(body === undefined ? {} : { "Content-Type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			},
			path,
		);
	return {
		accountId,
		get: (path) => call("GET", path),
		find: async <T>(path: string) => {
			try {
				return await call<T>("GET", path);
			} catch (error) {
				if (error instanceof ApiError && error.missing) return null;
				throw error;
			}
		},
		all: async <T>(path: string) => {
			const found: T[] = [];
			for (let page = 1; page <= MOST_PAGES; page++) {
				const some = await call<T[]>(
					"GET",
					`${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`,
				);
				found.push(...some);
				// A page short of full is the last.
				if (some.length < PER_PAGE) break;
			}
			return found;
		},
		post: (path, body) => call("POST", path, body),
		put: (path, body) => call("PUT", path, body),
		patch: (path, body) => call("PATCH", path, body),
		delete: (path) => call("DELETE", path),
		zone: (method, path, body) => call(method, path, body, "/zones"),
		form: (method, path, form, headers = {}) =>
			send(
				`${API}/accounts/${accountId}${path}`,
				{
					method,
					headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...headers },
					body: form,
				},
				path,
			),
		catalog: async <T>(method: string, path: string, payload?: unknown) => {
			let response: Response;
			try {
				response = await fetcher(`${CATALOG}/${accountId}${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/json",
						...(payload === undefined ? {} : { "Content-Type": "application/json" }),
					},
					...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
				});
			} catch (error) {
				throw new ApiError(
					503,
					[],
					`The catalog didn't answer: ${error instanceof Error ? error.message : String(error)}`,
					path,
				);
			}
			if (response.status === 204) return undefined as T;
			const body = (await response.json().catch(() => null)) as
				| (T & { error?: { message?: string } })
				| null;
			if (!response.ok)
				throw new ApiError(
					response.status,
					[],
					body?.error?.message ?? `The catalog answered ${response.status}`,
					path,
				);
			return body as T;
		},
		raw: (url, init) => send(url, init, new URL(url).pathname),
	};
}
