// @vitest-environment jsdom

/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/heatmaps.test.ts.
 *
 * Changed for plovent: the collector (src/heatmaps/collector.ts) reads its
 * settings and captures through a host, which here stands in for posthog-js's
 * instance, with the same `sanitize_properties` the upstream test gives its
 * instance, so the pages' URLs read `http://replaced/`. The buffer is flushed
 * on `pagehide`, not `beforeunload`. Whether heatmaps are on is the
 * extension's to decide (src/heatmaps/index.ts); its cases, upstream's
 * `isEnabled()` and `onRemoteConfig` ones among them, are in
 * ./extension.spec.ts, without posthog-js's deprecated `enable_heatmaps`.
 */

import { DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS } from "../../src/dom/autocapture-utils.ts";
import { HeatmapCollector, type HeatmapsHost } from "../../src/heatmaps/collector.ts";

vi.useFakeTimers();

type Captured = { event: string; properties: Record<string, any> };

/** posthog-js's instance, as far as the collector reads one, and its `sanitize_properties`. */
function hostWith(
	config: Partial<HeatmapsHost["config"]> & Record<string, unknown>,
	beforeSend: (captured: Captured) => void,
	sanitize = true,
) {
	const settings: Record<string, unknown> = { capture_heatmaps: true, rageclick: true, ...config };
	const host: HeatmapsHost = {
		get config() {
			return settings as unknown as HeatmapsHost["config"];
		},
		isEnabled: () => settings.capture_heatmaps !== false,
		capture: (event, properties) => {
			const props = { ...properties };
			if (sanitize) {
				const sanitizeUrl = (url: string) => url.replace(/https?:\/\/[^/]+/g, "http://replaced");
				if (props.$heatmap_data && typeof props.$heatmap_data === "object") {
					props.$heatmap_data = Object.entries(props.$heatmap_data).reduce<Record<string, unknown>>(
						(acc, [url, data]) => {
							acc[sanitizeUrl(url)] = data;
							return acc;
						},
						{},
					);
				}
			}
			beforeSend({ event, properties: props });
		},
	};
	return { host, settings };
}

describe("heatmaps", () => {
	let heatmaps: HeatmapCollector;
	let settings: Record<string, unknown>;
	let beforeSendMock = vi.fn().mockImplementation((e) => e);

	const createMockMouseEvent = (props: Partial<MouseEvent> = {}) =>
		({
			target: document.body,
			clientX: 10,
			clientY: 20,
			...props,
		}) as unknown as MouseEvent;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		beforeSendMock = beforeSendMock.mockClear();

		const made = hostWith({}, beforeSendMock);
		settings = made.settings;
		heatmaps = new HeatmapCollector(made.host);

		// make sure we start fresh
		heatmaps.startIfEnabled();
	});

	afterEach(() => {
		heatmaps.stop();
		window.history.replaceState(null, "", "/");
		vi.clearAllTimers();
		vi.restoreAllMocks();
	});

	it("starts with an empty buffer", () => {
		// upstream asserts this in its beforeEach, which the lint here keeps to tests
		expect(heatmaps.getAndClearBuffer()).toBeUndefined();
	});

	it("should send generated heatmap data", async () => {
		heatmaps["_onClick"](createMockMouseEvent());

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(beforeSendMock.mock.lastCall![0]).toMatchObject({
			event: "$$heatmap",
			properties: {
				$heatmap_data: {
					"http://replaced/": [
						{
							target_fixed: false,
							type: "click",
							x: 10,
							y: 20,
						},
					],
				},
			},
		});
	});

	it("should flush as the page goes away", async () => {
		heatmaps["_onClick"](createMockMouseEvent());

		window.dispatchEvent(new Event("pagehide"));

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(beforeSendMock.mock.lastCall![0]).toMatchObject({
			event: "$$heatmap",
			properties: {
				$heatmap_data: {
					"http://replaced/": [
						{
							target_fixed: false,
							type: "click",
							x: 10,
							y: 20,
						},
					],
				},
			},
		});
	});

	it("requires interval to pass before sending data", async () => {
		heatmaps["_onClick"](createMockMouseEvent());

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds - 1);

		expect(beforeSendMock).toBeCalledTimes(0);
		expect(heatmaps.getAndClearBuffer()).toBeDefined();
	});

	it("does not crash when getComputedStyle throws for a cross-realm element", async () => {
		vi.spyOn(window, "getComputedStyle").mockImplementation(() => {
			throw new TypeError(
				"Argument 1 ('element') to Window.getComputedStyle must be an instance of Element",
			);
		});

		const el = document.createElement("div");
		document.body.appendChild(el);

		expect(() => heatmaps["_onClick"](createMockMouseEvent({ target: el }))).not.toThrow();

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(
			beforeSendMock.mock.lastCall![0].properties.$heatmap_data["http://replaced/"][0].target_fixed,
		).toBe(false);
	});

	it("does not crash on mousemove when getComputedStyle throws for a cross-realm element", async () => {
		vi.spyOn(window, "getComputedStyle").mockImplementation(() => {
			throw new TypeError(
				"Argument 1 ('element') to Window.getComputedStyle must be an instance of Element",
			);
		});

		const el = document.createElement("div");
		document.body.appendChild(el);

		heatmaps["_onMouseMove"](createMockMouseEvent({ target: el }));

		expect(() => vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1)).not.toThrow();

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(
			beforeSendMock.mock.lastCall![0].properties.$heatmap_data["http://replaced/"][0],
		).toMatchObject({
			type: "mousemove",
			target_fixed: false,
		});
	});

	it("should handle empty mouse moves", async () => {
		heatmaps["_onMouseMove"](new Event("mousemove"));

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(0);
	});

	it("should send rageclick events in the same area", async () => {
		heatmaps["_onClick"](createMockMouseEvent());
		heatmaps["_onClick"](createMockMouseEvent());
		heatmaps["_onClick"](createMockMouseEvent());

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(beforeSendMock.mock.lastCall![0].event).toEqual("$$heatmap");
		const heatmapData = beforeSendMock.mock.lastCall![0].properties.$heatmap_data;
		expect(heatmapData).toBeDefined();
		expect(heatmapData["http://replaced/"]).toHaveLength(4);
		expect(heatmapData["http://replaced/"].map((x: { type: string }) => x.type)).toEqual([
			"click",
			"click",
			"rageclick",
			"click",
		]);
	});

	it("should downgrade rageclick to click for suppressed targets", async () => {
		heatmaps.stop();
		const made = hostWith(
			{ rageclick: { contentIgnorelist: DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS } },
			beforeSendMock,
		);
		heatmaps = new HeatmapCollector(made.host);
		heatmaps.startIfEnabled();

		const stepperButton = document.createElement("button");
		stepperButton.textContent = "+";

		heatmaps["_onClick"](createMockMouseEvent({ target: stepperButton }));
		heatmaps["_onClick"](createMockMouseEvent({ target: stepperButton }));
		heatmaps["_onClick"](createMockMouseEvent({ target: stepperButton }));

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
		const heatmapData = beforeSendMock.mock.lastCall![0].properties.$heatmap_data;
		expect(heatmapData).toBeDefined();
		expect(heatmapData["http://replaced/"]).toHaveLength(3);
		expect(heatmapData["http://replaced/"].map((x: { type: string }) => x.type)).toEqual([
			"click",
			"click",
			"click",
		]);
	});

	it("should clear the buffer after each call", async () => {
		heatmaps["_onClick"](createMockMouseEvent());
		heatmaps["_onClick"](createMockMouseEvent());

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
		expect(beforeSendMock.mock.lastCall![0].event).toEqual("$$heatmap");
		expect(beforeSendMock.mock.lastCall![0].properties.$heatmap_data).toBeDefined();
		expect(
			beforeSendMock.mock.lastCall![0].properties.$heatmap_data["http://replaced/"],
		).toHaveLength(2);

		expect(heatmaps["_buffer"]).toEqual(undefined);

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock).toBeCalledTimes(1);
	});

	it("should ignore clicks if they come from the toolbar", async () => {
		const testElementToolbar = document.createElement("div");
		testElementToolbar.id = "__POSTHOG_TOOLBAR__";

		heatmaps["_onClick"](
			createMockMouseEvent({
				target: testElementToolbar,
			}),
		);
		expect(heatmaps.getAndClearBuffer()).toEqual(undefined);

		const testElementClosest = document.createElement("div");
		testElementToolbar.className = "toolbar-global-fade-container";
		testElementToolbar.appendChild(testElementClosest);

		heatmaps["_onClick"](
			createMockMouseEvent({
				target: testElementClosest,
			}),
		);
		expect(heatmaps.getAndClearBuffer()).toEqual(undefined);

		heatmaps["_onClick"](
			createMockMouseEvent({
				target: document.body,
			}),
		);
		expect(heatmaps.getAndClearBuffer()).not.toEqual(undefined);
		expect(beforeSendMock.mock.calls).toEqual([]);
	});

	it("should ignore an empty buffer", async () => {
		expect(beforeSendMock.mock.calls).toEqual([]);

		expect(heatmaps["_buffer"]).toEqual(undefined);

		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);

		expect(beforeSendMock.mock.calls).toEqual([]);
	});

	it("takes a flush interval of its own", () => {
		settings.capture_heatmaps = { flush_interval_milliseconds: 1234 };
		expect(heatmaps.flushIntervalMilliseconds).toBe(1234);
	});

	it("plots dead clicks from the page's detector, as deadclick points", async () => {
		// the detector is imported as heatmaps start, and is the page's one, shared with dead clicks
		await vi.waitFor(() => expect(heatmaps["_deadClicks"]).toBeDefined());
		const { sharedDeadClicksDetectorOf } = await import("../../src/dead-clicks/detector.ts");
		const detector = sharedDeadClicksDetectorOf(document) as unknown as {
			_config: { capture_dead_swipes: boolean };
			_onCapture: (click: unknown, properties: Record<string, unknown>) => void;
		};
		// heatmaps take the points and never the swipes
		expect(detector._config.capture_dead_swipes).toBe(false);
		detector._onCapture(
			{
				originalEvent: createMockMouseEvent(),
				node: document.body,
				timestamp: Date.now(),
			},
			{},
		);
		expect(heatmaps.getAndClearBuffer()).toEqual({
			[window.location.href]: [{ x: 10, y: 20, target_fixed: false, type: "deadclick" }],
		});
	});

	it("stops listening, and keeps nothing, once stopped", () => {
		heatmaps["_onClick"](createMockMouseEvent());
		heatmaps.stop();
		expect(heatmaps.getAndClearBuffer()).toBeUndefined();
		document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 1, clientY: 2 }));
		vi.advanceTimersByTime(heatmaps.flushIntervalMilliseconds + 1);
		expect(beforeSendMock).not.toHaveBeenCalled();
	});

	describe.each([
		[false, undefined, "/?gclid=12345&other=true"],
		[true, undefined, "/?gclid=<masked>&other=true"],
		[true, ["other"], "/?gclid=<masked>&other=<masked>"],
	])(
		"the behaviour when mask_personal_data_properties is %s and custom_personal_data_properties is %s",
		(
			maskPersonalDataProperties: boolean,
			customPersonalDataProperties: undefined | string[],
			maskedPath: string,
		) => {
			let masking: HeatmapCollector;
			beforeEach(async () => {
				beforeSendMock = beforeSendMock.mockClear();

				const made = hostWith(
					{
						mask_personal_data_properties: maskPersonalDataProperties,
						custom_personal_data_properties: customPersonalDataProperties,
					},
					beforeSendMock,
					false,
				);
				masking = new HeatmapCollector(made.host);

				window.history.replaceState(null, "", "/?gclid=12345&other=true");

				masking.startIfEnabled();
				masking["_onClick"](createMockMouseEvent());

				vi.advanceTimersByTime(masking.flushIntervalMilliseconds + 1);
			});

			afterEach(() => {
				masking.stop();
			});

			it("masks properties accordingly", async () => {
				const heatmapData = beforeSendMock.mock.lastCall![0].properties.$heatmap_data;
				expect(heatmapData).toEqual({
					[`${window.location.origin}${maskedPath}`]: [
						{ x: 10, y: 20, target_fixed: false, type: "click" },
					],
				});
			});
		},
	);
});
