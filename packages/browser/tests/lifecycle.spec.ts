/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/tests/lifecycle.spec.ts.
 */

import type { Mock } from "vitest";

import { analytics } from "../src/analytics.ts";
import { type BrowserFetch, createPostHog } from "./support/core.ts";

interface MutableNavigator {
	onLine: boolean;
}

describe("browser-next analytics lifecycle", () => {
	const descriptors = new Map<PropertyKey, PropertyDescriptor | undefined>();
	let events: EventTarget;
	let add: Mock;
	let remove: Mock;

	beforeEach(() => {
		events = new EventTarget();
		add = vi.fn(events.addEventListener.bind(events));
		remove = vi.fn(events.removeEventListener.bind(events));
		for (const [key, value] of [
			["addEventListener", add],
			["removeEventListener", remove],
			["onpagehide", null],
		] as const) {
			descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const key of ["addEventListener", "removeEventListener", "onpagehide"]) {
			const descriptor = descriptors.get(key);
			if (descriptor) {
				Object.defineProperty(globalThis, key, descriptor);
			} else {
				delete (globalThis as Record<string, unknown>)[key];
			}
		}
		descriptors.clear();
		vi.useRealTimers();
	});

	it("initiates an uncompressed headered keepalive request synchronously on pagehide", async () => {
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			extensions: [analytics({ flushAt: 100, flushInterval: 0 })],
		});
		await posthog.capture("first", { value: "one" }, { uuid: "first-uuid" });
		await posthog.capture("second", { value: "two" }, { uuid: "second-uuid" });
		expect(fetch).not.toHaveBeenCalled();

		events.dispatchEvent(new Event("pagehide"));

		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0]!;
		expect(String(url)).toBe("https://ingest.example.com/i/v1/analytics/events");
		expect(init).toMatchObject({ method: "POST", credentials: "omit", keepalive: true });
		expect(init?.headers).toMatchObject({
			"Content-Type": "application/json",
			Authorization: "Bearer ph_test",
			"PostHog-Sdk-Info": expect.stringMatching(/^plovent-browser\//),
			"PostHog-Attempt": "1",
			"PostHog-Request-Id": expect.any(String),
			"PostHog-Request-Timestamp": expect.any(String),
		});
		expect(init?.headers).not.toHaveProperty("Content-Encoding");
		const body = JSON.parse(String(init?.body)) as {
			batch: Array<{ event: string; uuid: string }>;
		};
		expect(body.batch.map(({ event, uuid }) => [event, uuid])).toEqual([
			["first", "first-uuid"],
			["second", "second-uuid"],
		]);

		posthog.optOut();
		await posthog.dispose();
		expect(remove.mock.calls.map(([event]) => event)).toEqual(
			expect.arrayContaining(["online", "offline", "pagehide"]),
		);
	});

	it("leaves the batch a keepalive request still carries out of teardown", async () => {
		// The drill of 2026-10-15: a page closed while its first batch was in
		// flight, and teardown sent that batch again, so the server kept two of
		// each. Sent keepalive, the browser finishes it after the page is gone.
		const requests: RequestInit[] = [];
		const fetch: BrowserFetch = async (_input, init = {}) => {
			requests.push(init);
			if (requests.length === 1) {
				return new Promise(() => {});
			}
			return new Response("{}", { status: 200 });
		};
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			extensions: [analytics({ flushAt: 1, flushInterval: 0 })],
		});
		await posthog.capture("$pageview", undefined, { uuid: "pageview-uuid" });
		await Promise.resolve();
		await posthog.capture("$pageleave", undefined, { uuid: "pageleave-uuid" });

		events.dispatchEvent(new Event("pagehide"));

		expect(requests).toHaveLength(2);
		expect(requests[0]?.keepalive).toBe(true);
		expect(requests[1]?.keepalive).toBe(true);
		const teardown = JSON.parse(String(requests[1]?.body)) as { batch: Array<{ uuid: string }> };
		expect(teardown.batch.map(({ uuid }) => uuid)).toEqual(["pageleave-uuid"]);
		posthog.optOut();
		await posthog.dispose();
	});

	it("sends again at teardown a batch in flight without keepalive", async () => {
		// The immediate capture takes most of the budget, so the queued batch
		// goes without keepalive; once it settles, teardown has room to resend.
		const requests: RequestInit[] = [];
		const answers: Array<(response: Response) => void> = [];
		const fetch: BrowserFetch = async (_input, init = {}) => {
			requests.push(init);
			if (init.keepalive && requests.length > 2) {
				return new Response("{}", { status: 200 });
			}
			return new Promise((resolve) => answers.push(resolve));
		};
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			extensions: [analytics({ flushAt: 1, flushInterval: 0 })],
		});
		const immediate = posthog.captureImmediate(
			"immediate",
			{ value: "x".repeat(30_000) },
			{ uuid: "immediate-uuid" },
		);
		await Promise.resolve();
		await posthog.capture("big", { value: "x".repeat(30_000) }, { uuid: "big-uuid" });
		await vi.waitFor(() => expect(requests).toHaveLength(2));
		expect(requests[0]?.keepalive).toBe(true);
		expect(requests[1]?.keepalive).toBeUndefined();

		answers[0]?.(new Response("{}", { status: 200 }));
		await immediate;
		events.dispatchEvent(new Event("pagehide"));

		expect(requests).toHaveLength(3);
		expect(requests[2]?.keepalive).toBe(true);
		const teardown = JSON.parse(String(requests[2]?.body)) as { batch: Array<{ uuid: string }> };
		expect(teardown.batch.map(({ uuid }) => uuid)).toEqual(["big-uuid"]);
		posthog.optOut();
		await posthog.dispose();
	});

	it("uses unload only when pagehide is unavailable", async () => {
		delete (globalThis as Record<string, unknown>).onpagehide;
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			extensions: [analytics({ flushAt: 100, flushInterval: 0 })],
		});
		await posthog.capture("queued");

		events.dispatchEvent(new Event("pagehide"));
		expect(fetch).not.toHaveBeenCalled();
		events.dispatchEvent(new Event("unload"));
		expect(fetch).toHaveBeenCalledTimes(1);

		posthog.optOut();
		await posthog.dispose();
	});

	it("retains work while offline and redrives it once when online fires", async () => {
		const navigator: MutableNavigator = { onLine: false };
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator,
			fetch,
			extensions: [analytics({ flushAt: 1, flushInterval: 10 })],
		});

		await posthog.capture("offline");
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();

		navigator.onLine = true;
		events.dispatchEvent(new Event("online"));
		await Promise.resolve();
		await Promise.resolve();
		expect(fetch).toHaveBeenCalledTimes(1);

		events.dispatchEvent(new Event("online"));
		await Promise.resolve();
		expect(fetch).toHaveBeenCalledTimes(1);
		await posthog.dispose();
	});

	it("does not lose a staged batch when the browser goes offline before delivery starts", async () => {
		const navigator: MutableNavigator = { onLine: true };
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator,
			fetch,
			extensions: [analytics({ flushAt: 1, flushInterval: 0 })],
		});

		posthog.capture("staged");
		navigator.onLine = false;
		events.dispatchEvent(new Event("offline"));
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();

		navigator.onLine = true;
		events.dispatchEvent(new Event("online"));
		await posthog.flush();
		expect(fetch).toHaveBeenCalledTimes(1);
		await posthog.dispose();
	});

	it("removes analytics lifecycle callbacks even when another extension cleanup stalls", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			extensions: [
				analytics({ flushAt: 100, flushInterval: 0 }),
				{ name: "stalled-cleanup", setup() {}, dispose: () => new Promise(() => {}) },
			],
		});
		await posthog.capture("shutdown");

		const shutdown = posthog.shutdown(5);
		await vi.advanceTimersByTimeAsync(5);
		await shutdown;
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(remove.mock.calls.map(([event]) => event)).toEqual(
			expect.arrayContaining(["online", "offline", "pagehide"]),
		);

		events.dispatchEvent(new Event("pagehide"));
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("preserves FIFO by stopping at an over-budget teardown head", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetch = vi.fn<BrowserFetch>().mockResolvedValue(new Response("{}", { status: 200 }));
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			debug: true,
			extensions: [analytics({ flushAt: 100, flushInterval: 0 })],
		});
		await posthog.capture("oversized_head", { value: "x".repeat(53_000) });
		await posthog.capture("small_tail");

		events.dispatchEvent(new Event("pagehide"));

		expect(fetch).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			"[plovent]",
			"Analytics teardown skipped 2 events outside the keepalive budget",
		);
		posthog.optOut();
		await posthog.dispose();
	});

	it("keeps aggregate teardown bodies below the conservative shared quota", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const bodies: string[] = [];
		const fetch: BrowserFetch = async (_input, init = {}) => {
			bodies.push(String(init.body));
			return new Response("{}", { status: 200 });
		};
		const posthog = await createPostHog({
			projectToken: "ph_test",
			capturePageview: false,
			storage: false,
			navigator: { onLine: true },
			fetch,
			debug: true,
			extensions: [analytics({ flushAt: 100, flushInterval: 0 })],
		});
		await posthog.capture("first", { value: "é".repeat(15_000) });
		await posthog.capture("second", { value: "é".repeat(15_000) });

		events.dispatchEvent(new Event("pagehide"));

		expect(bodies).toHaveLength(1);
		expect(new TextEncoder().encode(bodies[0]).byteLength).toBeLessThanOrEqual(
			Math.floor(64 * 1024 * 0.8),
		);
		expect(
			(JSON.parse(bodies[0]!) as { batch: Array<{ event: string }> }).batch.map(
				({ event }) => event,
			),
		).toEqual(["first"]);
		expect(warn).toHaveBeenCalledWith(
			"[plovent]",
			"Analytics teardown skipped 1 event outside the keepalive budget",
		);

		posthog.optOut();
		await posthog.dispose();
	});
});
