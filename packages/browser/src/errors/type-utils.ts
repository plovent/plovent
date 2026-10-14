/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/utils/type-utils.ts, the guards error
 * tracking uses.
 */

export const isArray: (value: unknown) => value is unknown[] = Array.isArray;

export const isString = (x: unknown): x is string => typeof x === "string";

export const isNumber = (x: unknown): x is number => typeof x === "number" && !Number.isNaN(x);

export const isFunction = (x: unknown): x is (...args: never[]) => unknown =>
	typeof x === "function";

export const isNullish = (x: unknown): x is null | undefined => x === undefined || x === null;

export const isObject = (x: unknown): x is Record<string, unknown> =>
	x === Object(x) && !isArray(x);

export const isEmptyString = (x: unknown): boolean => isString(x) && x.trim().length === 0;

export function isPrimitive(value: unknown): boolean {
	return value === null || typeof value !== "object";
}

export function isBuiltin(candidate: unknown, className: string): boolean {
	return Object.prototype.toString.call(candidate) === `[object ${className}]`;
}

export function isError(candidate: unknown): candidate is Error {
	switch (Object.prototype.toString.call(candidate)) {
		case "[object Error]":
		case "[object Exception]":
		case "[object DOMException]":
		case "[object DOMError]":
		case "[object WebAssembly.Exception]":
			return true;
		default:
			return isInstanceOf(candidate, Error);
	}
}

export function isErrorEvent(event: unknown): boolean {
	return isBuiltin(event, "ErrorEvent");
}

export function isEvent(candidate: unknown): candidate is Event {
	return typeof Event !== "undefined" && isInstanceOf(candidate, Event);
}

function isInstanceOf(
	candidate: unknown,
	base: abstract new (...args: never[]) => unknown,
): boolean {
	try {
		return candidate instanceof base;
	} catch {
		return false;
	}
}
