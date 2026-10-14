/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/utils.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 */

export function truncate(str: string, max: number = 0): string {
	if (typeof str !== "string" || max === 0) {
		return str;
	}
	return str.length <= max ? str : `${str.slice(0, max)}...`;
}

/**
 * Given any captured exception, extract its keys and create a sorted
 * and truncated list that will be used inside the event message.
 * eg. `Non-error exception captured with keys: foo, bar, baz`
 */
export function extractExceptionKeysForMessage(err: object, maxLength = 40): string {
	const keys = Object.keys(err);
	keys.sort();

	if (!keys.length) {
		return "[object has no keys]";
	}

	for (let i = keys.length; i > 0; i--) {
		const serialized = keys.slice(0, i).join(", ");
		if (serialized.length > maxLength) {
			continue;
		}
		if (i === keys.length) {
			return serialized;
		}
		return serialized.length <= maxLength ? serialized : `${serialized.slice(0, maxLength)}...`;
	}

	return "";
}
