/**
 * A `/s/` request read as PostHog's capture reads it. The cases are ported
 * from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2: `rust/capture/tests/recordings.rs`
 * (session ids, the library from the user agent, the window's default),
 * `rust/capture/src/events/recordings.rs`'s unit tests (distinct ids, tokens),
 * and `rust/capture/tests/fixtures/single_replay_event_payload.json`, a real
 * web recording, vendored beside this file.
 */

import { describe, expect, it } from "vitest";
import fixture from "./fixtures/single_replay_event_payload.json" with { type: "json" };
import {
	distinctIdOf,
	libraryFromUserAgent,
	normalizeSessionId,
	RecordingRequestError,
	readRecordings,
	recordingEvents,
	recordingToken,
	sessionIdProblem,
} from "./request.ts";

const snapshot = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	event: "$snapshot",
	properties: {
		distinct_id: "user",
		$session_id: "session-1",
		$snapshot_data: [{ type: 3, timestamp: 1 }],
		...properties,
	},
	...extra,
});

function refused(work: () => unknown): { status: number; message: string } {
	try {
		work();
	} catch (error) {
		if (error instanceof RecordingRequestError) {
			return { status: error.status, message: error.message };
		}
		throw error;
	}
	throw new Error("expected a refusal");
}

describe("the session id capture takes", () => {
	const valid = [
		"0192e72a-1dd2-7714-8000-8b3e4c123456", // UUIDv7
		"f47ac10b-58cc-4372-a567-0e02b2c3d479", // UUIDv4
		// The older ids posthog-js minted, once refused by mistake.
		"1960056980813e1-0a097dad71d3f-26011d51-144000-19600569809bc5",
		"196007bca5942f-076a0cca0e9058-b457454-4e000-196007bca5a9ca",
		"19600767475aa8-0ee6565b416bd78-f407878-61d78-19600767476811d",
		"196007e76cb16e2-0587fb99f6dd4e-1b525636-157188-196007e76cc35cc",
		"19600495cc74f8-068f4554dc7281-26011d51-1fa400-19600495cc81cc8",
	];
	const invalid = [
		"not-a-uuid-string".repeat(10),
		"1960056980813e1-0a097dad71d3f-26011d51-144000-19600569809bc5".repeat(2),
		"19600767475aa8-0ee6565b416bd78-f407878-61d78-19600767476811d".repeat(3),
		"x".repeat(200),
		"%3Cscript%3Ealert%28%27hello%27%29%3C%2Fscript%3E",
		"1234-5678-9abc-def!@#",
		"1234 5678 9abc def",
	];

	it.each(valid)("takes %s", (id) => {
		expect(sessionIdProblem(id)).toBeNull();
	});

	it.each(invalid)("refuses %s", (id) => {
		expect(sessionIdProblem(id)).toBe("replay event has invalid session id");
	});

	it("refuses one missing, or not a string", () => {
		expect(sessionIdProblem(undefined)).toBe("replay event submitted without session id");
		expect(sessionIdProblem({ id: 1 })).toBe("replay event has invalid session id");
	});

	it("is lower case when it is a UUID, as PostHog's consumer normalizes it", () => {
		expect(normalizeSessionId("0192E72A-1DD2-7714-8000-8B3E4C123456")).toBe(
			"0192e72a-1dd2-7714-8000-8b3e4c123456",
		);
		expect(normalizeSessionId("0192E72a-1Dd2-7714-8000-8b3E4c123456")).toBe(
			"0192e72a-1dd2-7714-8000-8b3e4c123456",
		);
		expect(normalizeSessionId("custom-session-id")).toBe("custom-session-id");
	});
});

describe("the distinct id capture extracts", () => {
	it("takes the root's, else the properties'", () => {
		expect(distinctIdOf({ distinct_id: "user123", properties: {} })).toBe("user123");
		expect(distinctIdOf({ properties: { distinct_id: "user456" } })).toBe("user456");
		expect(distinctIdOf({ $distinct_id: "user789", properties: {} })).toBe("user789");
	});

	it.each([
		["short", "abc", 3],
		["ascii at the cap", "a".repeat(200), 200],
		["ascii over the cap", "a".repeat(201), 200],
		["multibyte over 200 bytes within 200 chars", "é".repeat(150), 150],
		["multibyte over 200 chars", "é".repeat(201), 200],
	])("cuts to 200 characters: %s", (_name, id, chars) => {
		expect([...(distinctIdOf({ distinct_id: id }) ?? "")].length).toBe(chars);
	});

	it.each([
		["absent", {}],
		["null", { distinct_id: null }],
		["an empty string", { distinct_id: "" }],
	])("has none when it is %s", (_name, event) => {
		expect(distinctIdOf({ ...event, properties: {} })).toBeNull();
	});

	it("writes a value that is not a string as its JSON, and NUL as U+FFFD", () => {
		expect(distinctIdOf({ distinct_id: 123 })).toBe("123");
		expect(distinctIdOf({ distinct_id: "a\0b" })).toBe("a�b");
	});
});

describe("the request", () => {
	it("is an array of events, or one", () => {
		expect(recordingEvents([snapshot({}), snapshot({})])).toHaveLength(2);
		expect(recordingEvents(snapshot({}))).toHaveLength(1);
	});

	it("refuses an empty array, and an event of the wrong shape", () => {
		expect(refused(() => recordingEvents([]))).toEqual({
			status: 400,
			message: "request holds no event",
		});
		for (const event of [
			"text",
			{ properties: {} },
			{ event: 1 },
			snapshot({}, { uuid: "not-a-uuid" }),
			snapshot({}, { token: 1 }),
			snapshot({}, { timestamp: 1 }),
			snapshot({ $lib: 1 }),
			snapshot({ $cookieless_mode: "yes" }),
		]) {
			expect(refused(() => recordingEvents([event])).status, JSON.stringify(event)).toBe(400);
		}
	});

	it("takes its token from the first event, at the root or in its properties", () => {
		expect(recordingToken([snapshot({}, { token: "phc_root" })])).toBe("phc_root");
		expect(recordingToken([snapshot({}, { api_key: "phc_key" })])).toBe("phc_key");
		expect(recordingToken([snapshot({ token: "phc_props" })])).toBe("phc_props");
		expect(refused(() => recordingToken([snapshot({})]))).toEqual({
			status: 401,
			message: "event submitted without an api_key",
		});
		expect(refused(() => recordingToken([snapshot({ token: "phx_personal" })])).status).toBe(401);
	});

	it("names the library from the user agent when an event does not", () => {
		expect(libraryFromUserAgent("posthog-android/1.0.4")).toBe("posthog-android");
		expect(libraryFromUserAgent("Mozilla/5.0 (Macintosh)")).toBe("web");
		expect(libraryFromUserAgent(null)).toBe("web");
		const [session] = readRecordings([snapshot({})], "posthog-ios/3.87.0");
		expect(session?.snapshotLibrary).toBe("posthog-ios");
		const [own] = readRecordings([snapshot({ $lib: "web" })], "posthog-ios/3.87.0");
		expect(own?.snapshotLibrary).toBe("web");
	});

	it("files snapshots under the session's id when no window is named", () => {
		const [session] = readRecordings([snapshot({})], null);
		expect(session?.entries).toEqual([["session-1", { type: 3, timestamp: 1 }]]);
	});

	it("refuses one without a distinct id, or a session id, or snapshot data", () => {
		expect(refused(() => readRecordings([snapshot({ distinct_id: undefined })], null))).toEqual({
			status: 400,
			message: "event submitted without a distinct_id",
		});
		expect(refused(() => readRecordings([snapshot({ $session_id: undefined })], null))).toEqual({
			status: 400,
			message: "replay event submitted without session id",
		});
		expect(
			refused(() => readRecordings([snapshot({}), snapshot({ $snapshot_data: "x" })], null)),
		).toEqual({ status: 400, message: "replay event submitted without snapshot data" });
	});

	it("takes one object of snapshot data as one item", () => {
		const [session] = readRecordings(
			[snapshot({ $snapshot_data: { type: 4, timestamp: 2 } })],
			null,
		);
		expect(session?.entries).toEqual([["session-1", { type: 4, timestamp: 2 }]]);
	});

	it("files each event under its own session and window (REPLAY.md §2)", () => {
		const sessions = readRecordings(
			[
				snapshot({ $session_id: "a", $window_id: "w1" }),
				snapshot({ $session_id: "b", $window_id: "w2", distinct_id: "other" }),
				snapshot({ $session_id: "a", $window_id: "w3" }),
			],
			null,
		);
		expect(sessions.map((s) => [s.sessionId, s.distinctId, s.entries.map(([w]) => w)])).toEqual([
			["a", "user", ["w1", "w3"]],
			["b", "other", ["w2"]],
		]);
	});

	it("files an event whose own session id is invalid under the first event's, as capture does", () => {
		const sessions = readRecordings(
			[snapshot({ $session_id: "a" }), snapshot({ $session_id: "bad id!" })],
			null,
		);
		expect(sessions.map((s) => [s.sessionId, s.entries.length])).toEqual([["a", 2]]);
	});

	it("drops, as PostHog's consumer does, an event whose window or source is not a string", () => {
		const [session] = readRecordings(
			[snapshot({ $window_id: 1 }), snapshot({ $snapshot_source: 2 }), snapshot({})],
			null,
		);
		expect(session?.entries).toHaveLength(1);
		expect(session?.dropped).toBe(2);
	});

	it("reads the real web recording capture is tested with", () => {
		const events = recordingEvents(fixture);
		expect(recordingToken(events)).toBe("phc_VXRzc3poSG9GZm1JenRianJ6TTJFZGh4OWY2QXzx9f3");
		const sessions = readRecordings(events, null);
		expect(sessions).toHaveLength(1);
		const [session] = sessions;
		expect(session?.sessionId).toBe("01983d9b-8639-78fa-ac26-b9e7bf716521");
		expect(session?.distinctId).toBe("01983d90-510c-7970-a356-ecd2aa03cb22");
		expect(session?.snapshotSource).toBe("web");
		expect(session?.snapshotLibrary).toBe("web");
		expect(session?.entries).toHaveLength(22);
		expect(new Set(session?.entries.map(([window]) => window))).toEqual(
			new Set(["01983d90-31f6-78cf-86c8-b26d0bdaaff0"]),
		);
	});
});
