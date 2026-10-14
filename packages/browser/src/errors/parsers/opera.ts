/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/parsers/opera.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 */

import type { StackLineParser } from "../types.ts";
import { createFrame, UNKNOWN_FUNCTION } from "./base.ts";

const opera10Regex = / line (\d+).*script (?:in )?(\S+)(?:: in function (\S+))?$/i;

export const opera10StackLineParser: StackLineParser = (line, platform) => {
	const parts = opera10Regex.exec(line) as null | [string, string, string, string];
	return parts
		? createFrame(platform, parts[2], parts[3] || UNKNOWN_FUNCTION, +parts[1])
		: undefined;
};

const opera11Regex =
	/ line (\d+), column (\d+)\s*(?:in (?:<anonymous function: ([^>]+)>|([^)]+))\(.*\))? in (.*):\s*$/i;

export const opera11StackLineParser: StackLineParser = (line, platform) => {
	const parts = opera11Regex.exec(line) as null | [string, string, string, string, string, string];
	return parts
		? createFrame(
				platform,
				parts[5],
				parts[3] || parts[4] || UNKNOWN_FUNCTION,
				+parts[1],
				+parts[2],
			)
		: undefined;
};
