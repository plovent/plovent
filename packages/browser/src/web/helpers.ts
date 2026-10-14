/*
 * The small helpers the ported web code leans on, ported from PostHog (MIT,
 * (c) PostHog Inc.), commit dea3a53a4094c7bef72ab60f0e365a68000dfd75, in
 * posthog-js: packages/core/src/utils/type-utils.ts, string-utils.ts,
 * number-utils.ts (`clampToRange`) and index.ts (`stripUrlHash`), and
 * packages/browser-common/src/utils/general-utils.ts (`each`, `extend`,
 * `stripEmptyProperties`, `addEventListener`).
 */

import type { Logger } from "../common/index.ts";

const objectToString = Object.prototype.toString;

export const isArray = Array.isArray;

export const isFunction = (x: unknown): x is (...args: any[]) => any => typeof x === "function";

export const isObject = (x: unknown): x is Record<string, any> => x === Object(x) && !isArray(x);

export const isUndefined = (x: unknown): x is undefined => x === void 0;

export const isNull = (x: unknown): x is null => x === null;

export const isNullish = (x: unknown): x is null | undefined => isUndefined(x) || isNull(x);

export const isString = (x: unknown): x is string => objectToString.call(x) === "[object String]";

export const isNumber = (x: unknown): x is number =>
	objectToString.call(x) === "[object Number]" && !Number.isNaN(x);

export function includes(str: string, needle: string): boolean;
export function includes<T>(arr: T[], needle: T): boolean;
export function includes(str: unknown[] | string, needle: unknown): boolean {
	return (str as any).indexOf(needle) !== -1;
}

export const stripLeadingDollar = (s: string): string => s.replace(/^\$/, "");

export function stripUrlHash<T extends string | undefined>(
	url: T,
): T extends string ? string : undefined {
	if (!url) {
		return url as any;
	}
	return url.split("#")[0] as any;
}

/** Clamps a value to a range, warning when it had to. */
export function clampToRange(
	value: unknown,
	min: number,
	max: number,
	logger: Logger,
	fallbackValue?: number,
): number {
	if (min > max) {
		logger.warn("min cannot be greater than max.");
		min = max;
	}
	if (!isNumber(value)) {
		logger.warn(
			" must be a number. using max or fallback. max: " + max + ", fallback: " + fallbackValue,
		);
		return clampToRange(fallbackValue ?? max, min, max, logger);
	} else if (value > max) {
		logger.warn(" cannot be  greater than max: " + max + ". Using max value instead.");
		return max;
	} else if (value < min) {
		logger.warn(" cannot be less than min: " + min + ". Using min value instead.");
		return min;
	}
	return value;
}

export function each(obj: any, iterator: (value: any, key: any) => void): void {
	if (isNullish(obj)) {
		return;
	}
	if (isArray(obj)) {
		obj.forEach(iterator);
		return;
	}
	if (typeof FormData !== "undefined" && obj instanceof FormData) {
		obj.forEach((val: any, key: any) => {
			iterator(val, key);
		});
		return;
	}
	for (const key in obj) {
		if (Object.hasOwn(obj, key)) {
			iterator(obj[key], key);
		}
	}
}

export const extend = (
	obj: Record<string, any>,
	...args: Record<string, any>[]
): Record<string, any> => {
	for (const source of args) {
		for (const prop in source) {
			if (source[prop] !== void 0) {
				obj[prop] = source[prop];
			}
		}
	}
	return obj;
};

/** Keeps only non-empty strings and numbers. */
export const stripEmptyProperties = (p: Record<string, any>): Record<string, any> => {
	const ret: Record<string, any> = {};
	each(p, (v, k) => {
		if ((isString(v) && v.length > 0) || isNumber(v)) {
			ret[k] = v;
		}
	});
	return ret;
};

export function addEventListener(
	element: Window | Document | Element | undefined,
	event: string,
	callback: EventListener,
	options?: AddEventListenerOptions,
): void {
	const { capture = false, passive = true } = options ?? {};
	element?.addEventListener(event, callback, { capture, passive });
}
