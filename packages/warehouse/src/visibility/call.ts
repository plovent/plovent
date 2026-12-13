/**
 * One call to an answer engine's provider (API.md §5.72), as every engine
 * makes it: a POST of JSON with a deadline, a throttled call tried again a
 * bounded number of times, and a call with no answer never sent again.
 *
 * - **A timed-out call is never sent again**: the provider may have run
 *   and billed it (PostHog's `post_live`, read at 91bf421).
 * - **Throttling is tried again**, at most three attempts, backing off
 *   from ten seconds or by `Retry-After` up to a minute; whether the
 *   engine is still on is asked after each wait, and one turned off during
 *   it sends nothing more.
 * - **Never the key in an error**: an error says a status and the
 *   provider's error type, never the request or a header.
 */

import type { SetupProblem } from "../ads/types.ts";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What a call needs: the network, a wait, and whether its engine is still on. */
export interface CallDeps {
	fetch: Fetch;
	wait: (ms: number) => Promise<void>;
	/** Asked after each wait, before the call is sent again. */
	stillOn: () => Promise<boolean>;
	/** How long a call may take, ms: 150 seconds unless given. */
	timeoutMs?: number;
}

/** How long a call may take unless given: DataForSEO's live endpoints answer within about two minutes. */
export const CALL_TIMEOUT_MS = 150_000;
export const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 10_000;
const RETRY_MAX_MS = 60_000;

export const TURNED_OFF = "engine_turned_off: the engine was turned off during the run";
export const TIMED_OUT =
	"timeout: no answer in time; not sent again, as the provider may have run and billed it";

/** What a POST came back as: a body, or why there is none, and a refusal for good where the provider said one. */
export type Sent =
	| { ok: true; status: number; body: unknown; attempts: number }
	| { ok: false; error: string; status?: number; body?: unknown; halt?: SetupProblem };

/** The wait `Retry-After` asks, ms, within a minute; null where it says none. */
function retryAfterMs(response: Response): number | null {
	const header = response.headers.get("retry-after");
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.min(RETRY_MAX_MS, Math.max(0, seconds * 1000));
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.min(RETRY_MAX_MS, Math.max(0, at - Date.now())) : null;
}

const isTimeout = (error: unknown) =>
	error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/**
 * POSTs `body` as JSON to `url`, tried again where `retry` says of an
 * answer (a status, or a body read as one), at most three attempts.
 */
export async function postJson(
	url: string,
	headers: Record<string, string>,
	body: unknown,
	deps: CallDeps,
	retry: (status: number, body: unknown) => boolean,
): Promise<Sent> {
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const last = attempt === MAX_ATTEMPTS - 1;
		let response: Response;
		try {
			response = await deps.fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
				redirect: "manual",
				signal: AbortSignal.timeout(deps.timeoutMs ?? CALL_TIMEOUT_MS),
			});
		} catch (error) {
			if (isTimeout(error)) return { ok: false, error: TIMED_OUT };
			// The class alone: a network error's text can carry the request. It may have been sent: not again.
			return { ok: false, error: `network: ${error instanceof Error ? error.name : "error"}` };
		}
		let parsed: unknown = null;
		let readable = true;
		try {
			parsed = await response.json();
		} catch (error) {
			if (isTimeout(error)) return { ok: false, error: TIMED_OUT };
			readable = false;
		}
		if (!last && retry(response.status, parsed)) {
			await deps.wait(retryAfterMs(response) ?? RETRY_BASE_MS * 2 ** attempt);
			if (!(await deps.stillOn())) return { ok: false, error: TURNED_OFF };
			continue;
		}
		if (!readable)
			return {
				ok: false,
				error: `invalid_response: http ${response.status}, the body is not JSON`,
				status: response.status,
			};
		return { ok: true, status: response.status, body: parsed, attempts: attempt + 1 };
	}
	throw new Error("unreachable: the last attempt returns");
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const numberOf = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

/** A provider's error as a line: its status and type, and its message cut short; never the request. */
export function providerError(provider: string, status: number, body: unknown): string {
	const error = isRecord(body) && isRecord(body.error) ? body.error : null;
	const type = error && typeof error.type === "string" ? error.type : null;
	const code = error && typeof error.code === "string" ? error.code : null;
	const message =
		error && typeof error.message === "string"
			? error.message.replace(/\s+/g, " ").slice(0, 160)
			: null;
	return [`${provider}_http_${status}`, type ?? code, message].filter(Boolean).join(": ");
}

/** A key refused: the provider asked no more by the run, and the connection told what to do. */
export function keyRefused(label: string, status: number): SetupProblem {
	return {
		code: "key_refused",
		message: `${label} refused the key (HTTP ${status})`,
		fix: `Give a working ${label} API key on the Connections page, or with PATCH /v0/ai_visibility/engines/{provider}.`,
	};
}
