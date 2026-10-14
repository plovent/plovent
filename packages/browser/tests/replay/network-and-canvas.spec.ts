/**
 * @vitest-environment jsdom
 *
 * The recorder's network capture and canvas recording: each on where the
 * integrator or remote config says, the integrator's word winning; network
 * capture off on localhost unless asked, and the client's own requests left
 * out; canvases recorded at remote config's frame rate and quality, within
 * rrweb's bounds.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/lazy-sessionrecording.test.ts,
 * its "is canvas enabled", "network timing capture config", "network
 * capture plugin" and "canvas" tests.
 *
 * Changed for plovent: remote config reaches the recorder through
 * `resolveReplayConfig`, its top-level `capturePerformance` beside its
 * `sessionRecording` block; the integrator's settings are `sessionReplay()`'s
 * options, `capturePerformance` and `captureCanvas` among them; and the
 * fork's canvas options (`canvasCapture`'s resolution scale and masked
 * regions) and the private `__preview_replay_sync_fetch` are not ported, nor
 * their tests.
 */

import {
	type ReplayConfig,
	resolveReplayConfig,
	type SessionReplayOptions,
} from "../../src/replay/config.ts";
import type { CapturedNetworkRequest } from "../../src/replay/network-types.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { fakeClient, fakeRrweb } from "./support.ts";
import { ALL_PARTS } from "./parts-support.ts";

type Recorder = SessionRecorder & Record<string, any>;

function setup(options: SessionReplayOptions = {}) {
	const fake = fakeClient();
	const rrweb = fakeRrweb({ quiet: true });
	const recorder = new SessionRecorder(
		fake.client,
		{ compressEvents: false, ...options },
		true,
		rrweb.record,
		ALL_PARTS,
	) as Recorder;
	const configOf = (block: Record<string, unknown>, capturePerformance?: unknown) =>
		resolveReplayConfig(
			{ endpoint: "/s/", ...block },
			options,
			fake.client.logger,
			capturePerformance as never,
		) as ReplayConfig;
	return { fake, rrweb, recorder, configOf };
}

describe("after remote config", () => {
	describe("is canvas enabled", () => {
		it.each([
			["enabled when both enabled", true, true, true],
			["uses client side setting when set to false", true, false, false],
			["uses client side setting when set to true", false, true, true],
			["disabled when both disabled", false, false, false],
			[
				"uses client side setting (disabled) if server side setting is not set",
				undefined,
				false,
				false,
			],
			[
				"uses client side setting (enabled) if server side setting is not set",
				undefined,
				true,
				true,
			],
			["is disabled when nothing is set", undefined, undefined, false],
			[
				"uses server side setting (disabled) if client side setting is not set",
				false,
				undefined,
				false,
			],
			[
				"uses server side setting (enabled) if client side setting is not set",
				true,
				undefined,
				true,
			],
		])("%s", (_name, serverSide, clientSide, expected) => {
			const { recorder, configOf } = setup(
				clientSide === undefined ? {} : { captureCanvas: { recordCanvas: clientSide } },
			);
			recorder["_config"] = configOf({
				...(serverSide === undefined ? {} : { recordCanvas: serverSide }),
				canvasFps: 4,
				canvasQuality: "0.1",
			});
			expect(recorder["_canvasRecording"]).toMatchObject({
				enabled: expected,
				fps: 4,
				quality: 0.1,
			});
		});

		it.each([
			["max fps and quality", 12, "1.0", 12, 1],
			["min fps and quality", 0, "0.0", 0, 0],
			["mid fps and quality", 6, "0.5", 6, 0.5],
			["null fps and quality", null, null, 4, 0.4],
			["undefined fps and quality", undefined, undefined, 4, 0.4],
			["string fps and quality", "12", "1.0", 4, 1],
			["over max fps and quality", 15, "1.5", 12, 1],
		])("%s", (_name, fps, quality, expectedFps, expectedQuality) => {
			const { recorder, configOf } = setup();
			recorder["_config"] = configOf({
				recordCanvas: true,
				canvasFps: fps,
				canvasQuality: quality,
			});
			expect(recorder["_canvasRecording"]).toMatchObject({
				enabled: true,
				fps: expectedFps,
				quality: expectedQuality,
			});
		});
	});

	describe("network timing capture config", () => {
		it.each([
			["enabled when both enabled", true, true, true],
			// returns undefined when nothing is enabled
			[
				"uses client side setting when set to false - even if remotely enabled",
				true,
				false,
				undefined,
			],
			["uses client side setting when set to true", false, true, true],
			["disabled when both disabled", false, false, undefined],
			[
				"uses client side setting (disabled) if server side setting is not set",
				undefined,
				false,
				undefined,
			],
			[
				"uses client side setting (enabled) if server side setting is not set",
				undefined,
				true,
				true,
			],
			["is disabled when nothing is set", undefined, undefined, undefined],
			[
				"can be disabled when client object config only is set",
				undefined,
				{ network_timing: false },
				undefined,
			],
			[
				"can be disabled when client object config only is disabled - even if remotely enabled",
				true,
				{ network_timing: false },
				undefined,
			],
			[
				"can be enabled when client object config only is set",
				undefined,
				{ network_timing: true },
				true,
			],
			[
				"can be disabled when client object config makes no decision",
				undefined,
				{ network_timing: undefined },
				undefined,
			],
			[
				"uses server side setting (disabled) if client side setting is not set",
				false,
				undefined,
				undefined,
			],
			[
				"uses server side setting (enabled) if client side setting is not set",
				true,
				undefined,
				true,
			],
			[
				"uses server side object config with network_timing enabled",
				{ network_timing: true },
				undefined,
				true,
			],
			[
				"uses server side object config with network_timing disabled",
				{ network_timing: false },
				undefined,
				undefined,
			],
			[
				"does not enable network timing when server returns object with only web_vitals enabled",
				{ web_vitals: true, network_timing: false },
				undefined,
				undefined,
			],
			[
				"does not enable network timing when server returns object with only web_vitals and no network_timing",
				{ web_vitals: true },
				undefined,
				undefined,
			],
			[
				"enables network timing when server returns object with both enabled",
				{ web_vitals: true, network_timing: true },
				undefined,
				true,
			],
			[
				"client side overrides server side object config",
				{ network_timing: true },
				false,
				undefined,
			],
		])("%s", (_name, serverSide, clientSide, expected) => {
			const { recorder, configOf } = setup(
				clientSide === undefined
					? {}
					: {
							capturePerformance: clientSide as NonNullable<
								SessionReplayOptions["capturePerformance"]
							>,
						},
			);
			recorder["_config"] = configOf({}, serverSide);
			expect(recorder["_networkPayloadCapture"]?.recordPerformance).toBe(expected);
		});

		it("records headers and bodies where either side says, and never where the integrator says not", () => {
			const remote = { networkPayloadCapture: { recordHeaders: true, recordBody: true } };
			const both = setup();
			both.recorder["_config"] = both.configOf(remote);
			expect(both.recorder["_networkPayloadCapture"]).toEqual({
				recordHeaders: true,
				recordBody: true,
				recordPerformance: false,
			});
			const vetoed = setup({ recordHeaders: false, recordBody: false });
			vetoed.recorder["_config"] = vetoed.configOf(remote);
			const plugins = vetoed.recorder["_gatherRRWebPlugins"]({
				...vetoed.recorder["_config"],
			});
			// asked of rrweb's network plugin, then refused by the integrator's `false`
			expect(plugins).toHaveLength(0);
		});
	});

	describe("network capture plugin", () => {
		const recordBody = (allowLocalhost: boolean) => {
			const { recorder, configOf } = setup({
				recordBody: true,
				allowLocalhostNetworkCapture: allowLocalhost,
			});
			recorder["_config"] = configOf({});
			return recorder["_gatherRRWebPlugins"](recorder["_config"]) as Array<{
				name: string;
				options: {
					recordBody: boolean;
					maskRequestFn: (request: CapturedNetworkRequest) => unknown;
				};
			}>;
		};

		it("is not started on localhost, as posthog-js's is not, unless asked", () => {
			// jsdom's page is http://localhost:3000/
			expect(recordBody(false)).toEqual([]);
			const [network] = recordBody(true);
			expect(network?.name).toBe("rrweb/network@1");
			expect(network?.options.recordBody).toBe(true);
		});

		it("filters the client's own requests", () => {
			const { recorder, configOf, fake } = setup({
				recordBody: true,
				allowLocalhostNetworkCapture: true,
			});
			Object.assign(fake.client, {
				isIngestionEndpoint: (url: string) => url.startsWith("https://ingest.example.com/posthog/"),
			});
			recorder["_config"] = configOf({});
			const [network] = recorder["_gatherRRWebPlugins"](recorder["_config"]) as Array<{
				options: { maskRequestFn: (request: CapturedNetworkRequest) => unknown };
			}>;
			expect(
				network?.options.maskRequestFn({
					name: "https://ingest.example.com/posthog/s/?compression=gzip-js",
				} as CapturedNetworkRequest),
			).toBeUndefined();
			expect(
				network?.options.maskRequestFn({
					name: "https://app.example.com/api/orders",
				} as CapturedNetworkRequest),
			).toEqual({ name: "https://app.example.com/api/orders" });
		});
	});
});

describe("canvas", () => {
	it("passes the remote config to rrweb", () => {
		const { recorder, rrweb, configOf } = setup();
		recorder.start(configOf({ canvasQuality: "0.2", canvasFps: 6, recordCanvas: true }));
		expect(rrweb.record).toHaveBeenCalledWith(
			expect.objectContaining({
				recordCanvas: true,
				sampling: { canvas: 6 },
				dataURLOptions: { type: "image/webp", quality: 0.2 },
			}),
		);
	});

	it("keeps the integrator's rrweb sampling beside the canvas frame rate", () => {
		const { recorder, rrweb, configOf } = setup({ sampling: { mousemove: false } });
		recorder.start(configOf({ canvasQuality: "0.4", canvasFps: 3, recordCanvas: true }));
		expect(rrweb.options?.sampling).toEqual({ mousemove: false, canvas: 3 });
	});

	it.each([undefined, null])("omits canvas runtime options when disabled (%s)", (value) => {
		const { recorder, rrweb, configOf } = setup();
		recorder.start(configOf({ recordCanvas: value, canvasFps: value, canvasQuality: value }));
		expect(rrweb.record).toHaveBeenCalledTimes(1);
		const options = rrweb.options as Record<string, any>;
		expect(options).not.toHaveProperty("recordCanvas");
		expect(options.sampling?.canvas).toBeUndefined();
		expect(options).not.toHaveProperty("dataURLOptions");
		expect(options).not.toHaveProperty("canvasFps");
		expect(options).not.toHaveProperty("canvasQuality");
	});
});
