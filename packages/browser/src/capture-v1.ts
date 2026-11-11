/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/capture-v1.ts.
 *
 * Changed for Plovent: the PostHog-Sdk-Info header names this library, and a
 * request is sent keepalive where it fits a shared budget (`KeepaliveLedger`).
 * Written smaller on 2026-11-11, as each page loads it with its first event:
 * the same requests, retries, timeouts, compression and outcomes, held to
 * the same tests, without the guards upstream keeps around clocks, timers
 * and listeners a browser does not throw from.
 */

import { type AnalyticsMessage, MAX_ANALYTICS_BATCH_EVENTS } from "./analytics-internal.ts";
import type { ApiResponse } from "./common/index.ts";
import { createId } from "./id.ts";
import { defineErrorName } from "./named-error.ts";
import type { RequestRuntime } from "./request.ts";
import { LIBRARY_NAME } from "./version.ts";

const RETRYABLE_STATUSES = [408, 500, 502, 503, 504];
const OUTCOME_RESULTS = ["ok", "warning", "drop", "retry"];

export const CAPTURE_V1_MAX_BATCH_EVENTS = MAX_ANALYTICS_BATCH_EVENTS;
export const CAPTURE_V1_BATCH_TARGET_BYTES = 5 * 1024 * 1024;
export const CAPTURE_V1_COMPRESSION_THRESHOLD_BYTES = 1024;
/** Conservative share of the browser's aggregate 64 KiB keepalive body quota. */
export const CAPTURE_V1_TEARDOWN_BUDGET_BYTES = Math.floor(64 * 1024 * 0.8);

export type CaptureV1Message = AnalyticsMessage;

interface CaptureV1EventOptions {
	cookieless_mode?: boolean;
	disable_skew_correction?: boolean;
	process_person_profile?: boolean;
	product_tour_id?: string;
}

export interface CaptureV1Event {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	session_id?: string;
	window_id?: string;
	options: CaptureV1EventOptions;
	properties: Record<string, unknown>;
}

export type CaptureV1OutcomeStatus = "ok" | "warning" | "drop" | "retry";

export interface CaptureV1Outcome {
	result: CaptureV1OutcomeStatus;
	details?: string;
}

export interface CaptureV1Drop {
	uuid: string;
	details?: string;
}

export interface CaptureV1Result extends ApiResponse {
	/** UUIDs still undelivered when the sender's own attempt budget ended. */
	retry: string[];
	drops: CaptureV1Drop[];
	/** Latest recognized backend outcome for each reported event UUID. */
	outcomes: Record<string, CaptureV1Outcome>;
	/** A request-level failure that prevents a trustworthy terminal summary. */
	terminalError?: unknown;
}

interface PreparedCaptureV1Event {
	readonly source: CaptureV1Message;
	readonly event: CaptureV1Event;
	readonly uuid: string;
	readonly json: string;
	readonly bytes: number;
}

interface CaptureV1SenderOptions {
	maxAttempts?: number;
	initialRetryDelayMs?: number;
	maxBackoffMs?: number;
	requestTimeoutMs?: number;
	maxElapsedMs?: number;
	now?: () => number;
	elapsedNow?: () => number;
	random?: () => number;
	sleep?: (delayMs: number) => Promise<void>;
	signal?: AbortSignal;
	generateRequestId?: () => string;
	compressionEnabled?: boolean;
	compressionThresholdBytes?: number;
	compressionTimeoutMs?: number;
	compress?: (payload: string) => Promise<Blob | undefined>;
	/** Re-checked before and after backoff so consent revocation or disposal stops retries. */
	canRetry?: () => boolean;
	/** Prepared input shared by the byte partitioner so transformed events serialize only once. */
	prepared?: PreparedCaptureV1Event[];
	createdAt?: string;
	/** Where it fits, each request is sent keepalive against this ledger's budget. */
	keepalive?: KeepaliveLedger;
}

/**
 * The keepalive requests one delivery has in flight: their bytes, counted
 * against the share of the browser's 64 KiB keepalive quota that teardown
 * also draws on, and the messages they carry, which the browser finishes
 * sending after the page is gone, so teardown need not send them again.
 */
export class KeepaliveLedger {
	private _bytes = 0;
	private readonly _carried = new Map<CaptureV1Message, number>();

	constructor(readonly budget: number = CAPTURE_V1_TEARDOWN_BUDGET_BYTES) {}

	/** Bytes of keepalive requests still in flight. */
	get bytes(): number {
		return this._bytes;
	}

	/** Whether a keepalive request still in flight carries this message. */
	carries(message: CaptureV1Message): boolean {
		return this._carried.has(message);
	}

	/**
	 * Takes `bytes` of the budget for a request carrying `messages`, returning
	 * its release, or nothing where the request doesn't fit what is left.
	 */
	reserve(bytes: number, messages: readonly CaptureV1Message[]): (() => void) | undefined {
		if (!(bytes > 0) || this._bytes + bytes > this.budget) {
			return undefined;
		}
		this._bytes += bytes;
		const carried = this._carried;
		for (const message of messages) {
			carried.set(message, (carried.get(message) ?? 0) + 1);
		}
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this._bytes -= bytes;
			for (const message of messages) {
				const count = (carried.get(message) ?? 1) - 1;
				if (count > 0) {
					carried.set(message, count);
				} else {
					carried.delete(message);
				}
			}
		};
	}
}

interface CaptureV1BatchesOptions extends CaptureV1SenderOptions {
	maxBatchEvents?: number;
	targetBatchBytes?: number;
}

interface CaptureV1BatchesResult extends CaptureV1Result {
	/** Original admitted messages still undelivered, preserving identity across duplicate UUIDs. */
	retryMessages: CaptureV1Message[];
}

interface CaptureV1TeardownOptions {
	maxBytes?: number;
	now?: () => number;
	generateRequestId?: () => string;
	canContinue?: () => boolean;
	onError?: (error: unknown) => void;
}

export interface CaptureV1TeardownResult {
	attempted: CaptureV1Message[];
	overflow: CaptureV1Message[];
	bytes: number;
}

type AttemptResult = [CaptureV1Result, PreparedCaptureV1Event[], Response | undefined];

/** A sender's options, each settled to what it will use. */
interface Settled {
	readonly now: () => number;
	readonly remaining: () => number;
	readonly maxAttempts: number;
	readonly initialDelayMs: number;
	readonly maxBackoffMs: number;
	readonly requestTimeoutMs: number;
	readonly compressionThresholdBytes: number;
	readonly compressionTimeoutMs: number;
	readonly options: CaptureV1SenderOptions;
}

const captureError = (what: string): Error => new Error(`Capture V1 ${what}`);
const cancellationError = (): Error => captureError("retry was cancelled");
const budgetError = (): Error => captureError("exhausted its elapsed retry budget");

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** An own property, even for a UUID such as `__proto__`. */
const setOutcome = (
	target: Record<string, CaptureV1Outcome>,
	uuid: string,
	outcome: CaptureV1Outcome,
): void => {
	Object.defineProperty(target, uuid, {
		configurable: true,
		enumerable: true,
		writable: true,
		value: outcome,
	});
};
const mergeOutcomes = (
	target: Record<string, CaptureV1Outcome>,
	source: Readonly<Record<string, CaptureV1Outcome>>,
): void => {
	for (const [uuid, outcome] of Object.entries(source)) {
		setOutcome(target, uuid, outcome);
	}
};
const eventIds = (events: { uuid: string }[]): string[] => events.map(({ uuid }) => uuid);
const sources = (events: PreparedCaptureV1Event[]): CaptureV1Message[] =>
	events.map(({ source }) => source);
const failedResult = (
	events: { uuid: string }[],
	error: unknown,
	statusCode = 0,
): CaptureV1Result => ({
	statusCode,
	retry: eventIds(events),
	drops: [],
	outcomes: {},
	error,
	terminalError: error,
});

const utf8Bytes = (value: string): number => {
	let bytes = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x80) {
			bytes++;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && value.charCodeAt(index + 1) >= 0xdc00) {
			bytes += 4;
			index++;
		} else {
			bytes += 3;
		}
	}
	return bytes;
};

const prepareEvents = (messages: CaptureV1Message[]): PreparedCaptureV1Event[] =>
	messages.map((source) => {
		const event = buildCaptureV1Event(source);
		const json = JSON.stringify(event);
		return { source, event, uuid: event.uuid, json, bytes: utf8Bytes(json) };
	});

const serializeEnvelope = (createdAt: string, events: PreparedCaptureV1Event[]): string =>
	`{"created_at":${JSON.stringify(createdAt)},"batch":[${events.map(({ json }) => json).join(",")}]}`;

/**
 * The events in requests of at most `maxBatchEvents` and, but for one event
 * alone, `targetBatchBytes`, in order; and where `budget` is given, only as
 * many as fit it, the rest left over.
 */
const partitionEvents = (
	events: PreparedCaptureV1Event[],
	createdAt: string,
	maxBatchEvents: number,
	targetBatchBytes: number,
	budget = Number.POSITIVE_INFINITY,
): [batches: [PreparedCaptureV1Event[], number][], over: PreparedCaptureV1Event[]] => {
	const batches: [PreparedCaptureV1Event[], number][] = [];
	const emptyBytes = utf8Bytes(serializeEnvelope(createdAt, []));
	let batch: PreparedCaptureV1Event[] = [];
	let bytes = emptyBytes;
	for (let index = 0; index < events.length; index++) {
		const event = events[index]!;
		let next = bytes + event.bytes + (batch.length ? 1 : 0);
		if (
			batch.length &&
			(batch.length >= maxBatchEvents || next > targetBatchBytes || next > budget)
		) {
			batches.push([batch, bytes]);
			budget -= bytes;
			batch = [];
			bytes = emptyBytes;
			next = bytes + event.bytes;
		}
		if (next > budget) {
			return [batches, events.slice(index)];
		}
		batch.push(event);
		bytes = next;
	}
	if (batch.length) {
		batches.push([batch, bytes]);
	}
	return [batches, []];
};

let gzipCrcTable: number[] | undefined;
const gzipCrc32 = (bytes: Uint8Array): number => {
	gzipCrcTable ??= Array.from({ length: 256 }, (_, value) => {
		for (let bit = 0; bit < 8; bit++) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		return value >>> 0;
	});
	let crc = -1;
	for (const byte of bytes) {
		crc = gzipCrcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	}
	return (crc ^ -1) >>> 0;
};

/** The browser's own gzip, checked against what it was given; nothing where it fails or errs. */
const nativeGzip = async (payload: string): Promise<Blob | undefined> => {
	try {
		const input = new TextEncoder().encode(payload);
		const compressed = await new Response(
			new Blob([input]).stream().pipeThrough(new CompressionStream("gzip")),
		).blob();
		if (compressed.size < 18) {
			return undefined;
		}
		const header = new Uint8Array(await compressed.slice(0, 3).arrayBuffer());
		const trailer = new DataView(await compressed.slice(-8).arrayBuffer());
		return header[0] === 0x1f &&
			header[1] === 0x8b &&
			header[2] === 0x08 &&
			trailer.getUint32(0, true) === gzipCrc32(input) &&
			trailer.getUint32(4, true) === input.length >>> 0
			? compressed
			: undefined;
	} catch {
		return undefined;
	}
};

/** What `work` gives, or nothing where it fails, `timeoutMs` passes or `signal` aborts first. */
const within = <T>(
	work: () => Promise<T>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<T | undefined> =>
	new Promise((resolve) => {
		const end = (value?: T): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
			resolve(value);
		};
		const stop = (): void => end();
		const timer = setTimeout(stop, timeoutMs);
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) {
			stop();
		}
		Promise.resolve().then(work).then(end, stop);
	});

const cancelResponseBody = (response: Response | undefined): void => {
	try {
		void response?.body?.cancel().catch(() => {});
	} catch {
		// Cancellation is best-effort for late or timed-out responses.
	}
};

const coerceBoolean = (value: unknown): boolean | undefined => {
	// oxlint-disable-next-line posthog-js/no-direct-boolean-check
	if (typeof value === "boolean") {
		return value;
	}
	// oxlint-disable-next-line posthog-js/no-direct-number-check
	if (typeof value === "number" && Number.isFinite(value)) {
		return value !== 0;
	}
	const normalized = typeof value === "string" ? value.trim().toLowerCase() : undefined;
	return normalized === "true" || normalized === "1"
		? true
		: normalized === "false" || normalized === "0"
			? false
			: undefined;
};

const OPTION_SENTINELS = [
	["$cookieless_mode", "cookieless_mode"],
	["$ignore_sent_at", "disable_skew_correction"],
	["$process_person_profile", "process_person_profile"],
] as const;

export const buildCaptureV1Event = (message: CaptureV1Message): CaptureV1Event => {
	const properties = { ...message.properties };
	const options: CaptureV1EventOptions = {};
	for (const [property, option] of OPTION_SENTINELS) {
		const value = coerceBoolean(properties[property]);
		if (value !== undefined) {
			options[option] = value;
		}
		delete properties[property];
	}
	if (typeof properties.$product_tour_id === "string") {
		options.product_tour_id = properties.$product_tour_id;
	}
	const sessionId = properties.$session_id;
	const windowId = properties.$window_id;
	for (const key of [
		"$product_tour_id",
		"$session_id",
		"$window_id",
		"$lib",
		"$lib_version",
		"token",
		"distinct_id",
	]) {
		delete properties[key];
	}

	return {
		event: message.event,
		uuid: message.uuid,
		distinct_id: message.distinct_id,
		timestamp: message.timestamp,
		...(typeof sessionId === "string" ? { session_id: sessionId } : {}),
		...(typeof windowId === "string" ? { window_id: windowId } : {}),
		options,
		properties,
	};
};

const safeNow = (now: () => number): number => {
	try {
		const value = now();
		return Number.isFinite(value) ? value : 0;
	} catch {
		return 0;
	}
};

const isoNow = (now: () => number): string => {
	try {
		return new Date(safeNow(now)).toISOString();
	} catch {
		return "1970-01-01T00:00:00.000Z";
	}
};

const parseRetryAfter = (response: Response | undefined, now: () => number): number | undefined => {
	try {
		const raw = response?.headers.get("Retry-After")?.trim();
		const delay = !raw
			? undefined
			: /^\d+$/.test(raw)
				? Number(raw) * 1_000
				: Date.parse(raw) - safeNow(now);
		return delay !== undefined && Number.isFinite(delay) && delay > 0 ? delay : undefined;
	} catch {
		return undefined;
	}
};

const numberOption = (value: number | undefined, fallback: number, minimum: number): number =>
	Math.max(minimum, Math.floor(Number.isFinite(value) ? value! : fallback));

/** How long the elapsed budget, `maxElapsedMs` from now, has left. */
const remainingFrom = (options: CaptureV1SenderOptions): (() => number) => {
	const elapsedNow = options.elapsedNow ?? (() => globalThis.performance?.now() ?? Date.now());
	const maxElapsedMs = numberOption(options.maxElapsedMs, 60_000, 1);
	const startedAt = safeNow(elapsedNow);
	return () => maxElapsedMs - Math.max(0, safeNow(elapsedNow) - startedAt);
};

// Defaults: 4 attempts, 3s initial delay, 30s backoff, 10s request timeout, 60s total.
const settle = (options: CaptureV1SenderOptions): Settled => ({
	now: options.now ?? Date.now,
	remaining: remainingFrom(options),
	maxAttempts: numberOption(options.maxAttempts, 4, 1),
	initialDelayMs: numberOption(options.initialRetryDelayMs, 3_000, 0),
	maxBackoffMs: numberOption(options.maxBackoffMs, 30_000, 0),
	requestTimeoutMs: numberOption(options.requestTimeoutMs, 10_000, 1),
	compressionThresholdBytes: numberOption(
		options.compressionThresholdBytes,
		CAPTURE_V1_COMPRESSION_THRESHOLD_BYTES,
		0,
	),
	compressionTimeoutMs: numberOption(options.compressionTimeoutMs, 1_000, 1),
	options,
});

const retryDelay = (attempt: number, sending: Settled, retryAfterMs?: number): number => {
	const { initialDelayMs, maxBackoffMs } = sending;
	const exponential = Math.min(initialDelayMs * 2 ** (attempt - 1), maxBackoffMs);
	let randomValue = 0.5;
	try {
		const candidate = (sending.options.random ?? Math.random)();
		if (Number.isFinite(candidate)) {
			randomValue = Math.max(0, Math.min(1, candidate));
		}
	} catch {
		// The midpoint gives an unjittered delay when randomness is unavailable.
	}
	const jittered = Math.min(maxBackoffMs, Math.ceil(exponential * (0.5 + randomValue)));
	return retryAfterMs === undefined
		? jittered
		: Math.max(jittered, Math.min(retryAfterMs, maxBackoffMs));
};

const canContinue = (check: (() => boolean) | undefined): boolean => {
	try {
		return check?.() ?? true;
	} catch {
		return false;
	}
};

const waitForRetry = async (
	delayMs: number,
	sleep: ((delayMs: number) => Promise<void>) | undefined,
	signal: AbortSignal | undefined,
): Promise<void> => {
	if (signal?.aborted) {
		throw cancellationError();
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			sleep
				? sleep(delayMs)
				: new Promise<void>((resolve) => {
						timer = setTimeout(resolve, delayMs);
					}),
			new Promise<never>((_resolve, reject) => {
				onAbort = () => reject(cancellationError());
				signal?.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (onAbort) {
			signal?.removeEventListener("abort", onAbort);
		}
	}
};

const captureHeaders = (
	runtime: RequestRuntime,
	libraryVersion: string,
	attempt: number,
	requestId: string,
	now: () => number,
): Record<string, string> => ({
	"Content-Type": "application/json",
	Authorization: `Bearer ${runtime[1]}`,
	"PostHog-Sdk-Info": `${LIBRARY_NAME}/${libraryVersion}`,
	"PostHog-Attempt": String(attempt),
	"PostHog-Request-Id": requestId,
	"PostHog-Request-Timestamp": isoNow(now),
});

const newRequestId = (generate: (() => string) | undefined, createdAt: string): string => {
	try {
		return (generate ?? createId)();
	} catch {
		return `capture-${createdAt}`;
	}
};

const attemptOnce = async (
	runtime: RequestRuntime,
	events: PreparedCaptureV1Event[],
	libraryVersion: string,
	createdAt: string,
	requestId: string,
	attempt: number,
	sending: Settled,
): Promise<AttemptResult> => {
	const { options } = sending;
	const { signal } = options;
	const stopped = (): boolean => !!signal?.aborted || !canContinue(options.canRetry);
	if (stopped()) {
		return [failedResult(events, cancellationError()), events, undefined];
	}
	const body = serializeEnvelope(createdAt, events);
	const bodyBytes = utf8Bytes(body);
	const headers = captureHeaders(runtime, libraryVersion, attempt, requestId, sending.now);
	let requestBody: BodyInit = body;
	if (options.compressionEnabled && bodyBytes >= sending.compressionThresholdBytes) {
		const compressed = await within(
			() => (options.compress ?? nativeGzip)(body),
			Math.max(1, Math.min(sending.compressionTimeoutMs, sending.remaining())),
			signal,
		);
		if (stopped()) {
			return [failedResult(events, cancellationError()), events, undefined];
		}
		if (compressed && compressed.size < bodyBytes) {
			requestBody = compressed;
			headers["Content-Encoding"] = "gzip";
		}
	}

	const remaining = sending.remaining();
	if (remaining <= 0) {
		return [failedResult(events, budgetError()), events, undefined];
	}
	const timeoutMs = Math.max(1, Math.min(sending.requestTimeoutMs, remaining));

	// The request stops once it times out or the lane cancels it: the race below settles
	// with why first, and then Fetch is aborted and any response's body cancelled, so a
	// Fetch that ignores its signal still ends here.
	const controller = new AbortController();
	let response: Response | undefined;
	let phase = "waiting for response headers";
	let stop!: (error: Error) => void;
	const ended = new Promise<never>((_resolve, reject) => {
		stop = (error) => {
			reject(error);
			controller.abort(error);
			cancelResponseBody(response);
		};
	});
	const timer = setTimeout(() => {
		const error = captureError(`request timed out ${phase} after ${timeoutMs}ms`);
		defineErrorName(error, "AbortError");
		stop(error);
	}, timeoutMs);
	const onAbort = (): void => stop(cancellationError());
	signal?.addEventListener("abort", onAbort, { once: true });

	// Sent keepalive where it fits, the browser finishes this request should
	// the page close while it is in flight, and teardown leaves its events out.
	const release = options.keepalive?.reserve(
		typeof requestBody === "string" ? bodyBytes : (requestBody as Blob).size,
		sources(events),
	);

	let text: string;
	try {
		const fetchPromise = runtime[2]!(`${runtime[0].api}/i/v1/analytics/events`, {
			method: "POST",
			credentials: "omit",
			headers,
			body: requestBody,
			signal: controller.signal,
			...(release ? { keepalive: true } : {}),
		});
		void fetchPromise.then(
			(late) => {
				if (controller.signal.aborted && !response) {
					cancelResponseBody(late);
				}
			},
			() => {},
		);
		response = await Promise.race([fetchPromise, ended]);
		phase = "while reading the response body";
		text = await Promise.race([response.text(), ended]);
	} catch (error) {
		const status = response?.status ?? 0;
		const retryEvents =
			!response || (status >= 200 && status < 300) || RETRYABLE_STATUSES.includes(status)
				? events
				: [];
		return [failedResult(retryEvents, error, status), retryEvents, response];
	} finally {
		release?.();
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}

	const status = response.status;
	let json: unknown;
	try {
		json = text ? JSON.parse(text) : undefined;
	} catch {
		json = undefined;
	}
	if (status < 200 || status >= 300) {
		const retryEvents = RETRYABLE_STATUSES.includes(status) ? events : [];
		const suffix = text ? `: ${text.slice(0, 512)}` : "";
		return [
			failedResult(
				retryEvents,
				captureError(`request failed with HTTP ${status}${suffix}`),
				status,
			),
			retryEvents,
			response,
		];
	}

	const results = isRecord(json) ? (json.results === undefined ? {} : json.results) : undefined;
	if (!isRecord(results)) {
		return [
			failedResult([], captureError(`returned an unparseable ${status} response body`), status),
			[],
			response,
		];
	}

	const retryEvents: PreparedCaptureV1Event[] = [];
	const drops: CaptureV1Drop[] = [];
	const outcomes: Record<string, CaptureV1Outcome> = {};
	for (const prepared of events) {
		const outcome = Object.hasOwn(results, prepared.uuid) ? results[prepared.uuid] : undefined;
		if (!isRecord(outcome) || !OUTCOME_RESULTS.includes(outcome.result as string)) {
			continue;
		}
		const details = typeof outcome.details === "string" ? { details: outcome.details } : {};
		setOutcome(outcomes, prepared.uuid, {
			result: outcome.result as CaptureV1OutcomeStatus,
			...details,
		});
		if (outcome.result === "retry") {
			retryEvents.push(prepared);
		} else if (outcome.result === "drop") {
			drops.push({ uuid: prepared.uuid, ...details });
		}
	}

	return [
		{ statusCode: status, retry: eventIds(retryEvents), drops, outcomes },
		retryEvents,
		response,
	];
};

export const sendCaptureV1Batch = async (
	runtime: RequestRuntime,
	messages: CaptureV1Message[],
	libraryVersion: string,
	options: CaptureV1SenderOptions = {},
): Promise<CaptureV1Result> => {
	if (messages.length === 0) {
		return { statusCode: 204, retry: [], drops: [], outcomes: {} };
	}
	if (!runtime[2]) {
		return failedResult(messages, new Error("Fetch is not available"));
	}

	const sending = settle(options);
	const createdAt = options.createdAt ?? isoNow(sending.now);
	const requestId = newRequestId(options.generateRequestId, createdAt);

	let pending: PreparedCaptureV1Event[];
	try {
		pending = options.prepared ?? prepareEvents(messages);
	} catch (error) {
		return failedResult(messages, error);
	}

	const drops: CaptureV1Drop[] = [];
	const outcomes: Record<string, CaptureV1Outcome> = {};
	let latest: CaptureV1Result = {
		statusCode: 0,
		retry: eventIds(pending),
		drops: [],
		outcomes: {},
	};
	const finish = (error: unknown, terminal = false): CaptureV1Result => {
		latest.retry = eventIds(pending);
		latest.drops = drops;
		latest.outcomes = outcomes;
		latest.error = error;
		if (terminal || latest.terminalError !== undefined || Object.keys(outcomes).length === 0) {
			latest.terminalError = error;
		}
		return latest;
	};
	for (let attempt = 1; ; attempt++) {
		if (sending.remaining() <= 0) {
			return finish(budgetError());
		}

		let retryEvents: PreparedCaptureV1Event[];
		let response: Response | undefined;
		try {
			[latest, retryEvents, response] = await attemptOnce(
				runtime,
				pending,
				libraryVersion,
				createdAt,
				requestId,
				attempt,
				sending,
			);
		} catch (error) {
			latest = failedResult(pending, error);
			retryEvents = pending;
		}
		drops.push(...latest.drops);
		mergeOutcomes(outcomes, latest.outcomes);
		if (retryEvents.length === 0) {
			latest.drops = drops;
			latest.outcomes = outcomes;
			if (drops.length) {
				latest.error ??= captureError("dropped one or more events");
			}
			return latest;
		}
		pending = retryEvents;
		if (attempt >= sending.maxAttempts) {
			return finish(latest.error ?? captureError("exhausted its retry budget"));
		}
		if (!canContinue(options.canRetry)) {
			return finish(cancellationError(), true);
		}

		const delay = retryDelay(attempt, sending, parseRetryAfter(response, sending.now));
		if (delay >= sending.remaining()) {
			return finish(budgetError());
		}
		try {
			await waitForRetry(delay, options.sleep, options.signal);
			if (!canContinue(options.canRetry)) {
				throw cancellationError();
			}
		} catch (error) {
			return finish(error, true);
		}
	}
};

/**
 * Partitions one admitted FIFO slice by event count and exact uncompressed
 * Capture V1 envelope bytes, as many as fit `maxBytes`, and sends each
 * request keepalive at once, for a page being closed: nothing waits on them.
 */
export const sendCaptureV1TeardownBatches = (
	runtime: RequestRuntime,
	messages: CaptureV1Message[],
	libraryVersion: string,
	options: CaptureV1TeardownOptions = {},
): CaptureV1TeardownResult => {
	const result: CaptureV1TeardownResult = { attempted: [], overflow: [], bytes: 0 };
	const report = (error: unknown): void => {
		try {
			options.onError?.(error);
		} catch {
			// Reporting must not affect teardown.
		}
	};
	if (messages.length === 0 || !canContinue(options.canContinue)) {
		return result;
	}
	const fetch = runtime[2];
	if (!fetch) {
		report(new Error("Fetch is not available"));
		return result;
	}

	const now = options.now ?? Date.now;
	const createdAt = isoNow(now);
	let batches: [PreparedCaptureV1Event[], number][];
	let over: PreparedCaptureV1Event[];
	try {
		[batches, over] = partitionEvents(
			prepareEvents(messages),
			createdAt,
			CAPTURE_V1_MAX_BATCH_EVENTS,
			CAPTURE_V1_BATCH_TARGET_BYTES,
			numberOption(options.maxBytes, CAPTURE_V1_TEARDOWN_BUDGET_BYTES, 0),
		);
	} catch (error) {
		report(error);
		return result;
	}

	for (const [batch, bytes] of batches) {
		if (!canContinue(options.canContinue)) {
			return result;
		}
		result.bytes += bytes;
		result.attempted.push(...sources(batch));
		try {
			const request = fetch(`${runtime[0].api}/i/v1/analytics/events`, {
				method: "POST",
				credentials: "omit",
				headers: captureHeaders(
					runtime,
					libraryVersion,
					1,
					newRequestId(options.generateRequestId, createdAt),
					now,
				),
				body: serializeEnvelope(createdAt, batch),
				keepalive: true,
			});
			void Promise.resolve(request).then(cancelResponseBody, report);
		} catch (error) {
			report(error);
		}
	}
	result.overflow.push(...sources(over));
	return result;
};

export const sendCaptureV1Batches = async (
	runtime: RequestRuntime,
	messages: CaptureV1Message[],
	libraryVersion: string,
	options: CaptureV1BatchesOptions = {},
): Promise<CaptureV1BatchesResult> => {
	if (messages.length === 0) {
		return { statusCode: 204, retry: [], retryMessages: [], drops: [], outcomes: {} };
	}

	const now = options.now ?? Date.now;
	const remainingTime = remainingFrom(options);
	let events: PreparedCaptureV1Event[];
	try {
		events = prepareEvents(messages);
	} catch (error) {
		return { ...failedResult(messages, error), retryMessages: messages };
	}

	const [batches] = partitionEvents(
		events,
		isoNow(now),
		numberOption(options.maxBatchEvents, CAPTURE_V1_MAX_BATCH_EVENTS, 1),
		numberOption(options.targetBatchBytes, CAPTURE_V1_BATCH_TARGET_BYTES, 1),
	);
	const aggregate: CaptureV1BatchesResult = {
		statusCode: 204,
		retry: [],
		retryMessages: [],
		drops: [],
		outcomes: {},
	};

	for (let index = 0; index < batches.length; index++) {
		const batch = batches[index]![0];
		const remaining = remainingTime();
		const cancelled = !canContinue(options.canRetry) || options.signal?.aborted;
		if (cancelled || remaining <= 0) {
			const unsent = batches.slice(index).flatMap(([unsentBatch]) => unsentBatch);
			aggregate.retry.push(...eventIds(unsent));
			aggregate.retryMessages.push(...sources(unsent));
			const terminalError = cancelled ? cancellationError() : budgetError();
			aggregate.error ??= terminalError;
			aggregate.terminalError ??= terminalError;
			return aggregate;
		}

		const result = await sendCaptureV1Batch(runtime, sources(batch), libraryVersion, {
			...options,
			createdAt: isoNow(now),
			prepared: batch,
			maxElapsedMs: remaining,
		});
		aggregate.statusCode = result.statusCode;
		aggregate.retry.push(...result.retry);
		const retryIds = new Set(result.retry);
		aggregate.retryMessages.push(...sources(batch.filter(({ uuid }) => retryIds.has(uuid))));
		aggregate.drops.push(...result.drops);
		mergeOutcomes(aggregate.outcomes, result.outcomes);
		if (result.error !== undefined) {
			aggregate.error ??= result.error;
		}
		if (result.terminalError !== undefined) {
			aggregate.terminalError ??= result.terminalError;
		}
	}

	return aggregate;
};
