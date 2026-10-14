// @vitest-environment jsdom
/**
 * Exception processing is a part of the errors extension of its own
 * (src/errors/processing.ts): the handlers go in at once, and what they catch
 * before processing has loaded waits for it, then goes with the time it was
 * caught. Processing loads when the page is next idle, or on the first
 * exception; where it cannot load, nothing is sent and nothing throws.
 */

import { createTestClient, type TestClient } from "../support/test-client.ts";

type ErrorsModule = typeof import("../../src/errors/index.ts");

const win = window as unknown as {
	onerror: ((...args: unknown[]) => unknown) | null;
	requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
};

const exceptionsCaptured = (client: TestClient) =>
	client.capturedEvents.filter((captured) => captured.event === "$exception");

/** The errors extension, its processing chunk counted, and, where given, held until `release()`. */
async function withProcessing(behaviour: "load" | "hold" | "fail" = "load") {
	vi.resetModules();
	let loads = 0;
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.doMock("../../src/errors/processing.ts", async (importOriginal) => {
		loads++;
		if (behaviour === "fail") {
			throw new Error("blocked by a content blocker");
		}
		if (behaviour === "hold") {
			await held;
		}
		return importOriginal();
	});
	const module: ErrorsModule = await import("../../src/errors/index.ts");
	return { module, loads: () => loads, release };
}

beforeEach(() => {
	win.onerror = null;
	delete win.requestIdleCallback;
});

afterEach(() => {
	vi.doUnmock("../../src/errors/processing.ts");
	vi.useRealTimers();
});

describe("exception processing, loaded lazily", () => {
	it("is asked for when the page is next idle, with no exception yet", async () => {
		const idle: Array<() => void> = [];
		win.requestIdleCallback = (callback) => idle.push(callback);
		const { module, loads } = await withProcessing();
		const client = createTestClient();
		const extension = module.errors({ capture: true });
		await extension.setup(client);

		expect(loads()).toBe(0);
		expect(idle).toHaveLength(1);
		idle[0]!();
		expect(await extension.ready()).toBe(true);
		expect(loads()).toBe(1);

		// Loaded: what is caught now is sent at once, as caught.
		win.onerror?.call(window, "message", "source", 0, 0, new Error("after idle"));
		expect(exceptionsCaptured(client)).toHaveLength(1);
		expect(exceptionsCaptured(client)[0]?.options).toBeUndefined();
		extension.dispose?.();
	});

	it("is asked for after a second where the browser has no idle callback", async () => {
		vi.useFakeTimers();
		const { module, loads } = await withProcessing();
		const extension = module.errors({ capture: true });
		await extension.setup(createTestClient());
		expect(loads()).toBe(0);
		await vi.advanceTimersByTimeAsync(1000);
		vi.useRealTimers();
		expect(await extension.ready()).toBe(true);
		expect(loads()).toBe(1);
		extension.dispose?.();
	});

	it("holds what is caught before it has loaded, then sends it with the time it was caught", async () => {
		const { module, release } = await withProcessing("hold");
		const client = createTestClient();
		const extension = module.errors({ capture: true });
		await extension.setup(client);

		const before = Date.now();
		win.onerror?.call(window, "message", "source", 0, 0, new TypeError("early"));
		extension.captureException(new Error("reported early"), { step: "checkout" });
		const after = Date.now();
		expect(exceptionsCaptured(client)).toHaveLength(0);

		release();
		expect(await extension.ready()).toBe(true);
		const captured = exceptionsCaptured(client);
		const valueOf = (properties: Record<string, unknown>) =>
			(properties.$exception_list as Array<{ value?: string }> | undefined)?.[0]?.value;
		expect(captured.map((one) => valueOf(one.properties))).toEqual(["early", "reported early"]);
		expect(captured[1]?.properties.step).toBe("checkout");
		for (const one of captured) {
			const timestamp = (one.options as { timestamp?: Date } | undefined)?.timestamp;
			expect(timestamp).toBeInstanceOf(Date);
			expect(timestamp!.getTime()).toBeGreaterThanOrEqual(before);
			expect(timestamp!.getTime()).toBeLessThanOrEqual(after);
		}
		extension.dispose?.();
	});

	it("keeps at most a hundred waiting", async () => {
		const { module, release } = await withProcessing("hold");
		const client = createTestClient();
		const extension = module.errors();
		await extension.setup(client);
		for (let i = 0; i < 150; i++) {
			extension.captureException(new Error(`reported ${i}`));
		}
		release();
		await extension.ready();
		expect(exceptionsCaptured(client)).toHaveLength(100);
		extension.dispose?.();
	});

	it("sends nothing, and never throws, where it cannot load", async () => {
		const { module } = await withProcessing("fail");
		const warn = vi.fn();
		const client = createTestClient({
			logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as never,
		});
		const extension = module.errors({ capture: true });
		await extension.setup(client);

		expect(() =>
			win.onerror?.call(window, "message", "source", 0, 0, new Error("x")),
		).not.toThrow();
		expect(() => extension.captureException(new Error("y"))).not.toThrow();
		expect(await extension.ready()).toBe(false);
		expect(exceptionsCaptured(client)).toHaveLength(0);
		expect(warn).toHaveBeenCalledWith(
			"exception capture could not load its processing: exceptions are not sent",
		);
		extension.dispose?.();
	});
});
