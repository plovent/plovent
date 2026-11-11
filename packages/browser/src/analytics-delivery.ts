/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/analytics-delivery.ts.
 *
 * It departs in one place: requests are sent keepalive where they fit a
 * shared budget, and teardown leaves out the events those still carry,
 * rather than send them a second time (lane.ts says why).
 */

import type {
	AnalyticsDelivery,
	AnalyticsDeliveryContext,
	AnalyticsDeliveryFactory,
	AnalyticsMessage,
} from "./analytics-internal.ts";
import { captureFailure } from "./capture-summary.ts";
import {
	CAPTURE_V1_MAX_BATCH_EVENTS,
	CAPTURE_V1_TEARDOWN_BUDGET_BYTES,
	KeepaliveLedger,
	sendCaptureV1Batches,
	sendCaptureV1TeardownBatches,
} from "./capture-v1.ts";
import type { Disposable } from "./common/index.ts";
import { Lane } from "./lane.ts";
import type { CaptureOutcome, CaptureSummary } from "./types.ts";

const isOnline = (context: AnalyticsDeliveryContext): boolean => {
	try {
		return context.runtime[3]?.onLine !== false;
	} catch {
		return true;
	}
};

const summarizeCapture = (
	messages: readonly AnalyticsMessage[],
	outcomes: Readonly<Record<string, CaptureOutcome>>,
): CaptureSummary => {
	// Each result an own property, even for a UUID such as `__proto__`.
	const results = Object.fromEntries(
		Object.entries(outcomes).map(([uuid, outcome]) => [uuid, Object.freeze({ ...outcome })]),
	);
	const persisted = messages.filter(({ uuid }) => {
		const result = Object.hasOwn(outcomes, uuid) ? outcomes[uuid]?.result : undefined;
		return result === "ok" || result === "warning";
	}).length;
	const notPersisted = messages.length - persisted;
	return Object.freeze({
		submitted: messages.length,
		notPersisted,
		allPersisted: notPersisted === 0,
		results: Object.freeze(results),
	});
};

const observeLifecycle = (
	context: AnalyticsDeliveryContext,
	setOnline: (online: boolean) => void,
): Disposable => {
	const listeners = (
		[
			[
				"online",
				() => {
					setOnline(true);
					context.retryNow();
				},
			],
			[
				"offline",
				() => {
					setOnline(false);
					context.pause();
				},
			],
			[
				// Unload remains the fallback where there is no pagehide.
				"onpagehide" in globalThis ? "pagehide" : "unload",
				() => {
					if (context.canRetry()) {
						context.teardown(CAPTURE_V1_TEARDOWN_BUDGET_BYTES);
					}
				},
			],
		] as const
	).map(([event, callback]): [string, () => void] => [
		event,
		() => {
			try {
				callback();
			} catch (error) {
				try {
					context.reportFailure(error);
				} catch {
					// Lifecycle failures must not escape into the host page.
				}
			}
		},
	]);
	for (const [event, listener] of listeners) {
		// oxlint-disable-next-line posthog-js/no-add-event-listener
		globalThis.addEventListener?.(event, listener);
	}
	return {
		dispose: () => {
			for (const [event, listener] of listeners.splice(0)) {
				globalThis.removeEventListener?.(event, listener);
			}
		},
	};
};

/** Attaches delivery machinery to the analytics extension's existing event buffer. */
export const createAnalyticsDelivery: AnalyticsDeliveryFactory = (
	buffer,
	client,
	host,
	options,
) => {
	const lane = new Lane(
		buffer,
		(error) => host.reportFailure(error),
		() => host.onAvailable(),
	);
	const context: AnalyticsDeliveryContext = {
		...host,
		libraryVersion: client.library.version,
		retryNow: () => lane.retryNow(),
		pause: () => lane.pause(),
		teardown: (maxBytes) => lane.teardown(maxBytes),
	};
	let compressionEnabled = false;
	let online = true;
	const immediateControllers = new Set<AbortController>();
	const keepalive = new KeepaliveLedger();
	const remoteConfigSubscription = client.onRemoteConfig((result) => {
		try {
			compressionEnabled = result.ok && result.config.supportedCompression.includes("gzip-js");
		} catch {
			compressionEnabled = false;
		}
	});
	let lifecycleSubscription: Disposable | undefined;
	try {
		online = isOnline(context);
		lifecycleSubscription = observeLifecycle(context, (value) => {
			online = value;
		});
	} catch (error) {
		context.reportFailure(error);
	}
	const send = (
		messages: readonly AnalyticsMessage[],
		canContinue: () => boolean,
		signal: AbortSignal | undefined,
	) =>
		sendCaptureV1Batches(context.runtime, [...messages], context.libraryVersion, {
			canRetry: () => canContinue() && context.canRetry() && online,
			compressionEnabled,
			keepalive,
			...(signal ? { signal } : {}),
		});
	const delivery: AnalyticsDelivery = {
		batchSize: CAPTURE_V1_MAX_BATCH_EVENTS,
		flushAt: options.flushAt,
		flushInterval: options.flushInterval,
		canDeliver: () => !!context.runtime[2] && online && context.canRetry(),
		async deliver(events, { canContinue, signal }) {
			if (!(canContinue() && context.canRetry() && online)) {
				return { retry: events };
			}
			const result = await send(events, canContinue, signal);
			if (result.error || result.statusCode >= 400) {
				context.reportFailure(result.error ?? result.statusCode);
			}
			const retry = events.filter((event) => result.retryMessages.includes(event));
			return retry.length ? { retry } : undefined;
		},
		async deliverImmediate(messages, immediateCanContinue) {
			const controller = new AbortController();
			immediateControllers.add(controller);
			try {
				const result = await send(
					messages,
					() => !controller.signal.aborted && (immediateCanContinue?.() ?? true),
					controller.signal,
				);
				const summary = summarizeCapture(messages, result.outcomes);
				return result.terminalError === undefined
					? summary
					: captureFailure(result.terminalError, summary);
			} finally {
				immediateControllers.delete(controller);
			}
		},
		teardown(events, maxBytes) {
			// The events a keepalive request still carries are left out: the
			// browser finishes that request after the page is gone, and sending
			// them again stored them twice. That request's bytes stay taken.
			const result = sendCaptureV1TeardownBatches(
				context.runtime,
				events.filter((event) => !keepalive.carries(event)),
				context.libraryVersion,
				{
					maxBytes: Math.max(0, maxBytes - keepalive.bytes),
					canContinue: context.canRetry,
					onError: context.reportFailure,
				},
			);
			const skipped = result.overflow.length;
			if (skipped) {
				context.reportWarning(
					`Analytics teardown skipped ${skipped} event${skipped === 1 ? "" : "s"} outside the keepalive budget`,
				);
			}
		},
	};
	lane.attach(delivery);
	return {
		flush: () => lane.flush(),
		deliverImmediate: delivery.deliverImmediate,
		dispose: () => {
			const disposal = lane.dispose();
			compressionEnabled = false;
			online = true;
			for (const controller of immediateControllers) {
				controller.abort();
			}
			immediateControllers.clear();
			lifecycleSubscription?.dispose();
			lifecycleSubscription = undefined;
			remoteConfigSubscription.dispose();
			return disposal;
		},
	};
};
