/**
 * Sends events to Plovent from a server or a Worker: Capture V1, Plovent's
 * own wire (API.md §2), over `fetch` alone, so the same code runs in workerd,
 * Node and Bun. Events captured together wait a moment and go out as one
 * batch; a Worker passes its `waitUntil` so the send outlives the response.
 *
 * A send that fails is retried twice, and only the events Plovent asked to
 * have back; then it is given up and reported to `onError`. Analytics must
 * never break the app, so nothing here throws at the caller.
 */

/** An event to send: its time and id are filled in where absent. */
export interface CaptureEvent {
	event: string;
	distinct_id: string;
	properties: Record<string, unknown>;
	/** When it happened, RFC 3339: the moment it is captured, unless said. */
	timestamp?: string;
	/** Its id, which makes a resend safe: a fresh UUID, unless said. */
	uuid?: string;
}

export interface CaptureOptions {
	/** The deployment: `https://analytics.example.com`. */
	host: string;
	/** The project's token, `phc_…`. */
	token: string;
	/** `fetch` to send with, such as a Service Binding's: the global one, unless said. */
	fetch?: (request: Request) => Promise<Response>;
	/** A Worker's `ctx.waitUntil`, so a send outlives the response. */
	waitUntil?: (promise: Promise<unknown>) => void;
	/** Where a send that failed is reported: nowhere, unless said. */
	onError?: (error: unknown) => void;
	/** How long events wait to go out together, in milliseconds: 25, unless said. */
	delayMs?: number;
}

export const SDK_NAME = "plovent-openfeature";
/** The package's version (package.json), as each send names it. */
export const SDK_VERSION = "0.1.1";

/** Capture V1's path under a deployment (API.md §2). */
export const CAPTURE_PATH = "/posthog/i/v1/analytics/events";

/** Events a request carries at most: well under V1's 10 MiB for exposures. */
const BATCH_LIMIT = 500;
const ATTEMPTS = 3;
/** The longest a retry waits, `Retry-After` included: a Worker's `waitUntil` is short. */
const MAX_RETRY_DELAY_MS = 2_000;

/** An event as V1 carries it. */
interface WireEvent {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/** A send Plovent refused outright: not worth retrying. */
export class CaptureError extends Error {
	readonly status: number;
	constructor(status: number, detail: string) {
		super(`Plovent refused the events with ${status}: ${detail}`);
		this.name = "CaptureError";
		this.status = status;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long to wait before attempt `attempt + 1`: `Retry-After`, else doubling from 250 ms. */
function retryDelay(response: Response | null, attempt: number): number {
	const after = Number(response?.headers.get("retry-after"));
	const ms = Number.isFinite(after) && after > 0 ? after * 1000 : 250 * 2 ** (attempt - 1);
	return Math.min(ms, MAX_RETRY_DELAY_MS);
}

/** The events V1 asked to have back: those whose result is `retry`. */
async function retriesOf(response: Response, sent: WireEvent[]): Promise<WireEvent[]> {
	let answer: unknown;
	try {
		answer = await response.json();
	} catch {
		return [];
	}
	const results =
		typeof answer === "object" && answer !== null && "results" in answer
			? (answer.results as Record<string, { result?: unknown } | undefined>)
			: {};
	return sent.filter((event) => results[event.uuid]?.result === "retry");
}

export class CaptureClient {
	readonly #url: string;
	readonly #options: CaptureOptions;
	readonly #fetch: (request: Request) => Promise<Response>;
	readonly #queue: WireEvent[] = [];
	#sending: Promise<void> | null = null;

	constructor(options: CaptureOptions) {
		if (!/^https?:\/\/[^/]/.test(options.host)) {
			throw new TypeError(
				"`host` is the deployment's URL, such as `https://analytics.example.com`",
			);
		}
		if (options.token.trim() === "") throw new TypeError("`token` is the project's token");
		this.#url = `${options.host.replace(/\/+$/, "")}${CAPTURE_PATH}`;
		this.#options = options;
		this.#fetch = options.fetch ?? ((request) => fetch(request));
	}

	/** Queues an event: it goes out with whatever else is captured in the next moment. */
	capture(event: CaptureEvent): void {
		this.#queue.push({
			event: event.event,
			uuid: event.uuid ?? crypto.randomUUID(),
			distinct_id: event.distinct_id,
			timestamp: event.timestamp ?? new Date().toISOString(),
			properties: event.properties,
		});
		if (this.#sending) return;
		this.#sending = this.#sendSoon();
		this.#options.waitUntil?.(this.#sending);
	}

	/** Sends what is waiting now; resolves once it has gone, or been given up. */
	async flush(): Promise<void> {
		while (this.#sending || this.#queue.length > 0) {
			this.#sending ??= this.#sendAll();
			await this.#sending;
		}
	}

	async #sendSoon(): Promise<void> {
		await sleep(this.#options.delayMs ?? 25);
		await this.#sendAll();
	}

	async #sendAll(): Promise<void> {
		try {
			while (this.#queue.length > 0) {
				try {
					await this.#send(this.#queue.splice(0, BATCH_LIMIT));
				} catch (error) {
					this.#options.onError?.(error);
				}
			}
		} finally {
			this.#sending = null;
		}
	}

	async #send(batch: WireEvent[]): Promise<void> {
		let pending = batch;
		for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
			let response: Response | null = null;
			try {
				response = await this.#fetch(this.#request(pending, attempt));
			} catch (error) {
				if (attempt === ATTEMPTS) throw error;
			}
			if (response?.ok) {
				pending = await retriesOf(response, pending);
				if (pending.length === 0) return;
			} else if (response && response.status !== 429 && response.status < 500) {
				throw new CaptureError(response.status, await response.text());
			}
			if (attempt < ATTEMPTS) await sleep(retryDelay(response, attempt));
		}
		throw new Error(`Plovent did not take ${pending.length} events after ${ATTEMPTS} attempts`);
	}

	#request(events: WireEvent[], attempt: number): Request {
		const now = new Date().toISOString();
		return new Request(this.#url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${this.#options.token}`,
				"content-type": "application/json",
				"user-agent": `${SDK_NAME}/${SDK_VERSION}`,
				"PostHog-Sdk-Info": `${SDK_NAME}/${SDK_VERSION}`,
				"PostHog-Attempt": String(attempt),
				"PostHog-Request-Id": crypto.randomUUID(),
				"PostHog-Request-Timestamp": now,
			},
			body: JSON.stringify({ created_at: now, batch: events }),
		});
	}
}
