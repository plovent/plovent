// @vitest-environment jsdom

/*
 * One dead-click detector a page: dead clicks' events and heatmaps' points
 * come from the same detector, one mutation observer and one set of
 * listeners, which starts with the first subscriber and stops with the last.
 * plovent's change; posthog-js starts one for each.
 */

import type { DeadClickCandidate } from "../../src/dom/types.ts";
import {
	sharedDeadClicksDetectorOf,
	shareDeadClicksDetector,
} from "../../src/dead-clicks/detector.ts";
import { deadClicks } from "../../src/dead-clicks/index.ts";
import { heatmaps } from "../../src/heatmaps/index.ts";
import { createTestClient } from "../support/test-client.ts";

type Running = {
	_config: { capture_dead_swipes: boolean; mutation_threshold_ms: number };
	_onCapture: (click: DeadClickCandidate, properties: Record<string, unknown>) => void;
};

const click = (): DeadClickCandidate =>
	({
		node: document.body,
		originalEvent: new MouseEvent("click", { clientX: 10, clientY: 20 }),
		timestamp: Date.now(),
	}) as unknown as DeadClickCandidate;

describe("the page's dead-click detector", () => {
	afterEach(() => {
		document.body.innerHTML = "";
	});

	it("is one for every subscriber, and stops with the last", () => {
		const first = shareDeadClicksDetector(document, { swipes: false, onDeadClick: () => {} });
		const running = sharedDeadClicksDetectorOf(document);
		expect(running).toBeDefined();
		const second = shareDeadClicksDetector(document, { swipes: false, onDeadClick: () => {} });
		expect(sharedDeadClicksDetectorOf(document)).toBe(running);
		first.dispose();
		expect(sharedDeadClicksDetectorOf(document)).toBe(running);
		second.dispose();
		expect(sharedDeadClicksDetectorOf(document)).toBeUndefined();
	});

	it("runs with dead clicks' thresholds and swipes, which heatmaps follow", () => {
		const points = shareDeadClicksDetector(document, { swipes: false, onDeadClick: () => {} });
		const plain = sharedDeadClicksDetectorOf(document) as unknown as Running;
		expect(plain._config.capture_dead_swipes).toBe(false);
		expect(plain._config.mutation_threshold_ms).toBe(2500);

		const events = shareDeadClicksDetector(document, {
			swipes: true,
			config: { mutation_threshold_ms: 1000 },
			onDeadClick: () => {},
		});
		const tuned = sharedDeadClicksDetectorOf(document) as unknown as Running;
		expect(tuned._config.mutation_threshold_ms).toBe(1000);
		expect(tuned._config.capture_dead_swipes).toBe(true);
		events.dispose();
		points.dispose();
	});

	it("hands a dead click to every subscriber, and a swipe only to those that take swipes", () => {
		const clicks: string[] = [];
		const a = shareDeadClicksDetector(document, {
			swipes: false,
			onDeadClick: () => clicks.push("points"),
		});
		const b = shareDeadClicksDetector(document, {
			swipes: true,
			onDeadClick: () => clicks.push("events"),
		});
		const running = sharedDeadClicksDetectorOf(document) as unknown as Running;
		running._onCapture(click(), {});
		expect(clicks.sort()).toEqual(["events", "points"]);

		clicks.length = 0;
		running._onCapture(
			{ ...click(), type: "swipe", swipeDirection: "left" } as DeadClickCandidate,
			{},
		);
		a.dispose();
		b.dispose();
		expect(clicks).toEqual(["events"]);
	});

	it("serves dead clicks' events and heatmaps' points from one detector", async () => {
		const client = createTestClient();
		const points = heatmaps({ enabled: true });
		const events = deadClicks({ enabled: true });
		await points.setup(client);
		await events.setup(client);
		await points.ready();
		await events.ready();
		// heatmaps import their share of the detector as they start, without waiting on it
		await new Promise((resolve) => setTimeout(resolve, 20));
		const running = sharedDeadClicksDetectorOf(document) as unknown as Running;

		running._onCapture(click(), { $dead_click_scroll_timeout: false });
		expect(client.capturedEvents.map((event) => event.event)).toContain("$dead_click");

		events.dispose?.();
		// heatmaps keep the detector
		expect(sharedDeadClicksDetectorOf(document)).toBeDefined();
		points.dispose?.();
		expect(sharedDeadClicksDetectorOf(document)).toBeUndefined();
	});
});
