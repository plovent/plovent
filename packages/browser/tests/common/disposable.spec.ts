/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/tests/disposable.spec.ts.
 */

/* oxlint-disable compat/compat */
import { createDisposable } from "../../src/common/disposable.ts";

describe("createDisposable", () => {
	it("invokes teardown at most once and discards its result", () => {
		const teardown = vi.fn(() => "ignored");
		const disposable = createDisposable(teardown);

		expect(disposable.dispose()).toBeUndefined();
		expect(disposable.dispose()).toBeUndefined();
		expect(teardown).toHaveBeenCalledTimes(1);
	});

	it("contains rejected asynchronous teardown without awaiting it", async () => {
		const teardown = vi.fn(async () => {
			throw new Error("async teardown failed");
		});
		const disposable = createDisposable(teardown);

		expect(disposable.dispose()).toBeUndefined();
		await Promise.resolve();

		expect(teardown).toHaveBeenCalledTimes(1);
	});

	it("does not retry teardown after it throws", () => {
		const teardown = vi.fn(() => {
			throw new Error("failed");
		});
		const disposable = createDisposable(teardown);

		expect(() => disposable.dispose()).toThrow("failed");
		expect(disposable.dispose()).toBeUndefined();
		expect(teardown).toHaveBeenCalledTimes(1);
	});
});
