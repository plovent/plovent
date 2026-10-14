/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/event-coercer.ts.
 */

import { isEvent } from "../type-utils.ts";
import type { CoercingContext, ErrorTrackingCoercer, ExceptionLike } from "../types.ts";
import { extractExceptionKeysForMessage } from "./utils.ts";

export class EventCoercer implements ErrorTrackingCoercer<Event> {
	match(err: unknown): err is Event {
		return isEvent(err);
	}

	coerce(evt: Event, ctx: CoercingContext): ExceptionLike {
		const constructorName = evt.constructor.name;
		return {
			type: constructorName,
			value: `${constructorName} captured as exception with keys: ${extractExceptionKeysForMessage(evt)}`,
			stack: ctx.syntheticException?.stack,
			synthetic: true,
		};
	}
}
