/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/tests/named-error.spec.ts.
 */

import { describe, expect, it } from "vitest";

import { captureFailure } from "../src/capture-summary.ts";
import { defineErrorName } from "../src/named-error.ts";

const withFrozenErrorName = (run: () => void): void => {
	const descriptor = Object.getOwnPropertyDescriptor(Error.prototype, "name") ?? {
		value: "Error",
		writable: true,
		enumerable: false,
		configurable: true,
	};
	Object.defineProperty(Error.prototype, "name", {
		value: "Error",
		writable: false,
		configurable: true,
	});
	try {
		run();
	} finally {
		Object.defineProperty(Error.prototype, "name", descriptor);
	}
};

describe("defineErrorName", () => {
	it("defines name with the same descriptor a plain assignment would produce", () => {
		const error = new Error("timed out");
		defineErrorName(error, "AbortError");

		expect(Object.getOwnPropertyDescriptor(error, "name")).toEqual({
			value: "AbortError",
			writable: true,
			enumerable: true,
			configurable: true,
		});
	});

	it("sets the name when Error.prototype.name is non-writable", () => {
		withFrozenErrorName(() => {
			const error = new Error("timed out");
			defineErrorName(error, "AbortError");

			expect(error.name).toBe("AbortError");
		});
	});

	it("keeps captureFailure working when Error.prototype.name is non-writable", () => {
		withFrozenErrorName(() => {
			const summary = captureFailure(new Error("network down"));

			expect(summary.allPersisted).toBe(false);
			expect(summary.error?.name).toBe("PostHogCaptureError");
			expect(summary.error?.message).toBe("network down");
		});
	});
});
