/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * common/replay-shared/src/mobile/index.ts: part of PostHog's mobile transformer,
 * which turns a mobile app's recorded wireframes into rrweb's events.
 *
 * Changed for Plovent: imports only (`@rrweb/types` for posthog-js's copy of
 * rrweb's types, and support.ts for PostHog's telemetry and utils).
 */

import { type eventWithTime } from "@rrweb/types";

import { noOpTelemetry, type ReplayTelemetry } from "./support.ts";
import { type mobileEventWithTime } from "./mobile-types.ts";
import {
	makeCustomEvent,
	makeFullEvent,
	makeIncrementalEvent,
	makeMetaEvent,
} from "./transformer/transformers.ts";

function couldBeEventWithTime(x: unknown): x is eventWithTime | mobileEventWithTime {
	return typeof x === "object" && x !== null && "type" in x && "timestamp" in x;
}

export function transformEventToWeb(
	event: unknown,
	telemetry: ReplayTelemetry = noOpTelemetry,
): eventWithTime {
	// the transformation needs to never break a recording itself
	// so, we default to returning what we received
	// replacing it only if there's a valid transformation
	let result = event as eventWithTime;
	try {
		if (couldBeEventWithTime(event)) {
			const transformers: Record<number, (x: any) => eventWithTime> = {
				2: makeFullEvent,
				3: makeIncrementalEvent,
				4: makeMetaEvent,
				5: (x: any) => makeCustomEvent(x, telemetry),
			};
			const transformer = transformers[event.type];
			if (transformer) {
				result = transformer(event);
			}
		}
	} catch (e) {
		telemetry.captureException(e as Error, { event });
	}
	return result;
}

export function transformToWeb(
	mobileData: (eventWithTime | mobileEventWithTime)[],
	telemetry: ReplayTelemetry = noOpTelemetry,
): eventWithTime[] {
	return mobileData.reduce((acc, event) => {
		const transformed = transformEventToWeb(event, telemetry);
		acc.push(transformed ? transformed : (event as eventWithTime));
		return acc;
	}, [] as eventWithTime[]);
}
