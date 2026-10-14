/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/primitive-coercer.ts.
 */

import { isPrimitive } from "../type-utils.ts";
import type { CoercingContext, ErrorTrackingCoercer, ExceptionLike } from "../types.ts";

export type PrimitiveType = null | undefined | boolean | number | string | symbol | bigint;

export class PrimitiveCoercer implements ErrorTrackingCoercer<PrimitiveType> {
	match(candidate: unknown): candidate is PrimitiveType {
		return isPrimitive(candidate);
	}

	coerce(value: PrimitiveType, ctx: CoercingContext): ExceptionLike | undefined {
		return {
			type: "Error",
			value: `Primitive value captured as exception: ${String(value)}`,
			stack: ctx.syntheticException?.stack,
			synthetic: true,
		};
	}
}
