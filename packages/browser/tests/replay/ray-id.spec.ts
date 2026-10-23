/**
 * @vitest-environment node
 *
 * Cloudflare's Ray ID in recorded requests: kept from the response's `cf-ray`
 * where the wrappers read responses but headers are not recorded, and from a
 * `Server-Timing: cf-ray;desc="…"` entry, which `@plovent/worker` adds, where
 * only timings are recorded. Plovent's addition; it names a request, not a
 * person.
 */

import { getRecordNetworkPlugin } from "../../src/replay/network-plugin.ts";
import type {
	CapturedNetworkRequest,
	NetworkRecordOptions,
} from "../../src/replay/network-types.ts";

const RAY = "8d3f2c1b7a9e1234-LHR";

function observed(
	options: Partial<NetworkRecordOptions>,
	downstream: typeof fetch = async () =>
		new Response("ok", {
			headers: { "cf-ray": RAY, "content-type": "text/plain", "x-other": "1" },
		}),
) {
	const callbacks: Array<(entries: PerformanceObserverEntryList) => void> = [];
	class MockPerformanceObserver {
		static supportedEntryTypes = ["resource"];
		constructor(private readonly _callback: (entries: PerformanceObserverEntryList) => void) {}
		observe() {
			callbacks.push(this._callback);
		}
		disconnect() {}
	}
	vi.stubGlobal("PerformanceObserver", MockPerformanceObserver);
	const mockWindow = {
		fetch: downstream,
		performance: { now: () => Date.now(), getEntries: () => [], getEntriesByName: () => [] },
		PerformanceObserver: MockPerformanceObserver,
		XMLHttpRequest: class {
			open() {}
			send() {}
			setRequestHeader() {}
			addEventListener() {}
			removeEventListener() {}
		},
	} as any;
	const recorded: CapturedNetworkRequest[] = [];
	const full = {
		recordHeaders: false,
		recordBody: false,
		recordPerformance: true,
		initiatorTypes: ["fetch", "xmlhttprequest"],
		performanceEntryTypeToObserve: ["resource"],
		payloadSizeLimitBytes: 1_000_000,
		payloadHostDenyList: [],
		maskRequestFn: (request: CapturedNetworkRequest) => request,
		...options,
	} as unknown as NetworkRecordOptions;
	const plugin = getRecordNetworkPlugin(full);
	const cleanup = plugin.observer(
		(data: { requests: CapturedNetworkRequest[] }) => recorded.push(...data.requests),
		mockWindow,
		full,
	);
	return { mockWindow, recorded, callbacks, cleanup };
}

describe("Cloudflare's Ray ID in recorded requests", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("keeps the response's cf-ray, and nothing else of its headers, where headers are not recorded", async () => {
		vi.useFakeTimers();
		const { mockWindow, recorded, cleanup } = observed({ recordBody: true });
		await mockWindow.fetch("https://example.com/api/cart");
		await vi.runAllTimersAsync();
		const request = recorded.find((entry) => entry.name === "https://example.com/api/cart");
		expect(request?.responseHeaders).toEqual({ "cf-ray": RAY });
		cleanup();
	});

	it("keeps every header where headers are recorded, the Ray ID among them", async () => {
		vi.useFakeTimers();
		const { mockWindow, recorded, cleanup } = observed({ recordHeaders: true });
		await mockWindow.fetch("https://example.com/api/cart");
		await vi.runAllTimersAsync();
		const request = recorded.find((entry) => entry.name === "https://example.com/api/cart");
		expect(request?.responseHeaders).toMatchObject({ "cf-ray": RAY, "x-other": "1" });
		cleanup();
	});

	it("keeps nothing for a response without one", async () => {
		vi.useFakeTimers();
		const { mockWindow, recorded, cleanup } = observed(
			{ recordBody: true },
			async () => new Response("ok", { headers: { "content-type": "text/plain" } }),
		);
		await mockWindow.fetch("https://example.com/api/cart");
		await vi.runAllTimersAsync();
		const request = recorded.find((entry) => entry.name === "https://example.com/api/cart");
		expect(request?.responseHeaders).toBeUndefined();
		cleanup();
	});

	it("reads it from Server-Timing where only timings are recorded", () => {
		const { recorded, callbacks, cleanup } = observed({});
		const timing = (name: string, description: string) => ({
			name,
			duration: 0,
			description,
			toJSON() {
				return { name, duration: 0, description };
			},
		});
		const entry = (name: string, serverTiming: unknown[]) => ({
			name,
			entryType: "resource",
			initiatorType: "fetch",
			startTime: 10,
			responseEnd: 20,
			serverTiming,
			toJSON() {
				return { name, entryType: "resource", initiatorType: "fetch", startTime: 10 };
			},
		});
		callbacks[0]!({
			getEntries: () => [
				entry("https://example.com/api/cart", [timing("cf-ray", RAY), timing("db", "")]),
				entry("https://example.com/api/other", [timing("cf-ray", "not a ray id")]),
			],
		} as unknown as PerformanceObserverEntryList);
		const cart = recorded.find((request) => request.name === "https://example.com/api/cart");
		const other = recorded.find((request) => request.name === "https://example.com/api/other");
		expect(cart?.responseHeaders).toEqual({ "cf-ray": RAY });
		expect(other?.responseHeaders).toBeUndefined();
		cleanup();
	});
});
