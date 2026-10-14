/**
 * Exception processing, a part of the errors extension of its own (index.ts):
 * what a handler caught, or `captureException` was given, built into
 * `$exception_list` by posthog-js's stack parsers and coercers, rate limited
 * by type, and sent through the suppression rules and the browser-extension
 * filters (exceptions.ts). The extension loads it when the page is next idle
 * after it starts, or on the first exception if that comes sooner, so that a
 * page pays for the parsers off the path to its first paint.
 *
 * What it does is posthog-js's `ExceptionObserver.captureException` and
 * `captureException`, as index.ts did before it was split. plovent's
 * addition: each exception names the Ray ID of the request that served the
 * page (`$cf_ray`), which plovent's issues link to Cloudflare by.
 */

import { BucketedRateLimiter } from "../common/bucketed-rate-limiter.ts";
import type { Logger } from "../common/index.ts";
import {
	buildErrorPropertiesBuilder,
	ExceptionSender,
	type ExceptionSenderOptions,
} from "./exceptions.ts";
import type { EventHint } from "./types.ts";

export interface ProcessingOptions {
	/** Captures an `$exception`, with the time it was caught where it waited for this to load; whether it was admitted. */
	capture(properties: Record<string, unknown>, timestamp: Date | undefined): boolean;
	suppressionRules: ExceptionSenderOptions["suppressionRules"];
	captureExtensionExceptions: ExceptionSenderOptions["captureExtensionExceptions"];
	logger: () => Logger | undefined;
	rateLimiterBucketSize: number;
	rateLimiterRefillRate: number;
	refillIntervalMs: number;
}

export interface Processing {
	/**
	 * An uncaught error or rejection, or a console error: rate limited by its
	 * type, then sent. `at`, where it waited for this to load, is when it was
	 * caught; else it is sent as caught, now.
	 */
	autocaptured(input: unknown, hint: EventHint, at?: Date): void;
	/** `captureException`: a handled exception, with the properties it was given. */
	captured(
		input: unknown,
		hint: EventHint,
		properties: Record<string, unknown> | undefined,
		at?: Date,
	): void;
	/** `sendExceptionEvent`: properties built elsewhere, sent through the same rules. */
	send(properties: Record<string, unknown>, at?: Date): void;
	stop(): void;
}

/**
 * The Ray ID of the request that served the page, which `@plovent/worker`
 * names in the document's `Server-Timing` (`cf-ray;desc="…"`), as replay's
 * network capture reads it; none where it named none.
 */
const pageRayId = (): string | undefined => {
	try {
		const page = performance.getEntriesByType("navigation")[0] as PerformanceResourceTiming;
		const ray = page.serverTiming.find((timing) => timing.name === "cf-ray")?.description;
		return ray && /^[0-9a-f]{16}(-[A-Z]{3})?$/i.test(ray) ? ray : undefined;
	} catch {
		// no performance timeline, navigation entry or server timing here
		return undefined;
	}
};

export const createProcessing = (options: ProcessingOptions): Processing => {
	const builder = buildErrorPropertiesBuilder();
	// when the exception being sent was caught, where it waited: the sender's capture reads it
	let caughtAt: Date | undefined;
	let ray: string | undefined;
	const sender = new ExceptionSender({
		// The page's Ray ID on each exception, unless the caller named one of its own.
		capture: (properties) =>
			options.capture(
				properties.$cf_ray === undefined && (ray ??= pageRayId())
					? { ...properties, $cf_ray: ray }
					: properties,
				caughtAt,
			),
		suppressionRules: options.suppressionRules,
		captureExtensionExceptions: options.captureExtensionExceptions,
		dropped: (reason) => options.logger()?.info(`Skipping exception capture: ${reason}`),
		failed: (message, error) => options.logger()?.warn(message, error),
	});
	// Burst protection is scoped per exception type: ten of a type, then one
	// every ten seconds until the burst ends.
	const rateLimiter = new BucketedRateLimiter<string>({
		bucketSize: options.rateLimiterBucketSize,
		refillRate: options.rateLimiterRefillRate,
		refillInterval: options.refillIntervalMs,
		_logger: options.logger() ?? { warn: () => {} },
	});

	return {
		autocaptured(input, hint, at) {
			try {
				const errorProperties = builder.buildFromUnknown(input, hint);
				const exceptionType = errorProperties?.$exception_list?.[0]?.type ?? "Exception";
				if (rateLimiter.consumeRateLimit(exceptionType)) {
					options.logger()?.info("Skipping exception capture because of client rate limiting.", {
						exception: exceptionType,
					});
					return;
				}
				caughtAt = at;
				sender.send(errorProperties as unknown as Record<string, unknown>);
			} catch {
				// Exception autocapture must never throw into customer code. Do not log here because
				// console.error may be instrumented and would re-enter this method.
			}
		},
		captured(input, hint, properties, at) {
			try {
				const errorProperties = builder.buildFromUnknown(input, hint);
				caughtAt = at;
				sender.send({ ...errorProperties, ...properties });
			} catch {
				// Exception capture must never throw into customer code, nor log through console.error.
			}
		},
		send(properties, at) {
			try {
				caughtAt = at;
				sender.send({ ...properties });
			} catch {
				// Never into customer code, and never through console.error.
			}
		},
		stop() {
			rateLimiter.stop();
		},
	};
};
