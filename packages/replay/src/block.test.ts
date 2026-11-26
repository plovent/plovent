/**
 * A session's block and its summary. The cases are ported from PostHog (MIT,
 * (c) PostHog Inc.), commit 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2,
 * `nodejs/src/ingestion/pipelines/sessionreplay/`:
 *
 *   sessions/session-block-recorder.test.ts        the lines and every count
 *   parse-message-step.test.ts                     kept events, the 7-day window, the clock skew
 *   sessions/session-console-log-recorder.test.ts  the console counts and lines
 *   ../../../common/utils/strings.test.ts         a line's text made well formed
 *
 * PostHog's block holds many messages; here one request's (REPLAY.md §2), so
 * its cases across messages are cases across a request's events.
 */

import { describe, expect, it } from "vitest";
import {
	buildBlock,
	type BlockContext,
	clockSkewMs,
	compressBlock,
	decompressBlock,
} from "./block.ts";
import fixture from "./fixtures/single_replay_event_payload.json" with { type: "json" };
import type { SessionSnapshots } from "./request.ts";
import { consoleMessage, wellFormed } from "./console.ts";
import { readRecordings, recordingEvents } from "./request.ts";
import { EventType } from "./rrweb.ts";

const T0 = Date.parse("2025-01-01T01:00:00Z");
const at = (seconds: number) => T0 + seconds * 1000;
const CONTEXT: BlockContext = { now: T0, sentAt: null, consoleLogs: true };

function session(
	entries: Array<readonly [string, unknown]>,
	fields: Partial<SessionSnapshots> = {},
): SessionSnapshots {
	return {
		sessionId: "session_id",
		distinctId: "distinct_id",
		snapshotSource: null,
		snapshotLibrary: "",
		firstUuid: null,
		entries: entries.map(([window, item]) => [window, structuredClone(item)] as const),
		dropped: 0,
		...fields,
	};
}

const one = (window: string, events: unknown[], fields: Partial<SessionSnapshots> = {}) =>
	session(
		events.map((event) => [window, event] as const),
		fields,
	);

function summaryOf(s: SessionSnapshots, context: BlockContext = CONTEXT) {
	const outcome = buildBlock(s, context);
	if (outcome.kind !== "block") throw new Error(`dropped: ${outcome.reason}`);
	return outcome;
}

const parse = (lines: string) =>
	lines
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

describe("the block", () => {
	it("is [windowId, event] lines, in order, window by window as they came", async () => {
		const events = {
			window1: [
				{ type: EventType.Meta, timestamp: at(0), data: { href: "https://example.com" } },
				{ type: EventType.FullSnapshot, timestamp: at(1), data: { source: 1 } },
			],
			window2: [
				{ type: EventType.Custom, timestamp: at(2), data: { tag: "user-interaction" } },
				{ type: EventType.IncrementalSnapshot, timestamp: at(3), data: { source: 3 } },
			],
		};
		const block = summaryOf(
			session([
				...events.window1.map((e) => ["window1", e] as const),
				...events.window2.map((e) => ["window2", e] as const),
			]),
		);
		expect(parse(block.lines)).toEqual([
			["window1", events.window1[0]],
			["window1", events.window1[1]],
			["window2", events.window2[0]],
			["window2", events.window2[1]],
		]);
		expect(block.summary.event_count).toBe(4);
		expect(block.summary.message_count).toBe(1);
		// Its size is the lines' bytes, before compression; gzip gives them back.
		expect(block.summary.size).toBe(new TextEncoder().encode(block.lines).length);
		expect(await decompressBlock(await compressBlock(block.lines))).toBe(block.lines);
	});

	it("runs from its earliest event to its latest, not its first to its last", () => {
		const block = summaryOf(
			one("window-1", [
				{ type: 1, timestamp: at(2) },
				{ type: 2, timestamp: at(0) },
				{ type: 3, timestamp: at(4) },
				{ type: 4, timestamp: at(5) },
				{ type: 5, timestamp: at(3) },
			]),
		);
		expect([block.summary.first_timestamp, block.summary.last_timestamp]).toEqual([at(0), at(5)]);
	});

	it("keeps only events with a timestamp above 0", () => {
		const block = summaryOf(
			one("window-1", [
				{ type: 1, timestamp: at(0) },
				{ type: 2, timestamp: 0 },
				{ type: 3, timestamp: -1000 },
				{ type: 4, timestamp: at(1) },
				{ type: 5 },
				"not an event",
			]),
		);
		expect(parse(block.lines)).toEqual([
			["window-1", { type: 1, timestamp: at(0) }],
			["window-1", { type: 4, timestamp: at(1) }],
		]);
	});

	it("is dropped with no event to keep", () => {
		expect(buildBlock(one("w", [{ type: 2, timestamp: 0 }]), CONTEXT)).toEqual({
			kind: "dropped",
			reason: "message_contained_no_valid_rrweb_events",
		});
		expect(buildBlock(one("w", []), CONTEXT).kind).toBe("dropped");
	});

	it("is dropped when its events start or end 7 days or more from now", () => {
		const eightDays = 8 * 86_400_000;
		for (const far of [T0 + eightDays, T0 - eightDays]) {
			expect(
				buildBlock(
					one("w", [
						{ type: 1, timestamp: T0 },
						{ type: 2, timestamp: far },
					]),
					CONTEXT,
				),
			).toEqual({ kind: "dropped", reason: "message_timestamp_diff_too_large" });
		}
		const sixDays = 6 * 86_400_000;
		const block = summaryOf(
			one("w", [
				{ type: 1, timestamp: T0 - sixDays },
				{ type: 2, timestamp: T0 },
				{ type: 3, timestamp: T0 + sixDays },
			]),
		);
		expect(block.summary.event_count).toBe(3);
	});
});

describe("the clock skew", () => {
	const SEVEN_HOURS = 7 * 3600 * 1000;

	it.each([
		["ahead", SEVEN_HOURS],
		["behind", -SEVEN_HOURS],
	])("moves every event to server time when the device clock is %s", (_name, offset) => {
		const base = T0;
		const block = summaryOf(
			one("window-1", [
				{ type: 2, timestamp: base + offset },
				{ type: 3, timestamp: base + offset + 1000 },
			]),
			{ ...CONTEXT, now: base, sentAt: base + offset },
		);
		expect([block.summary.first_timestamp, block.summary.last_timestamp]).toEqual([
			base,
			base + 1000,
		]);
		expect(parse(block.lines).map(([, event]) => event.timestamp)).toEqual([base, base + 1000]);
	});

	it("corrects two requests of one session alike, whatever their latency", () => {
		expect(clockSkewMs(T0 + SEVEN_HOURS, T0 + 50)).toBe(clockSkewMs(T0 + SEVEN_HOURS, T0 + 2500));
	});

	it("leaves a well-behaved clock alone, so latency cannot reorder its events", () => {
		expect(clockSkewMs(T0 + 400, T0 + 900)).toBe(0);
		expect(clockSkewMs(null, T0)).toBe(0);
	});
});

describe("the summary's pages", () => {
	const meta = (seconds: number, href?: string) => ({
		type: EventType.Meta,
		timestamp: at(seconds),
		data: href === undefined ? {} : { href },
	});

	it("are the pages its events name, the first apart", () => {
		const block = summaryOf(
			one("window1", [meta(0, "https://example1.com"), meta(1, "https://example2.com")]),
		);
		expect(block.summary.first_url).toBe("https://example1.com");
		expect(block.summary.urls).toEqual(["https://example1.com", "https://example2.com"]);
	});

	it("are cut to 4 KB each, and to 25", () => {
		const long = summaryOf(one("w", [meta(0, `https://example.com/${"a".repeat(5000)}`)]));
		expect(long.summary.first_url?.length).toBe(4096);
		expect(long.summary.urls[0]?.length).toBe(4096);
		const many = summaryOf(
			one(
				"w",
				Array.from({ length: 30 }, (_, i) => meta(i / 10, `https://example${i}.com`)),
			),
		);
		expect(many.summary.urls).toHaveLength(25);
		expect(many.summary.first_url).toBe("https://example0.com");
	});

	it("skip events that name none, and are none without any", () => {
		const late = summaryOf(one("w", [meta(0), meta(1, "https://example.com")]));
		expect(late.summary.first_url).toBe("https://example.com");
		const none = summaryOf(one("w", [meta(0)]));
		expect([none.summary.first_url, none.summary.urls]).toEqual([null, []]);
	});

	it("keep no router's route (`plv_rt`, API.md §5.62), in the summary or the events stored, the rest of each address kept", () => {
		const block = summaryOf(
			one("w", [
				meta(0, "https://example.com/pricing?plan=pro&plv_rt=40%3Dbrand.brand_hero"),
				{
					type: EventType.Custom,
					timestamp: at(1),
					data: {
						tag: "$url_changed",
						payload: { href: "https://example.com/checkout?plv_rt=40%3Dbrand.brand_hero#pay" },
					},
				},
				meta(2, "https://example.com/pricing?plan=pro"),
			]),
		);
		expect(block.summary.first_url).toBe("https://example.com/pricing?plan=pro");
		expect(block.summary.urls).toEqual([
			"https://example.com/pricing?plan=pro",
			"https://example.com/checkout#pay",
		]);
		expect(block.lines).not.toContain("plv_rt");
		expect(block.lines).toContain("https://example.com/checkout#pay");
	});

	it("come from custom page events too, but never from JSON-LD", () => {
		const block = summaryOf(
			one("w", [
				{
					type: EventType.Custom,
					timestamp: at(0),
					data: { tag: "$json_ld", href: "https://ld.example" },
				},
				{
					type: EventType.Custom,
					timestamp: at(1),
					data: { tag: "$pageview", payload: { href: " https://page.example " } },
				},
			]),
		);
		expect(block.summary.urls).toEqual(["https://page.example"]);
	});
});

describe("the summary's counts", () => {
	const incremental = (data: Record<string, unknown>, seconds = 0) => ({
		type: EventType.IncrementalSnapshot,
		timestamp: at(seconds),
		data,
	});
	const countsOf = (events: unknown[]) => summaryOf(one("w", events)).summary;

	it("count clicks: click, double click, touch end and context menu", () => {
		expect(countsOf([incremental({ source: 2, type: 2 })]).click_count).toBe(1);
		expect(
			countsOf([incremental({ source: 2, type: 2 }), incremental({ source: 2, type: 4 })])
				.click_count,
		).toBe(2);
		expect(
			countsOf([incremental({ source: 2, type: 2 }), incremental({ source: 2, type: 3 })])
				.click_count,
		).toBe(2);
		expect(
			countsOf([incremental({ source: 2, type: 0 }), incremental({ source: 2, type: 1 })])
				.click_count,
		).toBe(0);
		expect(
			countsOf([
				incremental({ source: 2, type: 2 }),
				incremental({ source: 2, type: 0 }),
				incremental({ source: 2, type: 4 }),
			]).click_count,
		).toBe(2);
	});

	it("count key presses: input", () => {
		expect(countsOf([incremental({ source: 5 })]).keypress_count).toBe(1);
		expect(countsOf([incremental({ source: 2 }), incremental({ source: 3 })]).keypress_count).toBe(
			0,
		);
		expect(
			countsOf([incremental({ source: 5 }), incremental({ source: 2 }), incremental({ source: 5 })])
				.keypress_count,
		).toBe(2);
	});

	it("count mouse activity: moves, interactions and touch moves", () => {
		expect(countsOf([incremental({ source: 1 })]).mouse_activity_count).toBe(1);
		expect(
			countsOf([incremental({ source: 1 }), incremental({ source: 6 })]).mouse_activity_count,
		).toBe(2);
		expect(
			countsOf([incremental({ source: 3 }), incremental({ source: 4 }), incremental({ source: 5 })])
				.mouse_activity_count,
		).toBe(0);
	});

	it("count active time", () => {
		expect(
			countsOf([
				{ type: EventType.Meta, timestamp: at(0), data: { href: "https://example.com" } },
				incremental({ source: 1 }, 1),
				incremental({ source: 2, type: 2 }, 2),
			]).active_milliseconds,
		).toBe(1000);
		const twoWindows = summaryOf(
			session([
				["window1", { type: EventType.Meta, timestamp: at(0), data: {} }],
				["window1", incremental({ source: 1 }, 1)],
				["window2", incremental({ source: 2, type: 2 }, 2)],
				["window2", incremental({ source: 5 }, 3)],
			]),
		);
		expect(twoWindows.summary.active_milliseconds).toBe(2000);
	});
});

describe("the summary's source and library", () => {
	it("default to web and none", () => {
		const block = summaryOf(one("w", [{ type: 4, timestamp: at(0), data: {} }]));
		expect([block.summary.snapshot_source, block.summary.snapshot_library]).toEqual(["web", null]);
	});

	it("are the session's, cut to 1000 characters", () => {
		const named = summaryOf(
			one("w", [{ type: 4, timestamp: at(0) }], {
				snapshotSource: "mobile",
				snapshotLibrary: "posthog-android",
			}),
		);
		expect([named.summary.snapshot_source, named.summary.snapshot_library]).toEqual([
			"mobile",
			"posthog-android",
		]);
		const long = summaryOf(
			one("w", [{ type: 4, timestamp: at(0) }], {
				snapshotSource: "a".repeat(2000),
				snapshotLibrary: "a".repeat(2000),
			}),
		);
		expect([long.summary.snapshot_source, long.summary.snapshot_library]).toEqual([
			"a".repeat(1000),
			"a".repeat(1000),
		]);
	});
});

describe("the summary's mobile capture mode", () => {
	it.each([
		["full screenshot", 2, { wireframes: [{ id: 1, type: "screenshot" }] }, "screenshot"],
		["full text", 2, { wireframes: [{ id: 1, type: "text" }] }, "wireframe"],
		["untyped container", 2, { wireframes: [{ id: 1 }] }, "wireframe"],
		["null type", 2, { wireframes: [{ id: 1, type: null }] }, "wireframe"],
		[
			"image with base64",
			2,
			{ wireframes: [{ id: 1, type: "image", base64: "fake-image" }] },
			"wireframe",
		],
		[
			"incremental screenshot add",
			3,
			{ source: 0, adds: [{ wireframe: { id: 1, type: "screenshot" } }] },
			"screenshot",
		],
		[
			"incremental screenshot update",
			3,
			{ source: 0, updates: [{ wireframe: { id: 1, type: "screenshot" } }] },
			"screenshot",
		],
		[
			"incremental wireframe update",
			3,
			{ source: 0, updates: [{ wireframe: { id: 1 } }] },
			"wireframe",
		],
		["meta", 4, { width: 100, height: 200 }, null],
		["touch", 3, { source: 2, type: 7, id: 1 }, null],
		["removal", 3, { source: 0, removes: [{ id: 1 }] }, null],
		["empty full snapshot", 2, { wireframes: [] }, null],
		["malformed wireframes", 2, { wireframes: [null, {}, "invalid"] }, null],
		["web DOM mutation", 3, { source: 0, adds: [{ node: { id: 1, type: 2 } }] }, null],
	])("classifies %s", (_name, type, data, mode) => {
		const block = summaryOf(
			one("w", [{ type, data, timestamp: at(0) }], { snapshotSource: "mobile" }),
		);
		expect(block.summary.snapshot_mode).toBe(mode);
	});

	it.each(["web", null, "Mobile"])("does not classify source %s", (source) => {
		const block = summaryOf(
			one(
				"w",
				[{ type: 2, data: { wireframes: [{ id: 1, type: "screenshot" }] }, timestamp: at(0) }],
				{
					snapshotSource: source,
				},
			),
		);
		expect(block.summary.snapshot_mode).toBeNull();
	});

	it("waits for a visual snapshot and keeps the first", () => {
		const block = summaryOf(
			one(
				"w",
				[
					{ type: 4, data: { width: 100, height: 200 }, timestamp: at(0) },
					{
						type: 3,
						data: { source: 0, updates: [{ wireframe: { id: 1, type: "screenshot" } }] },
						timestamp: at(1),
					},
					{ type: 3, data: { source: 2, type: 7, id: 1 }, timestamp: at(2) },
				],
				{ snapshotSource: "mobile" },
			),
		);
		expect(block.summary.snapshot_mode).toBe("screenshot");
	});
});

describe("the summary's console counts", () => {
	const consoleEvent = (level: unknown, seconds = 0) => ({
		type: EventType.Plugin,
		timestamp: at(seconds),
		data: { plugin: "rrweb/console@1", payload: { level, payload: ["a message"] } },
	});
	const counts = (events: unknown[], consoleLogs = true) => {
		const { summary } = summaryOf(one("w", events), { ...CONTEXT, consoleLogs });
		return [summary.console_log_count, summary.console_warn_count, summary.console_error_count];
	};

	it("count each level", () => {
		expect(counts([consoleEvent("info")])).toEqual([1, 0, 0]);
		expect(counts([consoleEvent("warn")])).toEqual([0, 1, 0]);
		expect(counts([consoleEvent("error")])).toEqual([0, 0, 1]);
		expect(
			counts([
				consoleEvent("info", 0),
				consoleEvent("warn", 1),
				consoleEvent("error", 2),
				consoleEvent("info", 3),
			]),
		).toEqual([2, 1, 1]);
	});

	it.each([
		["info", "info"],
		["log", "info"],
		["debug", "info"],
		["trace", "info"],
		["dir", "info"],
		["dirxml", "info"],
		["group", "info"],
		["groupCollapsed", "info"],
		["count", "info"],
		["timeEnd", "info"],
		["timeLog", "info"],
		["warn", "warn"],
		["countReset", "warn"],
		["error", "error"],
		["assert", "error"],
		["unknown", "info"],
		["", "info"],
		[undefined, "info"],
		[null, "info"],
		[123, "info"],
	])("counts the browser's %s as %s", (level, expected) => {
		const index = ["info", "warn", "error"].indexOf(expected);
		expect(counts([consoleEvent(level)])[index]).toBe(1);
	});

	it("leave out other plugins and other events", () => {
		expect(
			counts([
				{ type: EventType.Meta, timestamp: at(0), data: {} },
				{
					type: EventType.Plugin,
					timestamp: at(1),
					data: { plugin: "some-other-plugin", payload: { level: "log" } },
				},
			]),
		).toEqual([0, 0, 0]);
	});

	it("are 0 for a project that does not capture console logs", () => {
		expect(counts([consoleEvent("log")], false)).toEqual([0, 0, 0]);
	});
});

describe("the console lines, as PostHog stores them for search", () => {
	const T = Date.parse("2024-03-15T10:00:00Z");
	const consoleEvent = (level: unknown, payload: unknown, timestamp = T) => ({
		type: EventType.Plugin,
		timestamp,
		data: { plugin: "rrweb/console@1", payload: { level, payload } },
	});
	const context = { now: T, sentAt: null, consoleLogs: true };
	const linesOf = (s: SessionSnapshots, consoleLogs = true) =>
		summaryOf(s, { ...context, consoleLogs }).console;

	it("are each line's time, level and message: should publish all fields correctly when storing console logs", () => {
		// PostHog's two messages, each a request: here, each a block.
		expect(linesOf(one("window1", [consoleEvent("info", ["First message"])]))).toEqual([
			{ timestamp: T, level: "info", message: "First message" },
		]);
		expect(linesOf(one("window2", [consoleEvent("warn", ["Second message"], T + 1000)]))).toEqual([
			{ timestamp: T + 1000, level: "warn", message: "Second message" },
		]);
	});

	it("keep a payload's strings alone: should handle non-string payload elements", () => {
		const payload = [
			"Message with",
			{ complex: "object" },
			123,
			["nested", "array"],
			"multiple strings",
			null,
			undefined,
			true,
		];
		expect(linesOf(one("window1", [consoleEvent("info", payload)]))).toEqual([
			{ timestamp: T, level: "info", message: "Message with multiple strings" },
		]);
		expect(consoleMessage([...payload, Symbol("test")])).toBe("Message with multiple strings");
	});

	it.each([
		["info", "info"],
		["log", "info"],
		["debug", "info"],
		["trace", "info"],
		["dir", "info"],
		["dirxml", "info"],
		["group", "info"],
		["groupCollapsed", "info"],
		["count", "info"],
		["timeEnd", "info"],
		["timeLog", "info"],
		["warn", "warn"],
		["countReset", "warn"],
		["error", "error"],
		["assert", "error"],
		["unknown", "info"],
		["", "info"],
		[undefined, "info"],
		[null, "info"],
		[123, "info"],
	])("are at the level PostHog maps the browser's %s to, %s", (level, expected) => {
		expect(linesOf(one("w", [consoleEvent(level, ["test message"])]))).toEqual([
			{ timestamp: T, level: expected, message: "test message" },
		]);
	});

	it("are each level and message once, where it first came: should deduplicate identical messages with same level", () => {
		const lines = linesOf(
			one("w", [
				consoleEvent("info", ["Duplicate message"]),
				consoleEvent("info", ["Duplicate message"], T + 1000),
			]),
		);
		expect(lines).toEqual([{ timestamp: T, level: "info", message: "Duplicate message" }]);
	});

	it("are a message's each level: should not deduplicate same messages with different levels", () => {
		const lines = linesOf(
			one("w", [
				consoleEvent("info", ["Same message"]),
				consoleEvent("warn", ["Same message"]),
				consoleEvent("error", ["Same message"]),
			]),
		);
		expect(lines.map((line) => line.level)).toEqual(["info", "warn", "error"]);
	});

	it("are once across windows: should deduplicate across multiple windows", () => {
		const lines = linesOf(
			session([
				["window1", consoleEvent("info", ["Duplicate message"])],
				["window2", consoleEvent("info", ["Duplicate message"], T + 1000)],
			]),
		);
		expect(lines).toHaveLength(1);
	});

	it("are counted every one: should maintain correct counts even with deduplication", () => {
		const events = ["info", "warn", "error"].flatMap((level) => [
			consoleEvent(level, [`Duplicate ${level}`]),
			consoleEvent(level, [`Duplicate ${level}`], T + 1000),
		]);
		const { summary, console } = summaryOf(one("w", events), context);
		expect([
			summary.console_log_count,
			summary.console_warn_count,
			summary.console_error_count,
		]).toEqual([2, 2, 2]);
		expect(console.map((line) => line.message)).toEqual([
			"Duplicate info",
			"Duplicate warn",
			"Duplicate error",
		]);
	});

	it("keep different messages: should preserve different messages with same level", () => {
		const lines = linesOf(
			one("w", [
				consoleEvent("info", ["Message 1"]),
				consoleEvent("info", ["Message 2"]),
				consoleEvent("info", ["Message 3"]),
			]),
		);
		expect(lines.map((line) => line.message)).toEqual(["Message 1", "Message 2", "Message 3"]);
	});

	it("are none for a project that does not capture them: should not record logs when consoleLogIngestionEnabled is false", () => {
		const block = summaryOf(one("w", [consoleEvent("log", ["Test log message"])]), {
			...context,
			consoleLogs: false,
		});
		expect(block.console).toEqual([]);
		expect(block.summary.console_log_count).toBe(0);
	});

	it("are none of other plugins and other events: should not count non-console events", () => {
		const lines = linesOf(
			one("w", [
				{ type: EventType.Meta, timestamp: T, data: {} },
				{
					type: EventType.Plugin,
					timestamp: T,
					data: { plugin: "some-other-plugin", payload: {} },
				},
			]),
		);
		expect(lines).toEqual([]);
	});

	it("keep each string's first 2,999 characters, joined by spaces", () => {
		expect(consoleMessage(["a".repeat(3000), "b"])).toBe(`${"a".repeat(2999)} b`);
		// Cut, then made well formed: a pair cut in two is half a pair.
		expect(consoleMessage([`${"a".repeat(2998)}😀`])).toBe(`${"a".repeat(2998)}\uFFFD`);
	});

	it("are empty for a payload that is not a list, as posthog-ios sends, and counted", () => {
		const block = summaryOf(one("w", [consoleEvent("error", "a line from the console")]), context);
		expect(block.console).toEqual([{ timestamp: T, level: "error", message: "" }]);
		expect(block.summary.console_error_count).toBe(1);
	});

	it("are kept at the time the clock skew moved them to", () => {
		const sentAt = T + 10 * 60_000;
		const block = summaryOf(one("w", [consoleEvent("info", ["late"])]), {
			...context,
			sentAt,
		});
		expect(block.console[0]?.timestamp).toBe(T - 10 * 60_000);
	});
});

describe("a line's text, made well formed as PostHog's sanitizeForUTF8 makes it", () => {
	it.each([["\ud83c"], ["\uDC00"], ["\ud83d"], ["\ude00"]])(
		"puts U+FFFD for a lone surrogate",
		(lone) => {
			expect(wellFormed(lone)).toBe("\uFFFD");
		},
	);

	it.each([
		["👍 Hello 世界 🎉", "👍 Hello 世界 🎉"],
		["\ude00 World", "\uFFFD World"],
		["\ud83d text \ude00 more \ud83d\ud83d end", "\uFFFD text \uFFFD more \uFFFD\uFFFD end"],
		["𝄞𝐀𝐁𝐂", "𝄞𝐀𝐁𝐂"],
		["😀\ud83d😀\ude00😀", "😀\uFFFD😀\uFFFD😀"],
	])("makes %j %j", (given, want) => {
		expect(wellFormed(given)).toBe(want);
	});
});

describe("the real web recording capture is tested with", () => {
	it("is one block of its 22 events: 18 mutations and 4 mouse moves", () => {
		const [web] = readRecordings(recordingEvents(structuredClone(fixture)), null);
		if (!web) throw new Error("no session");
		const block = summaryOf(web, { ...CONTEXT, now: 1753379300000 });
		expect(block.summary).toMatchObject({
			event_count: 22,
			mouse_activity_count: 4,
			click_count: 0,
			keypress_count: 0,
			first_timestamp: 1753379299184,
			last_timestamp: 1753379301184,
			snapshot_source: "web",
			snapshot_library: "web",
		});
	});
});
