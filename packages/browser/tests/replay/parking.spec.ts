/**
 * @vitest-environment jsdom
 *
 * A buffer a gate still holds as the page goes is parked in the tab's
 * sessionStorage and shipped from the next page, as posthog-js parks it; and
 * `strictMinimumDuration`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/lazy-sessionrecording.test.ts,
 * "parking a held buffer across a page unload".
 *
 * Changed for plovent: the key is the project's token alone, as this client
 * names no persistence for its extensions; and a batch that does not fit the
 * browser's budget as the page goes is parked too, which posthog-js does not do.
 */

import type { ReplayConfig, SessionReplayOptions } from "../../src/replay/config.ts";
import { PENDING_BUFFER_STORAGE_SUFFIX, SessionRecorder } from "../../src/replay/recorder.ts";
import { CONFIG, fakeClient, fakeRrweb } from "./support.ts";
import { ALL_PARTS } from "./parts-support.ts";

const parkedBufferKey = (token = "phc_token") =>
	`plovent${PENDING_BUFFER_STORAGE_SUFFIX}_${JSON.stringify([token])}`;
const parkedBuffer = (token?: string) =>
	JSON.parse(window.sessionStorage.getItem(parkedBufferKey(token)) || "null");

const mouseMove = (timestamp: number) => ({ type: 3, data: { source: 1 }, timestamp });
const custom = (tag: string, timestamp = Date.now()) => ({
	type: 5,
	data: { tag, payload: {} },
	timestamp,
});

type Fake = ReturnType<typeof fakeClient>;

/** A page: a recorder over the tab's client. */
function page(
	fake: Fake,
	config: Partial<ReplayConfig> = {},
	options: SessionReplayOptions = {},
): { recorder: SessionRecorder & Record<string, any>; emit: (event: unknown) => void } {
	const rrweb = fakeRrweb({ quiet: true });
	const recorder = new SessionRecorder(
		fake.client,
		{ compressEvents: false, ...options },
		true,
		rrweb.record,
		ALL_PARTS,
	) as SessionRecorder & Record<string, any>;
	recorder.start({ ...CONFIG, ...config });
	return { recorder, emit: (event) => rrweb.emit(event as never) };
}

const shipped = (fake: Fake) =>
	fake.sent.flatMap((request) => request.events.map((event) => event.properties));
const timestamps = (fake: Fake) =>
	shipped(fake).flatMap((properties) =>
		properties.$snapshot_data.map((event: { timestamp: number }) => event.timestamp),
	);

beforeEach(() => {
	// a frozen clock keeps the session from ageing out between the emit and the flush
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));
	window.sessionStorage.clear();
});

afterEach(() => {
	window.sessionStorage.clear();
	vi.useRealTimers();
});

describe("parking a held buffer across a page unload", () => {
	const startBelowMinimumDuration = (fake: Fake, config: Partial<ReplayConfig> = {}) => {
		const opened = page(fake, { minimumDurationMs: 1500, ...config });
		const { sessionStartTimestamp } = fake.client.session;
		opened.emit(mouseMove(sessionStartTimestamp + 100));
		return { ...opened, sessionStartTimestamp };
	};

	it("parks the buffer the minimum-duration gate is holding, instead of losing it with the page", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake);

		recorder["_onBeforeUnload"]();

		expect(fake.sent).toEqual([]);
		expect(parkedBuffer().data).toHaveLength(1);
		expect(parkedBuffer().sessionId).toBe("session-1");
	});

	it("parks a sampled-in buffer the minimum-duration gate is holding", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake, { sampleRate: 1 });
		// guard against a vacuous pass: a sampled-in session reports SAMPLED, not ACTIVE
		expect(recorder.status).toBe("sampled");

		recorder["_onBeforeUnload"]();

		expect(fake.sent).toEqual([]);
		expect(parkedBuffer().data).toHaveLength(1);
	});

	it("parks markers that would otherwise open a recording with nothing to play", () => {
		const fake = fakeClient();
		const { recorder, emit } = page(fake);
		recorder["_holdFlushUntilInteraction"] = false;
		emit(custom("sessionIdle"));

		recorder["_onBeforeUnload"]();

		expect(fake.sent).toEqual([]);
		expect(parkedBuffer().data).toHaveLength(1);
	});

	it("ships the parked buffer from the next page in the tab", () => {
		const fake = fakeClient();
		const first = startBelowMinimumDuration(fake);
		first.recorder["_onBeforeUnload"]();
		first.recorder.stop();
		expect(fake.sent).toEqual([]);

		// the next page load in the same tab, so the same session and the same window
		const next = page(fake, { minimumDurationMs: 1500 });
		expect(parkedBuffer()).toBeNull();
		next.emit(mouseMove(first.sessionStartTimestamp + 2000));
		next.recorder["_flushBuffer"]();

		expect(fake.sent).toHaveLength(1);
		expect(timestamps(fake)).toEqual(
			expect.arrayContaining([
				first.sessionStartTimestamp + 100,
				first.sessionStartTimestamp + 2000,
			]),
		);
	});

	it.each(["_flushBuffer", "_onPageHide"] as const)(
		"does not restore snapshots already shipped by %s after parking",
		(flushMethod) => {
			const fake = fakeClient();
			const first = startBelowMinimumDuration(fake);
			first.recorder["_onBeforeUnload"]();
			expect(parkedBuffer().data).toHaveLength(1);

			// beforeunload can be cancelled, or pagehide can flush later events past the gate
			first.emit(mouseMove(first.sessionStartTimestamp + 2000));
			first.recorder[flushMethod]();
			expect(fake.sent).toHaveLength(1);
			expect(timestamps(fake)).toContain(first.sessionStartTimestamp + 100);

			first.recorder["_onBeforeUnload"]();
			first.recorder.stop();
			fake.sent.length = 0;
			const next = page(fake, { minimumDurationMs: 1500 });
			next.emit(mouseMove(first.sessionStartTimestamp + 3000));
			next.recorder["_flushBuffer"]();

			expect(fake.sent).toHaveLength(1);
			expect(timestamps(fake)).not.toContain(first.sessionStartTimestamp + 100);
		},
	);

	it("keeps the parked buffer while a later flush is still held", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake);
		recorder["_onBeforeUnload"]();
		const parked = parkedBuffer();

		recorder["_flushBuffer"]();

		expect(parkedBuffer()).toEqual(parked);
		expect(fake.sent).toEqual([]);
	});

	it("does not restore a buffer parked by another session", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake);
		recorder["_onBeforeUnload"]();
		recorder.stop();
		window.sessionStorage.setItem(
			parkedBufferKey(),
			JSON.stringify({ ...parkedBuffer(), sessionId: "some-other-session" }),
		);

		const next = page(fake, { minimumDurationMs: 1500 });

		expect(next.recorder["_buffer"].data).toHaveLength(0);
	});

	it.each([
		["the same project", "phc_token", true],
		["another project", "phc_other", false],
	])("restores it for %s only", (_name, nextToken, restored) => {
		const fake = fakeClient();
		const first = startBelowMinimumDuration(fake);
		first.recorder["_onBeforeUnload"]();
		first.recorder.stop();

		(fake.client as { projectToken: string }).projectToken = nextToken;
		const next = page(fake, { minimumDurationMs: 1500 });
		next.emit(mouseMove(first.sessionStartTimestamp + 2000));
		next.recorder["_flushBuffer"]();

		expect(fake.sent).toHaveLength(1);
		expect(timestamps(fake).includes(first.sessionStartTimestamp + 100)).toBe(restored);
		expect(timestamps(fake)).toContain(first.sessionStartTimestamp + 2000);
	});

	it("does not park a buffer a flush holds while the page stays open", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake);

		recorder["_flushBuffer"]();

		expect(parkedBuffer()).toBeNull();
	});

	it("does not park while recording is paused", () => {
		const fake = fakeClient();
		const { recorder } = startBelowMinimumDuration(fake);
		recorder["_pauseRecording"]();

		recorder["_onBeforeUnload"]();

		expect(parkedBuffer()).toBeNull();
	});

	it("parks nothing where the integrator keeps nothing in sessionStorage", () => {
		const fake = fakeClient();
		const opened = page(fake, { minimumDurationMs: 1500 }, { sessionStorage: false });
		opened.emit(mouseMove(fake.client.session.sessionStartTimestamp + 100));

		opened.recorder["_onBeforeUnload"]();

		expect(window.sessionStorage.length).toBe(0);
		expect(fake.sent).toEqual([]);
	});

	it("parks what does not fit the browser's budget as the page goes, and ships it from the next page", () => {
		const fake = fakeClient();
		const first = page(fake, {}, { unloadBudgetBytes: 10 });
		const { sessionStartTimestamp } = fake.client.session;
		first.emit(mouseMove(sessionStartTimestamp + 100));

		first.recorder["_onBeforeUnload"]();

		expect(fake.sent).toEqual([]);
		expect(parkedBuffer().data).toHaveLength(1);

		first.recorder.stop();
		const next = page(fake);
		next.emit(mouseMove(sessionStartTimestamp + 2000));
		next.recorder["_flushBuffer"]();
		expect(timestamps(fake)).toEqual(
			expect.arrayContaining([sessionStartTimestamp + 100, sessionStartTimestamp + 2000]),
		);
	});
});

describe("strictMinimumDuration", () => {
	it("holds a buffer whose own span is short, however old the session", () => {
		const fake = fakeClient();
		fake.setSession({ sessionStartTimestamp: Date.now() - 60_000 });
		const { recorder, emit } = page(
			fake,
			{ minimumDurationMs: 1500 },
			{ strictMinimumDuration: true },
		);
		emit(mouseMove(Date.now()));
		emit(mouseMove(Date.now() + 1000));

		recorder["_flushBuffer"]();

		expect(fake.sent).toEqual([]);
	});

	it("ships once the recorded span reaches the minimum, and remembers the session passed it", () => {
		const fake = fakeClient();
		const { recorder, emit } = page(
			fake,
			{ minimumDurationMs: 1500 },
			{ strictMinimumDuration: true },
		);
		const at = Date.now();
		emit(mouseMove(at));
		emit(mouseMove(at + 1500));

		recorder["_flushBuffer"]();
		expect(fake.sent).toHaveLength(1);
		expect(fake.values.past_minimum_duration).toBe("session-1");

		// later, shorter buffers of the same session ship
		emit(mouseMove(at + 1600));
		recorder["_flushBuffer"]();
		expect(fake.sent).toHaveLength(2);
	});

	it("is not the default: the session's age decides", () => {
		const fake = fakeClient();
		fake.setSession({ sessionStartTimestamp: Date.now() - 60_000 });
		const { recorder, emit } = page(fake, { minimumDurationMs: 1500 });
		emit(mouseMove(Date.now()));

		recorder["_flushBuffer"]();

		expect(fake.sent).toHaveLength(1);
	});
});
