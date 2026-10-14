/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/coercers/promise-rejection-event.spec.ts.
 */

import type { CoercingContext } from "../../src/errors/types.ts";
import { PromiseRejectionEventCoercer } from "../../src/errors/coercers/promise-rejection-event.ts";

type PromiseRejectionEventTypes = "rejectionhandled" | "unhandledrejection";

type PromiseRejectionEventInit = {
	promise: Promise<any>;
	reason: any;
};

class PromiseRejectionEvent extends Event {
	public readonly promise: Promise<any>;
	public readonly reason: any;

	public constructor(type: PromiseRejectionEventTypes, options: PromiseRejectionEventInit) {
		super(type);

		this.promise = options.promise;
		this.reason = options.reason;
	}
}

describe("PromiseRejectionEventCoercer", () => {
	const coercer = new PromiseRejectionEventCoercer();

	it("should coerce event with reason is a primitive", () => {
		const pre = new PromiseRejectionEvent("unhandledrejection", {
			promise: Promise.resolve("wat"),
			reason: "My house is on fire",
		});

		const ctx = {
			apply: vi.fn(() => ({
				type: "MockType",
				value: "MockValue",
				synthetic: true,
			})),
			next: vi.fn(),
		} as CoercingContext;

		expect(coercer.coerce(pre, ctx)).toMatchObject({
			type: "UnhandledRejection",
			value: "Non-Error promise rejection captured with value: My house is on fire",
			synthetic: true,
		});
	});

	it("should coerce event with reason is an error", () => {
		class CustomTestError extends Error {
			constructor(message: string) {
				super(message);
				this.name = "CustomTestError";
			}
		}

		const pre = new PromiseRejectionEvent("unhandledrejection", {
			promise: Promise.resolve("wat"),
			reason: new CustomTestError("My house is on fire"),
		});

		const ctx = {
			apply: vi.fn((err: Error) => ({
				type: err.name,
				value: err.message,
				stack: err.stack,
				synthetic: false,
			})),
			next: vi.fn(),
		} as CoercingContext;

		expect(coercer.coerce(pre, ctx)).toMatchObject({
			type: "CustomTestError",
			value: "My house is on fire",
			synthetic: false,
		});
	});
});
