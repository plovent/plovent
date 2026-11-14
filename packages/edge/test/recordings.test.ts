/**
 * `/s/` and remote config as a PostHog SDK meets them when a project records
 * (REPLAY.md §3, §6): a real web recording, from PostHog's capture tests,
 * sent as posthog-js sends it and as the other encodings capture takes, and
 * refused where capture refuses; and posthog-js 1.435.6's own console lines,
 * as recorded in Chrome (`conformance/session-replay/`).
 */

import { gzipSync } from "node:zlib";
import {
	MemoryConsoleLogSink,
	MemoryHeatmapSink,
	MemoryRecordingSink,
	MemoryRecordingStore,
} from "@plovent/adapters";
import { definitionsOf, type FlagsPort, MemoryFlagStore } from "@plovent/flags";
import {
	type IngestDeps,
	keepsVisitor,
	personIdFor,
	type Tenant,
	type UsageRecord,
} from "@plovent/ingest";
import { decompressBlock } from "@plovent/replay";
import { describe, expect, it } from "vitest";
import recorded from "../../../conformance/session-replay/posthog-js@1.435.6.json";
import fixture from "../../replay/src/fixtures/single_replay_event_payload.json";
import { handleRequest } from "../src/index.ts";

const TOKEN = fixture.api_key;
const SESSION = "01983d9b-8639-78fa-ac26-b9e7bf716521";
/** Near the fixture's events, which PostHog recorded on 2025-07-24. */
const NOW = 1753379300000;

/** What `/s/` counted toward each project's budget (API.md §3.10). */
let metered: Array<[string, UsageRecord]> = [];

function deps(tenant: Partial<Tenant> = {}): IngestDeps {
	metered = [];
	return {
		meter: { record: (project: string, usage: UsageRecord) => void metered.push([project, usage]) },
		tenants: {
			byToken: async (token: string) =>
				token === TOKEN
					? {
							project_id: "p1",
							enabled: true,
							quota: null,
							session_recording: { retention: "30d", console_logs: true },
							...tenant,
						}
					: null,
		},
		clock: { now: () => NOW },
	} as unknown as IngestDeps;
}

function setup(tenant: Partial<Tenant> = {}) {
	const store = new MemoryRecordingStore();
	const rows = new MemoryRecordingSink();
	const send = (request: Request) =>
		handleRequest(request, { deps: deps(tenant), recordings: { store, rows } });
	return { store, rows, send };
}

const url = (query = "") => `https://ingest.example.test/posthog/s/${query}`;

/** posthog-js 1.435's way: gzip, labelled text/plain, with nothing saying so. */
const gzipped = (body: unknown) =>
	new Request(url(), {
		method: "POST",
		headers: { "content-type": "text/plain" },
		body: gzipSync(JSON.stringify(body)),
	});

const json = (body: unknown, query = "") =>
	new Request(url(query), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

const fresh = () => structuredClone(fixture);

describe("/s/, when the project records", () => {
	it("keeps a recording sent as posthog-js sends it: a block, and its summary", async () => {
		const { store, rows, send } = setup();
		const response = await send(gzipped([fresh()]));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "Ok" });

		const keys = (await store.list(`recordings/30d/p1/${SESSION}/`)).map((o) => o.key);
		expect(keys).toHaveLength(1);
		const lines = (await decompressBlock((await store.get(keys[0] as string)) as Uint8Array))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toHaveLength(22);
		expect(lines[0]).toEqual([
			"01983d90-31f6-78cf-86c8-b26d0bdaaff0",
			fixture.properties.$snapshot_data[0],
		]);

		// Its block counted toward the project's budget, its bytes for the 30 days they are kept.
		const block = (await store.get(keys[0] as string)) as Uint8Array;
		expect(metered).toEqual([
			[
				"p1",
				{
					events: 0,
					bytes_in: 0,
					do_touches: 0,
					recording_blocks: 1,
					recording_byte_months: block.byteLength,
				},
			],
		]);

		expect(rows.rows).toHaveLength(1);
		expect(rows.rows[0]).toMatchObject({
			session_id: SESSION,
			project_id: "p1",
			distinct_id: "01983d90-510c-7970-a356-ecd2aa03cb22",
			// The id erasure names for that distinct id (`personIdFor`).
			person_id: await personIdFor("p1", "01983d90-510c-7970-a356-ecd2aa03cb22"),
			block_key: keys[0],
			event_count: 22,
			mouse_activity_count: 4,
			snapshot_source: "web",
			snapshot_library: "web",
			retention_period_days: 30,
			is_deleted: 0,
		});
	});

	it("keeps only the visitors its events keep, past the project's budget", async () => {
		const visitor = "01983d90-510c-7970-a356-ecd2aa03cb22";
		// The fixture's visitor: left out at the first rate that leaves them out.
		const out = [2, 4, 8, 16, 32, 64].find((n) => !keepsVisitor("p1", visitor, n));
		expect(out).toBeDefined();
		const left = setup({ sample: out as number });
		expect((await left.send(gzipped([fresh()]))).status).toBe(200);
		expect(left.rows.rows).toHaveLength(0);
		expect(metered).toEqual([]);
		// One rate down, the visitor is kept, as their events are.
		const kept = setup({ sample: (out as number) / 2 });
		await kept.send(gzipped([fresh()]));
		expect(kept.rows.rows).toHaveLength(1);
	});

	it("takes the encodings capture takes: plain JSON, and base64 in a form", async () => {
		const plain = setup();
		expect((await plain.send(json(fresh()))).status).toBe(200);
		const form = setup();
		const encoded = btoa(JSON.stringify(fresh()));
		const response = await form.send(
			new Request(url("?compression=base64"), {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: `data=${encodeURIComponent(encoded)}`,
			}),
		);
		expect(response.status).toBe(200);
		expect([plain.rows.rows.length, form.rows.rows.length]).toEqual([1, 1]);
	});

	it("answers a beacon with an empty 204", async () => {
		const { send } = setup();
		const response = await send(json(fresh(), "?beacon=1"));
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
	});

	it("refuses what capture refuses, with capture's status and words", async () => {
		const { send } = setup();
		const cases: Array<[unknown, number, string]> = [
			[[], 400, "request holds no event"],
			[{ ...fresh(), api_key: undefined }, 401, "event submitted without an api_key"],
			[{ ...fresh(), api_key: "phc_unknown" }, 401, "Unknown project token"],
			[
				{ ...fresh(), properties: { ...fresh().properties, distinct_id: undefined } },
				400,
				"event submitted without a distinct_id",
			],
			[
				{ ...fresh(), properties: { ...fresh().properties, $session_id: undefined } },
				400,
				"replay event submitted without session id",
			],
			[
				{ ...fresh(), properties: { ...fresh().properties, $session_id: "bad id!" } },
				400,
				"replay event has invalid session id",
			],
			[
				{ ...fresh(), properties: { ...fresh().properties, $snapshot_data: undefined } },
				400,
				"replay event submitted without snapshot data",
			],
		];
		for (const [body, status, message] of cases) {
			const response = await send(json(body));
			expect([response.status, await response.text()], message).toEqual([status, message]);
		}
		const notJson = await send(
			new Request(url(), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{",
			}),
		);
		expect(notJson.status).toBe(400);
	});

	it("tells the SDK to pause when the project is over quota, or does not record", async () => {
		for (const tenant of [
			{ quota: { events_remaining: 0, over_limit: true } },
			{ session_recording: null },
		]) {
			const { rows, send } = setup(tenant);
			const response = await send(json(fresh()));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: "Ok", quota_limited: ["recordings"] });
			expect(rows.rows).toHaveLength(0);
		}
	});

	it("asks for the request again when storing fails, and writes it over itself when it comes", async () => {
		const store = new MemoryRecordingStore();
		const rows = new MemoryRecordingSink();
		let failing = true;
		const flaky = {
			emit: async (r: Parameters<MemoryRecordingSink["emit"]>[0]) => {
				if (failing) throw new Error("stream down");
				await rows.emit(r);
			},
		};
		const body = [{ ...fresh(), uuid: "0192e72a-1dd2-7714-8000-8b3e4c123456" }];
		const send = (request: Request) =>
			handleRequest(request, { deps: deps(), recordings: { store, rows: flaky } });
		expect((await send(json(body))).status).toBe(503);
		failing = false;
		expect((await send(json(body))).status).toBe(200);
		expect(store.blocks.size).toBe(1);
		expect(rows.rows).toHaveLength(1);
	});
});

describe("/s/, console lines", () => {
	it("keeps posthog-js's lines as PostHog does, quotes and all, the two of one millisecond both", async () => {
		const [request] = recorded.requests;
		if (!request) throw new Error("no request recorded");
		const store = new MemoryRecordingStore();
		const rows = new MemoryRecordingSink();
		const lines = new MemoryConsoleLogSink();
		const at = { now: () => request.at };
		const tenants = {
			byToken: async (token: string) =>
				token === recorded.token
					? {
							project_id: "p1",
							enabled: true,
							quota: null,
							session_recording: { retention: "30d", console_logs: true },
						}
					: null,
		};
		const response = await handleRequest(
			new Request(url(request.query), {
				method: "POST",
				headers: request.headers,
				body: Uint8Array.from(atob(request.body), (c) => c.charCodeAt(0)),
			}),
			{
				deps: { tenants, clock: at, meter: { record: () => {} } } as unknown as IngestDeps,
				recordings: { store, rows, console: lines },
			},
		);
		expect(response.status).toBe(200);
		expect(lines.rows.map(({ timestamp, level, message }) => [timestamp, level, message])).toEqual([
			[1790890357034, "info", '"a log line"'],
			[1790890357035, "warn", '"a warning"'],
			[1790890357035, "error", '"an error"'],
		]);
		expect(new Set(lines.rows.map((line) => line.block_key))).toEqual(
			new Set([rows.rows[0]?.block_key]),
		);
		expect(rows.rows[0]).toMatchObject({
			console_log_count: 1,
			console_warn_count: 1,
			console_error_count: 1,
		});
	});
});

describe("remote config, as to recording", () => {
	const config = async (tenant: Partial<Tenant>, withStore = true) => {
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config`),
			{
				deps: deps(tenant),
				...(withStore
					? { recordings: { store: new MemoryRecordingStore(), rows: new MemoryRecordingSink() } }
					: {}),
			},
		);
		return (await response.json()) as { sessionRecording: unknown };
	};

	it("is PostHog's block for a project that records", async () => {
		expect((await config({})).sessionRecording).toEqual({
			endpoint: "/s/",
			consoleLogRecordingEnabled: true,
			recorderVersion: "v2",
			minimumDurationMilliseconds: null,
			networkPayloadCapture: null,
			masking: null,
			urlBlocklist: [],
			scriptConfig: null,
			recordCanvas: false,
			canvasFps: null,
			canvasQuality: null,
			version: 1,
			sampleRate: null,
			linkedFlag: null,
			urlTriggers: [],
			eventTriggers: [],
			triggerMatchType: null,
		});
		const quiet = await config({ session_recording: { retention: "30d", console_logs: false } });
		expect(quiet.sessionRecording).toMatchObject({ consoleLogRecordingEnabled: false });
	});

	it("is off for a project that does not record, or a deployment that keeps no recordings", async () => {
		expect((await config({ session_recording: null })).sessionRecording).toBe(false);
		expect((await config({}, false)).sessionRecording).toBe(false);
	});

	it("is the same in config.js", async () => {
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config.js`),
			{
				deps: deps(),
				recordings: { store: new MemoryRecordingStore(), rows: new MemoryRecordingSink() },
			},
		);
		expect(await response.text()).toContain('"sessionRecording":{"endpoint":"/s/"');
	});
});

/**
 * The project's replay settings (API.md §5.16) in its block, as PostHog's
 * `_build_session_recording_config` builds it (`posthog/models/
 * remote_config.py` at `7ed26223`, and its tests in `test_remote_config.py`):
 * through the flags object's settings and the definitions' copy of them.
 */
describe("remote config, as to a project's replay settings", () => {
	const config = async (settings: Record<string, unknown>) => {
		const flags = new MemoryFlagStore();
		await flags.changeProjectSettings(settings, NOW);
		const port: FlagsPort = {
			definitions: (now) => definitionsOf(flags, `replay-${++projects}`, now),
			person: async () => null,
			timezone: "UTC",
			geoip: {},
		};
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config`),
			{
				deps: deps(),
				recordings: { store: new MemoryRecordingStore(), rows: new MemoryRecordingSink() },
				flags: () => port,
			},
		);
		return (await response.json()) as {
			sessionRecording: Record<string, unknown>;
			capturePerformance: unknown;
		};
	};
	let projects = 0;

	it.each([
		["1.00", null],
		["0.95", "0.95"],
		["0.50", "0.5"],
		["0.00", "0"],
		[null, null],
	])("sends the sample rate %s as %s: test_session_recording_sample_rate", async (rate, sent) => {
		const { sessionRecording } = await config({ session_recording_sample_rate: rate });
		expect(sessionRecording.sampleRate).toBe(sent);
	});

	it("sends a linked flag by its key, and with its variant where one is set", async () => {
		const linked = async (flag: unknown) =>
			(await config({ session_recording_linked_flag: flag })).sessionRecording.linkedFlag;
		expect(await linked({ id: 7, key: "record-me" })).toBe("record-me");
		expect(await linked({ id: 7, key: "record-me", variant: null })).toBe("record-me");
		expect(await linked({ id: 7, key: "record-me", variant: "test" })).toEqual({
			flag: "record-me",
			variant: "test",
		});
	});

	it("sends version 1's settings as they are kept", async () => {
		const { sessionRecording } = await config({
			session_recording_minimum_duration_milliseconds: 3000,
			session_recording_network_payload_capture_config: { recordHeaders: true },
			session_recording_masking_config: { maskAllInputs: false, blockSelector: ".secret" },
			session_recording_url_trigger_config: [{ url: "/checkout", matching: "regex" }],
			session_recording_url_blocklist_config: [{ url: "/admin", matching: "regex" }],
			session_recording_event_trigger_config: ["purchase"],
			session_recording_trigger_match_type_config: "any",
		});
		expect(sessionRecording).toMatchObject({
			version: 1,
			minimumDurationMilliseconds: 3000,
			networkPayloadCapture: { recordHeaders: true },
			masking: { maskAllInputs: false, blockSelector: ".secret" },
			urlTriggers: [{ url: "/checkout", matching: "regex" }],
			urlBlocklist: [{ url: "/admin", matching: "regex" }],
			eventTriggers: ["purchase"],
			triggerMatchType: "any",
		});
		expect(sessionRecording).not.toHaveProperty("triggerGroups");
	});

	it("sends no minimum duration for 0, as PostHog's `or None`", async () => {
		const { sessionRecording } = await config({
			session_recording_minimum_duration_milliseconds: 0,
		});
		expect(sessionRecording.minimumDurationMilliseconds).toBeNull();
	});

	it("records canvases at 3 frames a second, quality 0.4, where `session_replay_config` says", async () => {
		expect(
			(await config({ session_replay_config: { record_canvas: true } })).sessionRecording,
		).toMatchObject({ recordCanvas: true, canvasFps: 3, canvasQuality: "0.4" });
		expect(
			(await config({ session_replay_config: { record_canvas: false } })).sessionRecording,
		).toMatchObject({ recordCanvas: false, canvasFps: null, canvasQuality: null });
	});

	it("sends trigger groups as version 2, each event an object, beside version 1's settings", async () => {
		const { sessionRecording } = await config({
			session_recording_sample_rate: "0.20",
			session_recording_trigger_groups: {
				version: 2,
				groups: [
					{
						id: "errors",
						name: "Errors",
						sampleRate: 1,
						conditions: {
							matchType: "any",
							events: ["$exception", { name: "purchase_failed" }],
							urls: [{ url: "/checkout", matching: "regex" }],
						},
					},
					{ id: "flagged", sampleRate: 0.5, conditions: { matchType: "all", flag: "beta" } },
					{
						id: "variant",
						sampleRate: 1,
						conditions: { flag: { id: 3, key: "beta", variant: "test" } },
					},
					{ id: "any-variant", sampleRate: 1, conditions: { flag: { id: 3, key: "beta" } } },
				],
			},
		});
		expect(sessionRecording).toMatchObject({
			version: 2,
			sampleRate: "0.2",
			triggerGroups: [
				{
					id: "errors",
					name: "Errors",
					sampleRate: 1,
					conditions: {
						matchType: "any",
						events: [{ name: "$exception" }, { name: "purchase_failed" }],
						urls: [{ url: "/checkout", matching: "regex" }],
					},
				},
				{ id: "flagged", sampleRate: 0.5, conditions: { matchType: "all", flag: "beta" } },
				// A flag kept as an object is sent as version 1's linked flag is, which SDKs read.
				{ id: "variant", sampleRate: 1, conditions: { flag: { flag: "beta", variant: "test" } } },
				{ id: "any-variant", sampleRate: 1, conditions: { flag: "beta" } },
			],
		});
	});

	it("turns network timing on where `capture_performance_opt_in` says: test_capture_performance_toggle", async () => {
		expect((await config({})).capturePerformance).toBe(false);
		expect((await config({ capture_performance_opt_in: true })).capturePerformance).toEqual({
			network_timing: true,
			web_vitals: false,
			web_vitals_allowed_metrics: null,
		});
	});
});

describe("remote config, as to heatmaps", () => {
	const config = async (tenant: Partial<Tenant>, withSink = true) => {
		const base = deps(tenant);
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config`),
			{ deps: withSink ? { ...base, heatmaps: new MemoryHeatmapSink() } : base },
		);
		return (await response.json()) as { heatmaps: unknown };
	};

	it("is PostHog's block for a project that opted in: test_heatmaps_enabled_paid_org_defaults_to_all", async () => {
		expect((await config({ heatmaps_opt_in: true })).heatmaps).toEqual({
			captureMode: "all",
			urlAllowlist: [],
			urlAllowlistEnforced: false,
		});
	});

	it("is off unless opted in, and without the table: test_heatmaps_disabled_returns_false", async () => {
		expect((await config({})).heatmaps).toBe(false);
		expect((await config({ heatmaps_opt_in: false })).heatmaps).toBe(false);
		expect((await config({ heatmaps_opt_in: true }, false)).heatmaps).toBe(false);
	});
});

describe("remote config, as to dead clicks", () => {
	const config = async (tenant: Partial<Tenant>) => {
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config`),
			{ deps: deps(tenant) },
		);
		return (await response.json()) as { captureDeadClicks: unknown };
	};

	it("follows the project's capture_dead_clicks, off unless set: test_capture_dead_clicks_toggle", async () => {
		expect((await config({})).captureDeadClicks).toBe(false);
		expect((await config({ capture_dead_clicks: true })).captureDeadClicks).toBe(true);
	});
});

describe("the scripts posthog-js loads from here", () => {
	const fetched: string[] = [];
	const cdn = async (url: string) => {
		fetched.push(url);
		return url.includes("/missing.js")
			? new Response("not found", { status: 404 })
			: new Response("window.__PosthogExtensions__ = {};", { status: 200 });
	};
	const get = (path: string, method = "GET") =>
		handleRequest(new Request(`https://ingest.example.test/posthog${path}`, { method }), {
			deps: deps(),
			fetchScript: cdn,
		});

	it("are the npm release's dist files, at the version asked, either way it is asked", async () => {
		for (const path of ["/static/1.435.6/lazy-recorder.js", "/static/lazy-recorder.js?v=1.435.6"]) {
			const response = await get(path);
			expect(response.status, path).toBe(200);
			expect(response.headers.get("access-control-allow-origin")).toBe("*");
			expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
			expect(response.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
			expect(await response.text()).toBe("window.__PosthogExtensions__ = {};");
		}
		expect(fetched.slice(-2)).toEqual([
			"https://cdn.jsdelivr.net/npm/posthog-js@1.435.6/dist/lazy-recorder.js",
			"https://cdn.jsdelivr.net/npm/posthog-js@1.435.6/dist/lazy-recorder.js",
		]);
	});

	it("are not answered without a version, or for a name or version that is not one", async () => {
		const before = fetched.length;
		for (const path of [
			"/static/lazy-recorder.js",
			"/static/latest/lazy-recorder.js",
			"/static/1.435.6/..%2Fpackage.js",
			"/static/1.435.6/Recorder.js",
		]) {
			expect((await get(path)).status, path).toBe(404);
		}
		expect(fetched.length).toBe(before);
		expect((await get("/static/1.435.6/missing.js")).status).toBe(404);
		expect((await get("/static/1.435.6/lazy-recorder.js", "POST")).status).toBe(405);
	});
});

/**
 * Plovent's floor of recordings an experiment arm a day (API.md §5.8): each
 * recorded session counted toward its arms, and remote config asking for the
 * arms still short of their day's.
 */
describe("each experiment arm's day of recordings", () => {
	it("counts each recorded session toward the arms its batches name, a cookieless visitor's none", async () => {
		const { send } = setup();
		const event = fresh();
		(event.properties as Record<string, unknown>).$feature_variants = {
			hero: "b",
			pricing: "test",
		};
		expect((await send(gzipped([event]))).status).toBe(200);
		expect(metered[0]?.[1].recording_arms).toEqual([
			`hero\u0000b\u0000${SESSION}`,
			`pricing\u0000test\u0000${SESSION}`,
		]);
		const cookieless = fresh();
		Object.assign(cookieless.properties as Record<string, unknown>, {
			$feature_variants: { hero: "b" },
			$cookieless_mode: true,
		});
		expect((await send(gzipped([cookieless]))).status).toBe(200);
		expect(metered[0]?.[1]).not.toHaveProperty("recording_arms");
	});

	const config = async (tenant: Partial<Tenant>, paused = false) => {
		const flags = new MemoryFlagStore();
		const empty = await definitionsOf(flags, "arms", NOW);
		const hero = {
			id: 1,
			key: "hero",
			active: true,
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{
						id: "r1",
						rule_type: "experiment",
						experiment_id: 1,
						paused,
						targeting: { properties: [] },
						rollout_percentage: 100,
						on_rollout_miss: "continue",
						variants: [
							{ key: "control", value: "control", weight: 95 },
							{ key: "b", value: "b", weight: 5 },
						],
					},
				],
			},
		};
		const groupFlag = {
			...hero,
			id: 2,
			key: "accounts",
			filters: { ...hero.filters, aggregation_group_type_index: 0 },
		};
		const port: FlagsPort = {
			definitions: async () => ({ ...empty, flags: [hero, groupFlag] as never }),
			person: async () => null,
			timezone: "UTC",
			geoip: {},
		};
		const response = await handleRequest(
			new Request(`https://ingest.example.test/posthog/array/${TOKEN}/config`),
			{
				deps: deps(tenant),
				recordings: { store: new MemoryRecordingStore(), rows: new MemoryRecordingSink() },
				flags: () => port,
			},
		);
		return ((await response.json()) as { sessionRecording: Record<string, unknown> })
			.sessionRecording;
	};

	it("asks remote config for the running experiments' arms short of their day's, whatever their weights", async () => {
		expect((await config({})).experimentArms).toEqual({
			perDay: 20,
			short: { hero: ["control", "b"] },
		});
		expect((await config({ recording_arms_full: ["hero\u0000control"] })).experimentArms).toEqual({
			perDay: 20,
			short: { hero: ["b"] },
		});
		// None once each has its day's, while it is paused, or past the budget, where only some are kept.
		const none = [
			await config({ recording_arms_full: ["hero\u0000control", "hero\u0000b"] }),
			await config({}, true),
			await config({ sample: 4 }),
		];
		for (const block of none) expect(block).not.toHaveProperty("experimentArms");
	});
});
