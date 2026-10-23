/**
 * The bytes of a session's recording sent so far, the session's own.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/flushed-size-tracker.test.ts.
 *
 * Changed for Plovent: kept in the replay extension's own storage, which a
 * client always has, so posthog-js's tests of a client without persistence
 * are not ported.
 */

import { FLUSHED_SIZE_KEY, FlushedSizeTracker } from "../../src/replay/flushed-size-tracker.ts";
import { fakeClient } from "./support.ts";

describe("FlushedSizeTracker", () => {
	let fake: ReturnType<typeof fakeClient>;
	let tracker: FlushedSizeTracker;

	beforeEach(() => {
		fake = fakeClient();
		tracker = new FlushedSizeTracker(fake.client.kv);
	});

	const SESSION_ID = "session-a";

	describe("trackSize", () => {
		describe.each([
			[[100, 200, 300], 600],
			[[1, 1, 1, 1, 1], 5],
			[[1000], 1000],
			[[50.5, 25.25, 10.25], 86],
			[[0, 0, 100], 100],
		])("tracking multiple sizes %p", (sizes, expectedTotal) => {
			it(`accumulates to ${expectedTotal}`, () => {
				for (const size of sizes) tracker.trackSize(SESSION_ID, size);
				expect(tracker.currentTrackedSize(SESSION_ID)).toEqual(expectedTotal);
			});
		});
	});

	describe("session scoping", () => {
		it("returns 0 for a session that has never been tracked", () => {
			expect(tracker.currentTrackedSize("never-seen")).toEqual(0);
		});

		it("does not leak the tracked size into another session", () => {
			tracker.trackSize("session-a", 100);
			expect(tracker.currentTrackedSize("session-b")).toEqual(0);
		});

		it("starts a new session from zero, discarding the previous session total", () => {
			tracker.trackSize("session-a", 100);
			tracker.trackSize("session-b", 30);

			expect(tracker.currentTrackedSize("session-a")).toEqual(0);
			expect(tracker.currentTrackedSize("session-b")).toEqual(30);
		});

		describe.each([
			["bare number", 999999],
			["non-numeric size", { sessionId: SESSION_ID, size: "abc" }],
			["missing size", { sessionId: SESSION_ID }],
			["non-string sessionId", { sessionId: 42, size: 100 }],
			["null", null],
		])("treats an invalid stored value (%s) as zero", (_label, stored) => {
			it("returns 0", () => {
				fake.values[FLUSHED_SIZE_KEY] = stored;
				expect(tracker.currentTrackedSize(SESSION_ID)).toEqual(0);
			});
		});
	});
});
