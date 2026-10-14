/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/string-coercer.ts.
 */

import type { CoercingContext, ErrorTrackingCoercer, ExceptionLike } from "../types.ts";

const ERROR_TYPES_PATTERN =
	/^(?:[Uu]ncaught (?:exception: )?)?(?:((?:Eval|Internal|Range|Reference|Syntax|Type|URI|)Error): )?(.*)$/i;

export class StringCoercer implements ErrorTrackingCoercer<string> {
	match(input: unknown): input is string {
		return typeof input === "string";
	}

	coerce(input: string, ctx: CoercingContext): ExceptionLike {
		const [type, value] = this.getInfos(input);
		return {
			type: type ?? "Error",
			value: value ?? input,
			stack: ctx.syntheticException?.stack,
			synthetic: true,
		};
	}

	getInfos(candidate: string): [string, string] {
		let type = "Error";
		let value = candidate;
		const groups = candidate.match(ERROR_TYPES_PATTERN);
		if (groups) {
			type = groups[1] as string;
			value = groups[2] as string;
		}
		return [type, value];
	}
}
