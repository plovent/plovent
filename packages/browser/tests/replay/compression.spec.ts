/**
 * @vitest-environment jsdom
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/lazy-sessionrecording-compression.test.ts.
 *
 * Changed for Plovent: what upstream reads from `posthog.capture('$snapshot', …)`
 * is read from the requests the recorder sends to `/s/`; the browser's gzip is
 * stubbed in this package's gzip module, where upstream stubs `@posthog/core`;
 * a session rotates through the client's session rather than posthog-js's
 * session manager; the suppressed flush at a rotation is the minimum duration's,
 * since triggers, which upstream's case uses, are not ported. Not ported: the
 * cases that run posthog-js's request queue and its exception autocapture.
 */

import type { Mock as VitestMock } from "vitest";
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import type { SessionRecorder } from "../../src/replay/recorder.ts";
import { CONFIG, fakeClient, fakeRrweb } from "./support.ts";

type SetupOptions = {
	gzipSupported: boolean;
	gzipCompress?: VitestMock;
	minimumDurationMs?: number;
};

const createFullSnapshot = (data: Record<string, unknown> = {}) => ({
	type: 2,
	data,
	timestamp: 123,
});

const createIncrementalSnapshot = (timestamp: number) => ({
	type: 3,
	data: { source: 0, adds: [], attributes: [], removes: [], texts: [] },
	timestamp,
});

const createCustomSnapshot = () => ({
	type: 5,
	data: {
		tag: "custom",
		payload: { queued: true },
	},
	timestamp: 124,
});

async function setupRecorder({ gzipSupported, gzipCompress, minimumDurationMs }: SetupOptions) {
	vi.resetModules();
	const gzipCompressMock =
		gzipCompress ?? vi.fn(async (input: string) => new Blob([gzipSync(strToU8(input))]));
	vi.doMock("../../src/replay/gzip.ts", async (importOriginal) => {
		const actual = await importOriginal<typeof import("../../src/replay/gzip.ts")>();
		return {
			...actual,
			gzipCompress: gzipCompressMock,
			isGzipSupported: () => gzipSupported,
		};
	});
	const { SessionRecorder: Recorder } = await import("../../src/replay/recorder.ts");
	const fake = fakeClient();
	const rrweb = fakeRrweb({ quiet: true });
	// fflate's part loaded, as the recorder's synchronous paths need it (sync-gzip.ts)
	const recorder = new Recorder(fake.client, { compressEvents: true }, true, rrweb.record, {
		loaded: { gzip: { gzipSync, strFromU8, strToU8 } as never },
	});
	recorder.start({ ...CONFIG, minimumDurationMs: minimumDurationMs ?? null });
	// these tests exercise compression, not hold semantics — drop the fresh-start interaction hold
	(recorder as any)["_holdFlushUntilInteraction"] = false;
	const snapshotsSent = () =>
		fake.sent.flatMap((request) => request.events.map((event) => event.properties));
	return {
		gzipCompress: gzipCompressMock,
		emit: (event: unknown) => rrweb.emit(event as never),
		recorder: recorder as SessionRecorder & Record<string, any>,
		stopRrweb: rrweb.stop,
		takeFullSnapshot: rrweb.record.takeFullSnapshot as unknown as VitestMock,
		fake,
		snapshotsSent,
	};
}

const inflate = (data: string) => JSON.parse(strFromU8(gunzipSync(strToU8(data, true))));

describe("SessionRecorder compression paths", () => {
	afterEach(() => {
		vi.doUnmock("../../src/replay/gzip.ts");
		vi.resetModules();
	});

	it.each([
		{
			name: "async native gzip",
			gzipSupported: true,
			content: "async snapshot",
			shouldCallGzipCompress: true,
			shouldQueueCustomEvent: true,
		},
		{
			name: "synchronous fflate fallback",
			gzipSupported: false,
			content: "sync snapshot",
			shouldCallGzipCompress: false,
			shouldQueueCustomEvent: false,
		},
	])("compresses full snapshots with $name", async (testCase) => {
		let releaseCompression: () => void = () => {};
		const compressionGate = new Promise<void>((resolve) => {
			releaseCompression = resolve;
		});
		const gzipCompress = vi.fn(async (input: string) => {
			await compressionGate;
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, fake, recorder, snapshotsSent } = await setupRecorder({
			gzipSupported: testCase.gzipSupported,
			gzipCompress,
		});

		emit(createFullSnapshot({ content: testCase.content }));
		if (testCase.shouldQueueCustomEvent) {
			emit(createCustomSnapshot());
			expect(fake.sent).toEqual([]);
		}

		if (testCase.shouldCallGzipCompress) {
			expect(gzipCompress).toHaveBeenCalledWith(
				JSON.stringify({ content: testCase.content }),
				expect.any(Boolean),
				{ rethrow: true },
			);
			releaseCompression();
			await recorder["_compressionQueue"];
		} else {
			expect(gzipCompress).not.toHaveBeenCalled();
		}

		recorder["_flushBuffer"]();

		const snapshot = snapshotsSent()
			.flatMap((properties) => properties.$snapshot_data)
			.find((event: any) => event.type === 2);
		expect(snapshot).toBeDefined();
		expect(inflate(snapshot.data)).toEqual({ content: testCase.content });
		const expectedSnapshotData: unknown[] = [
			expect.objectContaining({ type: 2, cv: "2024-10", data: expect.any(String) }),
		];
		if (testCase.shouldQueueCustomEvent) {
			expectedSnapshotData.push(createCustomSnapshot());
		}
		expect(snapshotsSent()).toContainEqual(
			expect.objectContaining({ $snapshot_data: expectedSnapshotData }),
		);
	});

	it("flushes in-flight async compression before stop teardown", async () => {
		let releaseCompression: () => void = () => {};
		const compressionGate = new Promise<void>((resolve) => {
			releaseCompression = resolve;
		});
		const gzipCompress = vi.fn(async (input: string) => {
			await compressionGate;
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, fake, recorder, stopRrweb, snapshotsSent } = await setupRecorder({
			gzipSupported: true,
			gzipCompress,
		});

		emit(createFullSnapshot({ content: "stop waits for compression" }));
		recorder.stop();

		expect(stopRrweb).toHaveBeenCalled();
		expect(fake.sent).toEqual([]);

		releaseCompression();
		await recorder["_compressionQueue"];
		await Promise.resolve();

		expect(snapshotsSent()).toEqual([
			expect.objectContaining({
				$snapshot_data: [
					expect.objectContaining({ type: 2, cv: "2024-10", data: expect.any(String) }),
				],
			}),
		]);
	});

	it("discards in-flight async compression without a deferred flush", async () => {
		let releaseCompression: () => void = () => {};
		const compressionGate = new Promise<void>((resolve) => {
			releaseCompression = resolve;
		});
		const gzipCompress = vi.fn(async (input: string) => {
			await compressionGate;
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, fake, recorder, stopRrweb } = await setupRecorder({
			gzipSupported: true,
			gzipCompress,
		});

		emit(createFullSnapshot({ content: "discard pending compression" }));
		const compressionQueue = recorder["_compressionQueue"];
		recorder.discard();

		expect(stopRrweb).toHaveBeenCalled();
		expect(fake.sent).toEqual([]);

		releaseCompression();
		await compressionQueue;
		await Promise.resolve();

		expect(fake.sent).toEqual([]);
	});

	it("discards events emitted synchronously while rrweb stops", async () => {
		const { emit, fake, recorder, stopRrweb } = await setupRecorder({ gzipSupported: false });
		stopRrweb.mockImplementation(() => {
			emit(createFullSnapshot({ content: "rrweb teardown emission" }));
		});
		emit(createFullSnapshot({ content: "existing buffered snapshot" }));
		recorder["_buffer"].sessionId = "stale-session-id";
		expect(recorder["_buffer"].data.length).toBeGreaterThan(0);

		recorder.discard();

		expect(recorder["_buffer"].data).toEqual([]);
		expect(recorder["_flushBufferTimer"]).toBeUndefined();

		recorder["_flushBuffer"]();
		expect(fake.sent).toEqual([]);
	});

	it("synchronously drains pending async compression on beforeunload", async () => {
		let releaseCompression: () => void = () => {};
		const compressionGate = new Promise<void>((resolve) => {
			releaseCompression = resolve;
		});
		const gzipCompress = vi.fn(async (input: string) => {
			await compressionGate;
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, fake, recorder, snapshotsSent } = await setupRecorder({
			gzipSupported: true,
			gzipCompress,
		});

		emit(createFullSnapshot({ content: "beforeunload sync drain" }));
		recorder["_onBeforeUnload"]();

		expect(snapshotsSent()).toEqual([
			expect.objectContaining({
				$snapshot_data: [
					expect.objectContaining({ type: 2, cv: "2024-10", data: expect.any(String) }),
				],
			}),
		]);
		expect(fake.sent[0]?.init.transport).toBe("sendBeacon");

		releaseCompression();
		await recorder["_compressionQueue"];
		expect(fake.sent).toHaveLength(1);
	});

	it("drops only the event that is too large to stringify, so the rest of the queue still ships on unload", async () => {
		const gzipCompress = vi.fn(async (input: string) => {
			// hold the async path open so both events are still queued at unload
			await new Promise(() => {});
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, recorder, snapshotsSent } = await setupRecorder({
			gzipSupported: true,
			gzipCompress,
		});

		const originalStringify = JSON.stringify;
		const stringifySpy = vi
			.spyOn(JSON, "stringify")
			.mockImplementation((value: any, ...rest: any[]) => {
				const serialized = originalStringify(value, ...rest);
				if (serialized && serialized.indexOf("oversized") !== -1) {
					throw new RangeError("Invalid string length");
				}
				return serialized;
			});

		try {
			emit(createFullSnapshot({ content: "oversized" }));
			emit(createIncrementalSnapshot(456));

			expect(() => recorder["_onBeforeUnload"]()).not.toThrow();

			// whatever was sent must survive the transport's own stringify
			expect(() => JSON.stringify(snapshotsSent())).not.toThrow();
		} finally {
			stringifySpy.mockRestore();
		}

		// the oversized event is dropped, and it does not cost the event after it or the final flush
		expect(snapshotsSent()).toEqual([
			expect.objectContaining({ $snapshot_data: [expect.objectContaining({ type: 3 })] }),
		]);
	});

	it("counts an event dropped for being too large to stringify, and reports the drops with the batch", async () => {
		const gzipCompress = vi.fn(async (input: string) => {
			// hold the async path open so the events are still queued at unload
			await new Promise(() => {});
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, recorder, snapshotsSent } = await setupRecorder({
			gzipSupported: true,
			gzipCompress,
		});
		const dropCallbacks = recorder["_mutationThrottler"]!["_options"] as {
			onDroppedAttributeMutations(count: number): void;
			onDroppedOversizedMutation(bytes: number): void;
		};
		dropCallbacks.onDroppedAttributeMutations(3);
		dropCallbacks.onDroppedOversizedMutation(2048);

		const originalStringify = JSON.stringify;
		const stringifySpy = vi
			.spyOn(JSON, "stringify")
			.mockImplementation((value: any, ...rest: any[]) => {
				const serialized = originalStringify(value, ...rest);
				if (serialized && serialized.includes("oversized-test-event")) {
					throw new RangeError("Invalid string length");
				}
				return serialized;
			});

		try {
			emit(createFullSnapshot({ content: "oversized-test-event" }));
			emit(createIncrementalSnapshot(456));
			recorder["_onBeforeUnload"]();
		} finally {
			stringifySpy.mockRestore();
		}

		expect(recorder["_unstringifiableEventsDropped"]).toBe(1);
		expect(snapshotsSent()).toEqual([
			expect.objectContaining({
				$sdk_debug_replay_unstringifiable_events_dropped: 1,
				$sdk_debug_replay_throttled_mutations_dropped: 3,
				$sdk_debug_replay_oversized_mutations_dropped: 1,
				$sdk_debug_replay_oversized_mutation_bytes_dropped: 2048,
				$snapshot_data: [expect.objectContaining({ type: 3, timestamp: 456 })],
			}),
		]);
	});

	it("does not retry serializing an event that is too large to stringify", async () => {
		const gzipCompress = vi.fn(async (input: string) => {
			// hold the async path open so the event is still queued at unload
			await new Promise(() => {});
			return new Blob([gzipSync(strToU8(input))]);
		});

		const { emit, recorder } = await setupRecorder({ gzipSupported: true, gzipCompress });

		let attempts = 0;
		const originalStringify = JSON.stringify;
		const stringifySpy = vi
			.spyOn(JSON, "stringify")
			.mockImplementation((value: any, ...rest: any[]) => {
				const serialized = originalStringify(value, ...rest);
				if (serialized && serialized.indexOf("oversized") !== -1) {
					attempts += 1;
					throw new RangeError("Invalid string length");
				}
				return serialized;
			});

		try {
			emit(createFullSnapshot({ content: "oversized" }));
			// only count the synchronous drain, the one path that cannot yield to the browser
			attempts = 0;
			recorder["_onBeforeUnload"]();
		} finally {
			stringifySpy.mockRestore();
		}

		// one failed compression, then the size estimate that decides the event has to be dropped
		expect(attempts).toBe(2);
	});

	it("does not stringify an event twice when the synchronous drain compresses it", async () => {
		const gzipCompress = vi.fn(async () => {
			// hold the async path open so the event is still queued at unload
			await new Promise(() => {});
			return new Blob([]);
		});

		const { emit, recorder } = await setupRecorder({ gzipSupported: true, gzipCompress });

		emit(createFullSnapshot({ content: "sized once" }));

		let attempts = 0;
		const originalStringify = JSON.stringify;
		const stringifySpy = vi
			.spyOn(JSON, "stringify")
			.mockImplementation((value: any, ...rest: any[]) => {
				const serialized = originalStringify(value, ...rest);
				if (serialized && serialized.indexOf("sized once") !== -1) {
					attempts += 1;
				}
				return serialized;
			});

		try {
			recorder["_onBeforeUnload"]();
		} finally {
			stringifySpy.mockRestore();
		}

		// the compressed event carries its own size, so the raw event is never sized as well
		expect(attempts).toBe(1);
	});

	it("ships a full snapshot under the new session id when the recorder restarts while idle", async () => {
		const { emit, fake, recorder, snapshotsSent } = await setupRecorder({ gzipSupported: true });

		// an idle rotation adopts the new session id before any user interaction clears the idle state
		// (the client must agree, or the recorder re-syncs the stale id from it on the next event)
		fake.setSession({ sessionId: "rotated-session-id" });
		recorder["_isIdle"] = "unknown";
		recorder["_sessionId"] = "rotated-session-id";

		emit(createFullSnapshot({ content: "post-rotation snapshot" }));
		await recorder["_compressionQueue"];
		recorder["_flushBuffer"]();

		// the full snapshot must be attributed to the rotated session, not the buffer's stale one
		expect(snapshotsSent()).toContainEqual(
			expect.objectContaining({
				$session_id: "rotated-session-id",
				$snapshot_data: expect.arrayContaining([expect.objectContaining({ type: 2 })]),
			}),
		);
	});

	it("discards the prior session buffer instead of relabeling it when the flush is suppressed at rotation", async () => {
		const { emit, fake, recorder, snapshotsSent } = await setupRecorder({
			gzipSupported: true,
			minimumDurationMs: Number.MAX_SAFE_INTEGER,
		});
		// before the session starts, so its length is not negative: the minimum duration holds the flush
		recorder["_sessionStartTimestamp"] = 0;

		// an old-session incremental sits in the buffer when a suppressed flush meets a rotation
		emit(createIncrementalSnapshot(50));
		await recorder["_compressionQueue"];

		fake.setSession({ sessionId: "rotated-session-id" });
		recorder["_isIdle"] = "unknown";
		recorder["_sessionId"] = "rotated-session-id";
		emit(createFullSnapshot({ content: "post-rotation snapshot" }));
		await recorder["_compressionQueue"];

		recorder["_config"] = { ...CONFIG, minimumDurationMs: null };
		recorder["_flushBuffer"]();

		// only the new session's full snapshot ships; the undrained old-session event is discarded, not relabeled
		expect(snapshotsSent()).toEqual([
			expect.objectContaining({
				$session_id: "rotated-session-id",
				$snapshot_data: [expect.objectContaining({ type: 2 })],
			}),
		]);
	});

	it("requests a full snapshot when an incremental ships for a rotated session without one", async () => {
		const { emit, fake, recorder, takeFullSnapshot } = await setupRecorder({
			gzipSupported: true,
		});

		// the initial session ships its full snapshot as usual
		emit(createFullSnapshot({ content: "initial" }));
		await recorder["_compressionQueue"];
		expect(takeFullSnapshot).not.toHaveBeenCalled();

		// an idle rotation adopts the new session id whose full snapshot never ships, so the next incremental must trigger a healing snapshot
		fake.setSession({ sessionId: "rotated-session-id" });
		recorder["_isIdle"] = "unknown";
		recorder["_sessionId"] = "rotated-session-id";
		emit(createIncrementalSnapshot(100));
		await recorder["_compressionQueue"];
		expect(takeFullSnapshot).toHaveBeenCalledTimes(1);

		// only healed once per session id, even if the requested snapshot has not landed yet
		emit(createIncrementalSnapshot(200));
		await recorder["_compressionQueue"];
		expect(takeFullSnapshot).toHaveBeenCalledTimes(1);

		// once the healed full snapshot ships, incrementals stop triggering healing
		emit(createFullSnapshot({ content: "healed" }));
		emit(createIncrementalSnapshot(300));
		await recorder["_compressionQueue"];
		expect(takeFullSnapshot).toHaveBeenCalledTimes(1);
	});
});
