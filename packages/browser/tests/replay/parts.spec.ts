/**
 * @vitest-environment jsdom
 *
 * The recorder's optional parts (src/replay/parts.ts): each one loads only
 * where a recording uses it, in parallel with the recorder and before rrweb
 * starts, so that rrweb starts with its plugins; a part that cannot load is
 * left out, but for trigger groups, without which nothing is recorded. And
 * fflate, the recorder asks for when the page is idle.
 */

import * as fflate from "fflate";
import { resolveReplayConfig, type ReplayConfig } from "../../src/replay/config.ts";
import type { PartLoaders } from "../../src/replay/parts.ts";
import { partsFor, RecorderParts } from "../../src/replay/parts.ts";
import { sessionReplay } from "../../src/replay/index.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { syncGzip, useSyncGzip } from "../../src/replay/sync-gzip.ts";
import { ALL_PARTS } from "./parts-support.ts";
import { CONFIG, fakeClient, fakeRrweb } from "./support.ts";

const RECORDING = {
	endpoint: "/s/",
	consoleLogRecordingEnabled: false,
	recorderVersion: "v2",
	sampleRate: null,
	minimumDurationMilliseconds: null,
	masking: null,
	urlBlocklist: [],
};

const configOf = (block: Record<string, unknown>, capturePerformance?: unknown): ReplayConfig =>
	resolveReplayConfig(
		{ ...RECORDING, ...block },
		{},
		fakeClient().client.logger,
		capturePerformance as never,
	) as ReplayConfig;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Every part's loader, counted, each loading the real part unless told to fail. */
function countingLoaders(failing: readonly string[] = []) {
	const loads: string[] = [];
	const loader =
		<Name extends keyof PartLoaders>(name: Name) =>
		async () => {
			loads.push(name);
			if (failing.includes(name)) {
				throw new Error(`${name} blocked`);
			}
			return ALL_PARTS.loaded[name] as never;
		};
	const loaders: PartLoaders = {
		console: loader("console"),
		network: loader("network"),
		jsonLd: loader("jsonLd"),
		triggerGroups: loader("triggerGroups"),
		gzip: loader("gzip"),
	};
	return { loads, loaders };
}

/** The replay entry over a stand-in rrweb, its recorder made as the real one is made, with the parts it was handed. */
function replayWith(options: Parameters<typeof sessionReplay>[0] = {}) {
	const rrweb = fakeRrweb({ quiet: true });
	const replay = sessionReplay({
		loadRecorder: async () => ({
			createRecorder: (client, recorderOptions, visible, parts) =>
				new SessionRecorder(
					client,
					{ compressEvents: false, ...recorderOptions },
					visible,
					rrweb.record,
					parts,
				),
		}),
		...options,
	});
	return { replay, rrweb };
}

afterEach(() => {
	useSyncGzip(undefined);
});

/** The page at `url`, for the length of `run`: jsdom's own is on localhost. */
function at<T>(url: string, run: () => T): T {
	const location = window.location;
	Object.defineProperty(window, "location", { configurable: true, value: new URL(url) });
	try {
		return run();
	} finally {
		Object.defineProperty(window, "location", { configurable: true, value: location });
	}
}

describe("the parts a recording needs", () => {
	it("are none for a plain recording", () => {
		expect(partsFor(configOf({}), {})).toEqual([]);
	});

	it("are each of its features', and only theirs", () =>
		at("https://shop.example.com/", () => {
			expect(partsFor(configOf({ consoleLogRecordingEnabled: true }), {})).toEqual(["console"]);
			expect(partsFor(configOf({ networkPayloadCapture: { recordHeaders: true } }), {})).toEqual([
				"network",
			]);
			expect(partsFor(configOf({}), { recordBody: true })).toEqual(["network"]);
			expect(partsFor(configOf({}, { network_timing: true }), {})).toEqual(["network"]);
			expect(partsFor(configOf({}), { captureJsonLd: true })).toEqual(["jsonLd"]);
			expect(
				partsFor(
					configOf({
						version: 2,
						triggerGroups: [
							{ id: "g", name: "g", sampleRate: 1, conditions: { matchType: "any", events: [] } },
						],
					}),
					{},
				),
			).toEqual(["triggerGroups"]);
		}));

	it("leave out network capture on localhost, unless asked", () =>
		at("http://localhost:3000/", () => {
			expect(partsFor(configOf({}), { recordHeaders: true })).toEqual([]);
			expect(
				partsFor(configOf({}), { recordHeaders: true, allowLocalhostNetworkCapture: true }),
			).toEqual(["network"]);
		}));
});

describe("the replay entry", () => {
	it("loads no part for a recording that uses none", async () => {
		const { loads, loaders } = countingLoaders();
		const { replay, rrweb } = replayWith({ loadParts: loaders });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({ sessionRecording: RECORDING });
		await settle();
		expect(replay.started).toBe(true);
		expect(loads).toEqual([]);
		expect(
			(rrweb.record as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].plugins,
		).toEqual([]);
		replay.dispose?.();
	});

	it("loads a part before rrweb starts, so rrweb starts with its plugin", async () => {
		const { loads, loaders } = countingLoaders();
		const { replay, rrweb } = replayWith({ loadParts: loaders });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({ sessionRecording: { ...RECORDING, consoleLogRecordingEnabled: true } });
		await settle();
		expect(loads).toEqual(["console"]);
		expect(rrweb.record).toHaveBeenCalledTimes(1);
		expect(
			(rrweb.record as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].plugins.map(
				(plugin: { name: string }) => plugin.name,
			),
		).toEqual(["rrweb/console@1"]);
		replay.dispose?.();
	});

	it("records without a part that could not load", async () => {
		const { loaders } = countingLoaders(["console"]);
		const { replay, rrweb } = replayWith({ loadParts: loaders });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({ sessionRecording: { ...RECORDING, consoleLogRecordingEnabled: true } });
		await settle();
		await settle();
		expect(replay.started).toBe(true);
		expect(
			(rrweb.record as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].plugins,
		).toEqual([]);
		replay.dispose?.();
	});

	it("records nothing where trigger groups could not load", async () => {
		const { loaders } = countingLoaders(["triggerGroups"]);
		const { replay, rrweb } = replayWith({ loadParts: loaders });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({
			sessionRecording: {
				...RECORDING,
				version: 2,
				triggerGroups: [
					{ id: "g", name: "g", sampleRate: 1, conditions: { matchType: "any", events: [] } },
				],
			},
		});
		await settle();
		await settle();
		expect(replay.started).toBe(false);
		expect(rrweb.record).not.toHaveBeenCalled();
		replay.dispose?.();
	});
});

describe("fflate's part", () => {
	it("is asked for when the page is next idle once recording starts, and used from then on", async () => {
		const idle: Array<() => void> = [];
		const original = (window as { requestIdleCallback?: unknown }).requestIdleCallback;
		(window as { requestIdleCallback?: unknown }).requestIdleCallback = (callback: () => void) =>
			idle.push(callback);
		try {
			const { loads, loaders } = countingLoaders();
			const parts = new RecorderParts(loaders);
			const recorder = new SessionRecorder(
				fakeClient().client,
				{ compressEvents: false },
				true,
				fakeRrweb({ quiet: true }).record,
				parts,
			);
			recorder.start(CONFIG);
			expect(loads).toEqual([]);
			expect(syncGzip()).toBeUndefined();
			expect(idle).toHaveLength(1);
			idle[0]!();
			await settle();
			expect(loads).toEqual(["gzip"]);
			expect(syncGzip()?.gzipSync).toBe(fflate.gzipSync);
			recorder.stop();
		} finally {
			(window as { requestIdleCallback?: unknown }).requestIdleCallback = original;
		}
	});

	it("is the gzip a recorder handed it uses at once", () => {
		const recorder = new SessionRecorder(
			fakeClient().client,
			{ compressEvents: false },
			true,
			fakeRrweb({ quiet: true }).record,
			ALL_PARTS,
		);
		recorder.start(CONFIG);
		expect(syncGzip()?.gzipSync).toBe(fflate.gzipSync);
		recorder.stop();
	});
});
