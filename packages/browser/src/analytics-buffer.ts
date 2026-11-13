/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/analytics-buffer.ts.
 *
 * Changed for Plovent: a load of the delivery that failed is tried again by
 * itself, later each time (`retryLater`). Upstream tries again only when the
 * page asks for a flush, so one request for the delivery's file that failed,
 * as a phone's between two cells does, left every event of the page's life
 * in the buffer. Either helps only where the browser fetches a failed module
 * again when asked: WebKit does (26.6); Chromium remembers the failure for
 * the document (153), and such a page sends nothing still.
 */

import {
	Analytics,
	type AnalyticsDeliveryFactory,
	type AnalyticsDriver,
	type AnalyticsExtension,
	type AnalyticsMessage,
	type CaptureHost,
	MAX_ANALYTICS_BATCH_EVENTS,
	MAX_ANALYTICS_BYTES,
} from "./analytics-internal.ts";
import type { AnalyticsOptions, AutomaticAnalyticsOptions } from "./analytics-options.ts";
import { captureFailure } from "./capture-summary.ts";
import type { Client } from "./common/index.ts";
import { EventBuffer } from "./event-buffer.ts";

const numberOption = (
	read: () => number | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
): number => {
	try {
		const value = read();
		return Math.max(
			minimum,
			Math.min(maximum, Math.floor(Number.isFinite(value) ? value! : fallback)),
		);
	} catch {
		return fallback;
	}
};

type LoadReason = "capture" | "immediate" | "flush" | "shutdown" | "eager" | "retry";

/** How long after a load of the delivery failed it is tried again: doubled each time it fails, to a minute. */
const LOAD_RETRY_MS = 1_000;
const LOAD_RETRY_MAX_MS = 60_000;

/** One analytics instance owns admission and storage before and after delivery loads. */
export const createAnalyticsExtension = (
	options: AutomaticAnalyticsOptions = {},
	load?: () => Promise<AnalyticsDeliveryFactory>,
	deliveryFactory?: AnalyticsDeliveryFactory,
): AnalyticsExtension => {
	let eager = false;
	if (load) {
		try {
			eager = options.load === "eager";
		} catch {
			// Unavailable configuration uses lazy loading.
		}
	}
	const scheduling: Readonly<Required<AnalyticsOptions>> = {
		flushAt: numberOption(() => options.flushAt, 20, 1, MAX_ANALYTICS_BATCH_EVENTS),
		flushInterval: numberOption(() => options.flushInterval, 3_000, 0, Number.MAX_SAFE_INTEGER),
	};
	let client: Client;
	let host: CaptureHost;
	let driver: AnalyticsDriver | undefined;
	let loading: Promise<void> | undefined;
	let disposed = false;
	let failures = 0;
	let retry: ReturnType<typeof globalThis.setTimeout> | undefined;
	const buffer = new EventBuffer<AnalyticsMessage>(
		1_000,
		(total, count = 1, reason = "overflow") =>
			host.reportWarning(
				`Analytics queue dropped ${count} ${reason} event${count === 1 ? "" : "s"} (${total} total)`,
			),
		MAX_ANALYTICS_BYTES,
		60 * 60 * 1000,
	);

	const ensureDelivery = async (reason: LoadReason, retryAfterPending = true): Promise<void> => {
		if (!load || disposed || driver) {
			return;
		}
		if (loading) {
			if (reason === "capture" || !retryAfterPending) {
				return loading;
			}
			const previousFailures = failures;
			await loading;
			if (failures > previousFailures && buffer.hasPending()) {
				await ensureDelivery(reason, false);
			}
			return;
		}
		if (reason === "capture" && failures > 0) {
			return;
		}
		const loadDelivery = async () => {
			// Assign the shared promise before invoking a loader that can throw or reenter.
			await Promise.resolve();
			try {
				const createDelivery = await load();
				if (disposed) {
					return;
				}
				driver = createDelivery(buffer, client, host, scheduling);
			} catch (error: unknown) {
				if (!driver) {
					failures++;
					client.logger.error("Automatic analytics loading failed", error);
					retryLater();
				}
			} finally {
				if (loading === pending) {
					loading = undefined;
				}
			}
		};
		const pending = loadDelivery();
		loading = pending;
		return pending;
	};

	/**
	 * A load that failed, tried again without waiting to be asked: a second
	 * on, then twice as long after each failure, a minute at most. What was
	 * captured meanwhile waits in the buffer, and goes once it loads.
	 */
	const retryLater = (): void => {
		if (disposed || retry !== undefined) {
			return;
		}
		const delay = Math.min(LOAD_RETRY_MS * 2 ** (failures - 1), LOAD_RETRY_MAX_MS);
		try {
			retry = globalThis.setTimeout(() => {
				retry = undefined;
				void ensureDelivery("retry");
			}, delay);
		} catch {
			// Without timers, a flush still tries again.
		}
	};

	return {
		name: Analytics,
		setup(value) {
			client = value;
		},
		initialize(value) {
			host = value;
			if (deliveryFactory) {
				driver = deliveryFactory(buffer, client, host, scheduling);
			}
		},
		enqueue: (message, bytes) => buffer.enqueue(message, bytes),
		discardQueued: (message) => {
			buffer.discardQueued(message);
		},
		admitted() {
			void ensureDelivery("capture");
		},
		start: () => (eager ? ensureDelivery("eager") : Promise.resolve()),
		async flush(reason = "flush") {
			if (disposed) {
				return;
			}
			if (reason === "shutdown" && loading) {
				await loading;
			} else if (buffer.hasPending()) {
				await ensureDelivery(reason);
			}
			await driver?.flush();
		},
		async deliverImmediate(message, canContinue) {
			await ensureDelivery("immediate");
			let deliverImmediate: AnalyticsDriver["deliverImmediate"] | undefined;
			try {
				deliverImmediate = driver?.deliverImmediate;
			} catch {
				deliverImmediate = undefined;
			}
			if (!canContinue()) {
				return captureFailure(new Error("Immediate analytics delivery was cancelled"));
			}
			if (!driver || typeof deliverImmediate !== "function" || disposed) {
				return captureFailure(new Error("Immediate analytics delivery is unavailable"));
			}
			return deliverImmediate.call(driver, [message], canContinue);
		},
		purge: () => buffer.purge(),
		dispose() {
			disposed = true;
			globalThis.clearTimeout(retry);
			if (driver) {
				return driver.dispose();
			}
			buffer.dispose();
			return undefined;
		},
	};
};
