/**
 * @vitest-environment jsdom
 *
 * Sending recordings: Capture V1's backoff, held while the browser is
 * offline, and a bounded backlog; and as the page goes, gzipped at once and
 * sent by beacon within the browser's budget.
 */

import { gunzipSync, strFromU8 } from "fflate";
import { retryDelayMs, SnapshotSender, UNLOAD_BUDGET_BYTES } from "../../src/replay/upload.ts";
import { fakeClient } from "./support.ts";

const batch = (size = 10) => ({
	sessionId: "session-1",
	windowId: "window-1",
	distinctId: "distinct-1",
	data: [{ type: 3, timestamp: 1, data: { source: 2 } }],
	size,
});

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("retryDelayMs", () => {
	it("doubles from three seconds to thirty, jittered by half either way", () => {
		expect(retryDelayMs(1, () => 0)).toBe(1500);
		expect(retryDelayMs(1, () => 0.5)).toBe(3000);
		expect(retryDelayMs(1, () => 1)).toBe(4500);
		expect(retryDelayMs(2, () => 0.5)).toBe(6000);
		expect(retryDelayMs(5, () => 1)).toBe(30_000);
		expect(retryDelayMs(1, () => Number.NaN)).toBe(3000);
	});
});

describe("SnapshotSender", () => {
	it("holds retries while the browser is offline, and resumes when it is back", async () => {
		let online = false;
		vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
		const fake = fakeClient({ respond: () => ({ statusCode: 0 }) });
		const sender = new SnapshotSender(fake.client, () => "/s/");
		sender.send(batch());
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.sent).toHaveLength(1);

		online = true;
		window.dispatchEvent(new Event("online"));
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.sent).toHaveLength(2);
		sender.dispose();
	});

	it("drops a batch refused over a rate limit, as posthog-js does, sending it no more", async () => {
		const fake = fakeClient({
			respond: () => ({ statusCode: 429, text: "rate limited" }),
		});
		const sender = new SnapshotSender(fake.client, () => "/s/");
		expect(() => sender.send(batch())).not.toThrow();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(fake.sent).toHaveLength(1);
		// Not paused: the next batch is sent, as posthog-js sends it.
		sender.send(batch());
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.sent).toHaveLength(2);
		sender.dispose();
	});

	it("keeps at most ten megabytes waiting to be retried, dropping the oldest", async () => {
		const fake = fakeClient({ respond: () => ({ statusCode: 503 }) });
		const sender = new SnapshotSender(fake.client, () => "/s/");
		for (let i = 0; i < 4; i++) {
			sender.send(batch(4 * 1024 * 1024));
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.sent).toHaveLength(4);
		const firstUuids = fake.sent.map((request) => request.events[0]?.uuid);

		await vi.advanceTimersByTimeAsync(5000);
		const retried = fake.sent.slice(4).map((request) => request.events[0]?.uuid);
		expect(retried).toEqual(firstUuids.slice(2));
		sender.dispose();
	});

	it("hands what waits for a retry to the browser as the page goes, gzipped", async () => {
		const fake = fakeClient({ respond: () => ({ statusCode: 503 }) });
		const sender = new SnapshotSender(fake.client, () => "/s/");
		sender.send(batch());
		await vi.advanceTimersByTimeAsync(0);
		sender.flushOnUnload();
		expect(fake.sent).toHaveLength(2);
		expect(fake.sent[1]?.init.transport).toBe("sendBeacon");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.sent).toHaveLength(2);
	});
});

describe("as the page goes", () => {
	beforeEach(() => {
		// the same uuid and time each call, so a batch gzips to the same size each time
		vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
			"0199a1b2-0000-7000-8000-000000000001",
		);
		vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));
	});

	const gzippedSize = (unloadBudgetBytes = Number.MAX_SAFE_INTEGER) => {
		const fake = fakeClient();
		new SnapshotSender(fake.client, () => "/s/", Date.now, unloadBudgetBytes).sendOnUnload(batch());
		return fake.sent[0]?.init.gzippedBody?.length ?? 0;
	};

	it("gzips the batch at once and sends it by beacon, as gzip-js", () => {
		const fake = fakeClient();
		const sender = new SnapshotSender(fake.client, () => "/s/");
		expect(sender.sendOnUnload(batch())).toBe(true);
		expect(fake.sent).toHaveLength(1);
		const [request] = fake.sent;
		expect(request?.init).toMatchObject({ method: "POST", transport: "sendBeacon" });
		expect(request?.init.body).toBeUndefined();
		expect(request?.init.compression).toBeUndefined();
		const inflated = JSON.parse(strFromU8(gunzipSync(request!.init.gzippedBody!)));
		expect(inflated).toEqual([
			expect.objectContaining({
				event: "$snapshot",
				properties: expect.objectContaining({ $session_id: "session-1", token: "phc_token" }),
			}),
		]);
		expect(request?.init.query?._).toBe(String(Date.now()));
	});

	it("sends a batch that fits the budget exactly, and keeps one a byte over it", () => {
		const size = gzippedSize();
		expect(size).toBeGreaterThan(0);
		expect(size).toBeLessThan(UNLOAD_BUDGET_BYTES);

		const fits = fakeClient();
		expect(new SnapshotSender(fits.client, () => "/s/", Date.now, size).sendOnUnload(batch())).toBe(
			true,
		);
		expect(fits.sent).toHaveLength(1);

		const over = fakeClient();
		expect(
			new SnapshotSender(over.client, () => "/s/", Date.now, size - 1).sendOnUnload(batch()),
		).toBe(false);
		expect(over.sent).toEqual([]);
	});

	it("counts every batch a page sends as it goes against one budget, renewed if the page stays", async () => {
		const size = gzippedSize();
		const fake = fakeClient();
		const sender = new SnapshotSender(fake.client, () => "/s/", Date.now, size * 2 - 1);
		expect(sender.sendOnUnload(batch())).toBe(true);
		expect(sender.sendOnUnload(batch())).toBe(false);
		expect(fake.sent).toHaveLength(1);

		// a cancelled unload, or a page kept in the back-forward cache, has its budget again
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sender.sendOnUnload(batch())).toBe(true);
		expect(fake.sent).toHaveLength(2);
	});

	it("sends what waits for a retry while the budget lasts, and drops the rest", async () => {
		const size = gzippedSize();
		const fake = fakeClient({ respond: () => ({ statusCode: 503 }) });
		const sender = new SnapshotSender(fake.client, () => "/s/", Date.now, size + 10);
		sender.send(batch());
		sender.send(batch());
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.sent).toHaveLength(2);
		sender.flushOnUnload();
		const beacons = fake.sent.filter((request) => request.init.transport === "sendBeacon");
		expect(beacons).toHaveLength(1);
	});

	it("drops, rather than keeps, a batch while recordings are quota limited", async () => {
		const fake = fakeClient({
			respond: () => ({ statusCode: 200, json: { status: "Ok", quota_limited: ["recordings"] } }),
		});
		const sender = new SnapshotSender(fake.client, () => "/s/");
		sender.send(batch());
		await vi.advanceTimersByTimeAsync(0);
		expect(sender.sendOnUnload(batch())).toBe(true);
		expect(fake.sent).toHaveLength(1);
	});
});
