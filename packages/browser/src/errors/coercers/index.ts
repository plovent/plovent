/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/index.ts.
 */

export { DOMExceptionCoercer } from "./dom-exception-coercer.ts";
export { ErrorCoercer } from "./error-coercer.ts";
export { ErrorEventCoercer } from "./error-event-coercer.ts";
export { EventCoercer } from "./event-coercer.ts";
export { ObjectCoercer } from "./object-coercer.ts";
export { type PrimitiveType, PrimitiveCoercer } from "./primitive-coercer.ts";
export { PromiseRejectionEventCoercer } from "./promise-rejection-event.ts";
export { StringCoercer } from "./string-coercer.ts";
