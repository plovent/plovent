/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/object-coercer.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 */

import { isEmptyString, isError, isEvent, isString } from "../type-utils.ts";
import {
	type CoercingContext,
	type ErrorTrackingCoercer,
	type ExceptionLike,
	type SeverityLevel,
	severityLevels,
} from "../types.ts";
import { extractExceptionKeysForMessage } from "./utils.ts";

type ObjectLike = Record<string, unknown>;

export class ObjectCoercer implements ErrorTrackingCoercer<ObjectLike> {
	match(candidate: unknown): candidate is ObjectLike {
		return typeof candidate === "object" && candidate !== null;
	}

	coerce(candidate: ObjectLike, ctx: CoercingContext): ExceptionLike | undefined {
		const errorProperty = this.getErrorPropertyFromObject(candidate);
		if (errorProperty) {
			return ctx.apply(errorProperty);
		}
		return {
			type: this.getType(candidate),
			value: this.getValue(candidate),
			stack: this.getStack(candidate) ?? ctx.syntheticException?.stack,
			level: this.isSeverityLevel(candidate.level) ? candidate.level : "error",
			synthetic: true,
		};
	}

	getType(err: Record<string, unknown>): string {
		if (isEvent(err)) {
			return err.constructor.name;
		}
		const name = "name" in err ? err.name : undefined;
		return isString(name) && !isEmptyString(name) ? name : "Error";
	}

	getValue(err: object) {
		if ("name" in err && typeof err.name === "string") {
			let message = `'${err.name}' captured as exception`;

			if ("message" in err && typeof err.message === "string") {
				message += ` with message: '${err.message}'`;
			}

			return message;
		} else if ("message" in err && typeof err.message === "string") {
			return err.message;
		}

		const className = this.getObjectClassName(err);
		const keys = extractExceptionKeysForMessage(err);

		return `${className && className !== "Object" ? `'${className}'` : "Object"} captured as exception with keys: ${keys}`;
	}

	private isSeverityLevel(x: unknown): x is SeverityLevel {
		return isString(x) && !isEmptyString(x) && severityLevels.indexOf(x as SeverityLevel) >= 0;
	}

	private getStack(candidate: ObjectLike): string | undefined {
		try {
			if (isString(candidate.stacktrace) && candidate.stacktrace.length > 0) {
				return candidate.stacktrace;
			}
			return isString(candidate.stack) && candidate.stack.length > 0 ? candidate.stack : undefined;
		} catch {
			return undefined;
		}
	}

	/** If a plain object has a property that is an `Error`, return this error. */
	private getErrorPropertyFromObject(obj: Record<string, unknown>): Error | undefined {
		for (const prop in obj) {
			if (Object.prototype.hasOwnProperty.call(obj, prop)) {
				const value = obj[prop];
				if (isError(value)) {
					return value;
				}
			}
		}

		return undefined;
	}

	private getObjectClassName(obj: unknown): string | undefined {
		try {
			const prototype: { constructor: { name: string } } | null = Object.getPrototypeOf(obj);
			return prototype ? prototype.constructor.name : undefined;
		} catch {
			return undefined;
		}
	}
}
