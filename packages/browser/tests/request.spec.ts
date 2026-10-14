/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-next/tests/request.spec.ts.
 *
 * plovent's own, at the end: a path stays on the configured host, as the
 * deployment's `/posthog` prefix needs it to.
 */

import { type RequestRuntime, sendRequest } from "../src/request.ts";
import type { BrowserFetch } from "../src/types.ts";

const runtime = (fetch: BrowserFetch): RequestRuntime => [
	{
		api: "https://api.example.com/posthog",
		flags: "https://flags.example.com/proxy",
		assets: "https://assets.example.com/static-proxy",
	},
	"ph_test",
	fetch,
	undefined,
];

const abortableFetch = () =>
	vi.fn<BrowserFetch>(async (_, init) => {
		const signal = init?.signal;
		// An abort's reason: the caller's, or the DOMException `abort()` gives, an Error either way.
		return new Promise<Response>((_, reject) => {
			if (signal?.aborted) {
				reject(signal.reason as Error);
			} else {
				signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
			}
		});
	});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("control-plane requests", () => {
	it.each([
		[undefined, "https://api.example.com/posthog"],
		["api", "https://api.example.com/posthog"],
		["flags", "https://flags.example.com/proxy"],
		["assets", "https://assets.example.com/static-proxy"],
	] as const)("preserves the base path for target %s", async (target, host) => {
		const fetch = vi.fn<BrowserFetch>(async () => new Response("{}"));
		await sendRequest(runtime(fetch), "/endpoint", target ? { target } : {});
		expect(String(fetch.mock.calls[0]?.[0])).toBe(`${host}/endpoint?token=ph_test`);
	});

	it.each([false, true])("times out with an external signal: %s", async (external) => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const fetch = abortableFetch();
		const result = sendRequest(
			runtime(fetch),
			"/endpoint",
			{ timeoutMs: 5 },
			undefined,
			external ? controller.signal : undefined,
		);
		await vi.advanceTimersByTimeAsync(5);
		await expect(result).resolves.toMatchObject({ statusCode: 0 });
		expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		expect(controller.signal.aborted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([false, true])(
		"honors an external signal already aborted: %s",
		async (alreadyAborted) => {
			vi.useFakeTimers();
			const controller = new AbortController();
			const reason = new Error("cancelled");
			if (alreadyAborted) controller.abort(reason);
			const fetch = abortableFetch();
			const remove = vi.spyOn(controller.signal, "removeEventListener");
			const result = sendRequest(
				runtime(fetch),
				"/endpoint",
				{ timeoutMs: 100 },
				undefined,
				controller.signal,
			);
			if (!alreadyAborted) controller.abort(reason);
			await expect(result).resolves.toMatchObject({ statusCode: 0, error: reason });
			expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each([undefined, 0])("does not schedule a timeout for %s", async (timeoutMs) => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const result = sendRequest(
			runtime(abortableFetch()),
			"/endpoint",
			timeoutMs === undefined ? {} : { timeoutMs },
			undefined,
			controller.signal,
		);
		expect(vi.getTimerCount()).toBe(0);
		controller.abort();
		await expect(result).resolves.toMatchObject({ statusCode: 0 });
	});

	it.each([false, true])("cleans up after fetch failure: %s", async (fails) => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const fetch = vi.fn<BrowserFetch>(async () => {
			if (fails) throw new Error("network error");
			return new Response("{}");
		});
		await sendRequest(
			runtime(fetch),
			"/endpoint",
			{ timeoutMs: 100 },
			undefined,
			controller.signal,
		);
		expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
		expect(vi.getTimerCount()).toBe(0);
		controller.abort();
		expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
	});

	it("retains external cancellation when AbortController is unavailable", async () => {
		const controller = new AbortController();
		vi.stubGlobal("AbortController", undefined);
		const fetch = abortableFetch();
		const result = sendRequest(
			runtime(fetch),
			"/endpoint",
			{ timeoutMs: 5 },
			undefined,
			controller.signal,
		);
		controller.abort();
		await expect(result).resolves.toMatchObject({ statusCode: 0 });
		expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
	});

	it("asks /flags v3 under the deployment's /posthog prefix", async () => {
		const fetch = vi.fn<BrowserFetch>(async () => new Response("{}"));
		const prefixed: RequestRuntime = [
			{
				api: "https://site.example/posthog",
				flags: "https://site.example/posthog",
				assets: "https://site.example/posthog",
			},
			"ph_test",
			fetch,
			undefined,
		];
		await sendRequest(prefixed, "/flags/?v=3", { target: "flags", method: "POST", body: {} });
		expect(String(fetch.mock.calls[0]?.[0])).toBe(
			"https://site.example/posthog/flags/?v=3&token=ph_test",
		);
	});

	it.each(["endpoint", "//evil.example/endpoint", "/\\evil.example/endpoint"])(
		"refuses a path that could leave the configured host: %s",
		async (path) => {
			const fetch = vi.fn<BrowserFetch>(async () => new Response("{}"));
			await expect(sendRequest(runtime(fetch), path)).resolves.toMatchObject({ statusCode: 0 });
			expect(fetch).not.toHaveBeenCalled();
		},
	);
});
