/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/error-event-coercer.ts.
 */

import { isErrorEvent, isString } from "../type-utils.ts";
import type { CoercingContext, ErrorTrackingCoercer, ExceptionLike } from "../types.ts";

// Structural subset of the DOM `ErrorEvent`.
interface ErrorEventLike {
	message: string;
	error?: unknown;
}

interface ErrorEventLocation {
	filename?: string;
	lineno?: number;
	colno?: number;
}

export class ErrorEventCoercer implements ErrorTrackingCoercer<ErrorEventLike> {
	match(err: unknown): err is ErrorEventLike {
		if (!isErrorEvent(err)) {
			return false;
		}
		const errorEvent = err as ErrorEventLike;
		return (
			(errorEvent.error !== undefined && errorEvent.error !== null) ||
			this._hasUsableMessage(errorEvent)
		);
	}

	coerce(err: ErrorEventLike, ctx: CoercingContext): ExceptionLike {
		if (err.error !== undefined && err.error !== null) {
			return ctx.apply(err.error);
		}

		const exceptionLike = ctx.apply(err.message);
		return {
			...exceptionLike,
			stack: this._buildLocationStack(err) ?? exceptionLike.stack,
			synthetic: true,
		};
	}

	private _hasUsableMessage(err: ErrorEventLike): boolean {
		return isString(err.message) && err.message.length > 0;
	}

	private _buildLocationStack(err: ErrorEventLike): string | undefined {
		const location = err as ErrorEventLike & ErrorEventLocation;
		const lineno = location.lineno ?? 0;
		const colno = location.colno ?? 0;
		if (!isString(location.filename) || location.filename.length === 0) {
			return undefined;
		}
		// Stack lines are 1-indexed, so a zero line means the report carries no code position. The
		// browser pairs that with the document URL as `filename`, and a frame built from the two names
		// a page rather than a script, which no source map can resolve. Leaving the exception frameless
		// says the same thing without inviting a lookup that cannot succeed.
		if (lineno === 0) {
			return undefined;
		}
		// The message stays in `value`, which prevents multiline messages from being parsed as extra frames.
		return `Error\n    at ${location.filename}:${lineno}:${colno}`;
	}
}
