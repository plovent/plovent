/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/parsers/winjs.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 */

import type { StackLineParser } from "../types.ts";
import { createFrame, UNKNOWN_FUNCTION } from "./base.ts";

const winjsRegex =
	/^\s*at (?:((?:\[object object\])?.+) )?\(?((?:[-a-z]+):.*?):(\d+)(?::(\d+))?\)?\s*$/i;

export const winjsStackLineParser: StackLineParser = (line, platform) => {
	const parts = winjsRegex.exec(line) as null | [string, string, string, string, string];

	return parts
		? createFrame(
				platform,
				parts[2],
				parts[1] || UNKNOWN_FUNCTION,
				+parts[3],
				parts[4] ? +parts[4] : undefined,
			)
		: undefined;
};
