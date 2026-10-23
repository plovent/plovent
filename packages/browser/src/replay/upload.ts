/**
 * Sending recordings: each flushed buffer becomes a `$snapshot` event, sent to
 * Plovent's `/s/` as posthog-js's `$snapshot` capture sends it and Plovent's
 * capture reads it (REPLAY.md §3): the event's uuid, distinct id and token,
 * and its session, window and rrweb events in `properties`. The token is in
 * the event because `/s/` reads it from there, as PostHog's capture does.
 *
 * posthog-js batches these through its request queue, gzipped as `gzip-js`,
 * and retries a failed request with the same uuids, which Plovent turns into
 * the same block written over itself (REPLAY.md §4). Here each event goes in
 * a request of its own through the host client's transport, gzipped where the
 * browser can, retried as `@plovent/browser`'s Capture V1 sender retries:
 * four attempts at most, from three seconds doubling to thirty, jittered,
 * held while the browser is offline. A `quota_limited` answer naming
 * recordings pauses sending for a minute, as it pauses posthog-js, and what
 * would have been sent meanwhile is dropped, as posthog-js drops it.
 *
 * As the page goes, a batch is gzipped at once with fflate, as posthog-js's
 * unload path gzips it, and handed to the browser by beacon, if it fits the
 * share of the browser's 64 KiB keepalive budget a page may use as it goes.
 * One that does not is the recorder's to keep for the next page. Before
 * fflate's part has loaded (sync-gzip.ts), the batch goes in gzip's container
 * uncompressed, so it must fit uncompressed.
 */

import { gzipNow } from "./sync-gzip.ts";
import type { ApiResponse, Client } from "../common/index.ts";
import { createId } from "../id.ts";

/**
 * Capture V1's retryable statuses. Not 429: a request over a rate limit is
 * dropped, as posthog-js's retry queue drops every 4xx
 * (packages/browser/src/retry-queue.ts at 9505b12407), rather than sent
 * again into the window that refused it (API.md §3.10).
 */
const RETRYABLE_STATUSES = [408, 500, 502, 503, 504];
const MAX_ATTEMPTS = 4;
const INITIAL_RETRY_DELAY_MS = 3_000;
const MAX_BACKOFF_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** posthog-js's pause after `quota_limited`. */
const QUOTA_LIMITED_PAUSE_MS = 60_000;
/** What may wait for a retry at once; past it the oldest is dropped. */
const MAX_PENDING_BYTES = 10 * 1024 * 1024;
/**
 * What a page sends as it goes, gzipped: Capture V1's teardown share of the
 * browser's 64 KiB budget for requests that outlive their page, which every
 * beacon and keepalive request counts against.
 */
export const UNLOAD_BUDGET_BYTES = Math.floor(64 * 1024 * 0.8);
/** A page that did not go after all, a cancelled unload or one kept in the back-forward cache, has its budget again. */
const UNLOAD_BUDGET_RESET_MS = 10_000;

/** One flushed buffer: a `$snapshot` event's worth. */
export interface SnapshotBatch {
	readonly sessionId: string;
	readonly windowId: string;
	readonly distinctId: string;
	readonly data: readonly unknown[];
	readonly size: number;
	/** Diagnostics posthog-js sends with a batch, such as dropped mutations. */
	readonly properties?: Record<string, unknown>;
}

interface Pending {
	readonly body: Record<string, unknown>[];
	readonly bytes: number;
	attempts: number;
}

/** posthog-js's backoff, as Capture V1 has it here: exponential, capped, jittered by half either way. */
export const retryDelayMs = (attempt: number, random: () => number = Math.random): number => {
	const exponential = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
	let randomValue = 0.5;
	try {
		const candidate = random();
		if (Number.isFinite(candidate)) {
			randomValue = Math.max(0, Math.min(1, candidate));
		}
	} catch {
		// The midpoint gives an unjittered delay when randomness is unavailable.
	}
	return Math.min(MAX_BACKOFF_MS, Math.ceil(exponential * (0.5 + randomValue)));
};

const isQuotaLimited = (response: ApiResponse): boolean => {
	const json = response.json as { quota_limited?: unknown } | undefined;
	return Array.isArray(json?.quota_limited) && json.quota_limited.includes("recordings");
};

const isOffline = (): boolean => {
	try {
		// Not every runtime has a navigator, whatever its type says.
		const navigator = globalThis.navigator as Navigator | undefined;
		return navigator ? !navigator.onLine : false;
	} catch {
		return false;
	}
};

export class SnapshotSender {
	private _pausedUntil = 0;
	private _pending: Pending[] = [];
	private _pendingBytes = 0;
	private _retryTimer: ReturnType<typeof setTimeout> | undefined;
	private _waitingForOnline: (() => void) | undefined;
	private _disposed = false;
	private _unloadBytes = 0;
	private _unloadReset: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly _client: Client,
		private readonly _endpoint: () => string,
		private readonly _now: () => number = Date.now,
		private readonly _unloadBudgetBytes: number = UNLOAD_BUDGET_BYTES,
	) {}

	/** Whether a `quota_limited` answer has paused sending. */
	get paused(): boolean {
		return this._now() < this._pausedUntil;
	}

	/** The `$snapshot` event a batch is sent as. */
	snapshotEvent(batch: SnapshotBatch): Record<string, unknown> {
		const client = this._client;
		return {
			uuid: createId(),
			event: "$snapshot",
			distinct_id: batch.distinctId,
			timestamp: new Date(this._now()).toISOString(),
			properties: {
				...batch.properties,
				$snapshot_bytes: batch.size,
				$snapshot_data: batch.data,
				$session_id: batch.sessionId,
				$window_id: batch.windowId,
				$lib: client.library.name,
				$lib_version: client.library.version,
				distinct_id: batch.distinctId,
				token: client.projectToken,
			},
		};
	}

	/** Sends a batch, retrying it as Capture V1 retries. */
	send(batch: SnapshotBatch): void {
		if (this._disposed || batch.data.length === 0) {
			return;
		}
		if (this.paused) {
			this._client.logger.warn("recordings are quota limited; dropping a batch");
			return;
		}
		void this._attempt({ body: [this.snapshotEvent(batch)], bytes: batch.size, attempts: 0 });
	}

	/**
	 * Sends a batch as the page goes: gzipped now, and handed to the browser by
	 * beacon with anything waiting for a retry. False when it does not fit
	 * what is left of the budget a page may send as it goes, so that the
	 * recorder can keep it for the next page.
	 */
	sendOnUnload(batch: SnapshotBatch): boolean {
		if (this._disposed || batch.data.length === 0) {
			return true;
		}
		this.flushOnUnload();
		if (this.paused) {
			this._client.logger.warn("recordings are quota limited; dropping a batch");
			return true;
		}
		return this._beacon([this.snapshotEvent(batch)]);
	}

	/** Hands every batch waiting for a retry to the browser, as the page goes, while the budget lasts. */
	flushOnUnload(): void {
		const pending = this._pending;
		this._pending = [];
		this._pendingBytes = 0;
		this._clearRetry();
		for (const entry of pending) {
			if (!this._beacon(entry.body)) {
				this._client.logger.warn(
					"a recording batch waiting for a retry did not fit as the page went",
				);
			}
		}
	}

	/** Gzips a body now, and sends it by beacon if it fits the unload budget. */
	private _beacon(body: Record<string, unknown>[]): boolean {
		let gzipped: Uint8Array;
		try {
			gzipped = gzipNow(JSON.stringify(body));
		} catch (error) {
			this._client.logger.warn("could not compress a recording batch as the page went", error);
			return false;
		}
		if (this._unloadBytes + gzipped.length > this._unloadBudgetBytes) {
			return false;
		}
		this._unloadBytes += gzipped.length;
		if (this._unloadReset === undefined) {
			this._unloadReset = setTimeout(() => {
				this._unloadReset = undefined;
				this._unloadBytes = 0;
			}, UNLOAD_BUDGET_RESET_MS);
		}
		// A beacon's answer says only that the browser took it.
		void this._client.sendRequest(this._endpoint(), {
			method: "POST",
			gzippedBody: gzipped,
			query: { _: String(this._now()) },
			transport: "sendBeacon",
		});
		return true;
	}

	dispose(): void {
		this._disposed = true;
		this._clearRetry();
		if (this._unloadReset !== undefined) {
			clearTimeout(this._unloadReset);
			this._unloadReset = undefined;
		}
		this._pending = [];
		this._pendingBytes = 0;
	}

	private _post(body: Record<string, unknown>[]): Promise<ApiResponse> {
		return this._client.sendRequest(this._endpoint(), {
			method: "POST",
			body,
			// When it was sent, which `/s/` reads to correct the browser's clock.
			query: { _: String(this._now()) },
			compression: "gzip-js",
			timeoutMs: REQUEST_TIMEOUT_MS,
		});
	}

	private async _attempt(entry: Pending): Promise<void> {
		entry.attempts += 1;
		let response: ApiResponse;
		try {
			response = await this._post(entry.body);
		} catch (error) {
			response = { statusCode: 0, error };
		}
		if (this._disposed) {
			return;
		}
		if (response.statusCode >= 200 && response.statusCode < 300) {
			if (isQuotaLimited(response)) {
				this._pausedUntil = this._now() + QUOTA_LIMITED_PAUSE_MS;
				this._client.logger.warn("recordings are quota limited; pausing for a minute");
			}
			return;
		}
		const retryable = response.statusCode === 0 || RETRYABLE_STATUSES.includes(response.statusCode);
		if (!retryable || entry.attempts >= MAX_ATTEMPTS) {
			this._client.logger.warn(
				`could not send a recording batch (${response.statusCode || "network error"}); dropping it`,
			);
			return;
		}
		this._enqueue(entry);
	}

	private _enqueue(entry: Pending): void {
		this._pending.push(entry);
		this._pendingBytes += entry.bytes;
		while (this._pendingBytes > MAX_PENDING_BYTES && this._pending.length > 1) {
			const dropped = this._pending.shift()!;
			this._pendingBytes -= dropped.bytes;
			this._client.logger.warn("too much recording waiting to be retried; dropping the oldest");
		}
		this._scheduleRetry(retryDelayMs(entry.attempts));
	}

	private _scheduleRetry(delayMs: number): void {
		if (this._retryTimer !== undefined || this._waitingForOnline) {
			return;
		}
		this._retryTimer = setTimeout(() => {
			this._retryTimer = undefined;
			if (isOffline()) {
				this._waitForOnline();
				return;
			}
			const pending = this._pending;
			this._pending = [];
			this._pendingBytes = 0;
			for (const entry of pending) {
				void this._attempt(entry);
			}
		}, delayMs);
	}

	/** Holds retries while the browser is offline: they resume when it is back. */
	private _waitForOnline(): void {
		const onOnline = (): void => {
			this._clearRetry();
			this._scheduleRetry(0);
		};
		try {
			globalThis.addEventListener("online", onOnline, { once: true });
			this._waitingForOnline = () => globalThis.removeEventListener("online", onOnline);
		} catch {
			this._scheduleRetry(MAX_BACKOFF_MS);
		}
	}

	private _clearRetry(): void {
		if (this._retryTimer !== undefined) {
			clearTimeout(this._retryTimer);
			this._retryTimer = undefined;
		}
		const stopWaiting = this._waitingForOnline;
		this._waitingForOnline = undefined;
		stopWaiting?.();
	}
}
