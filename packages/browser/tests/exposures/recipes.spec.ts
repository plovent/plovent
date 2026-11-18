/*
 * The exposure recipes, each a module of its own: what each tool is handed
 * for one exposure, as its own documentation names it, through the page's
 * global or an instance given; a tool whose script has not made its
 * instance yet is waited for, ten seconds at most.
 */

import { adobe } from "../../src/exposures/adobe.ts";
import { amplitude } from "../../src/exposures/amplitude.ts";
import { ga4 } from "../../src/exposures/ga4.ts";
import { gtm } from "../../src/exposures/gtm.ts";
import { heap } from "../../src/exposures/heap.ts";
import type { Exposure, ExposureDestination } from "../../src/exposures/index.ts";
import { segment } from "../../src/exposures/segment.ts";
import { statsig } from "../../src/exposures/statsig.ts";

const exposure: Exposure = {
	experiment: "checkout",
	variant: "test",
	experimentId: 41,
	cookieless: false,
};
const hear = (destination: ExposureDestination, shown: Exposure = exposure) =>
	destination.onExposure(shown.experiment, shown.variant, shown);

const globals = globalThis as unknown as Record<string, unknown>;
afterEach(() => {
	for (const name of [
		"dataLayer",
		"gtag",
		"analytics",
		"Statsig",
		"amplitude",
		"heap",
		"adobeDataLayer",
		"customLayer",
	])
		delete globals[name];
	vi.useRealTimers();
});

describe("Google Tag Manager", () => {
	it("pushes experiment_viewed to the data layer, made where the page has none", () => {
		hear(gtm());
		expect(globals.dataLayer).toEqual([
			{
				event: "experiment_viewed",
				experiment_id: "checkout",
				variant_id: "test",
				exp_variant_string: "PLOVENT-checkout-test",
			},
		]);
		const layer: unknown[] = [{ already: true }];
		globals.customLayer = layer;
		const named = gtm({ dataLayer: "customLayer", event: "ab_exposure", consent: "any" });
		hear(named);
		expect(layer.at(-1)).toMatchObject({ event: "ab_exposure" });
		expect(named).toMatchObject({ name: "gtm", consent: "any" });
	});
});

describe("GA4", () => {
	it("sends experience_impression with exp_variant_string through gtag", () => {
		const gtag = vi.fn();
		globals.gtag = gtag;
		hear(ga4());
		hear(ga4({ prefix: "ACME", sendTo: "G-XYZ" }));
		expect(gtag.mock.calls).toEqual([
			["event", "experience_impression", { exp_variant_string: "PLOVENT-checkout-test" }],
			[
				"event",
				"experience_impression",
				{ exp_variant_string: "ACME-checkout-test", send_to: "G-XYZ" },
			],
		]);
	});

	it("queues the call as gtag's own snippet does where the page has no gtag yet: an arguments object", () => {
		hear(ga4());
		const queued = (globals.dataLayer as unknown[])[0] as IArguments;
		expect(Object.prototype.toString.call(queued)).toBe("[object Arguments]");
		expect([...queued]).toEqual([
			"event",
			"experience_impression",
			{ exp_variant_string: "PLOVENT-checkout-test" },
		]);
	});
});

describe("Segment", () => {
	it("tracks Experiment Viewed with the spec's four properties", () => {
		const track = vi.fn();
		globals.analytics = { track };
		hear(segment());
		expect(track).toHaveBeenCalledWith("Experiment Viewed", {
			experiment_id: "41",
			experiment_name: "checkout",
			variation_id: "test",
			variation_name: "test",
		});
		// An experiment with no id names its flag.
		const given = { track: vi.fn() };
		hear(segment({ analytics: given }), { ...exposure, experimentId: undefined });
		expect(given.track.mock.calls[0]?.[1]).toMatchObject({ experiment_id: "checkout" });
	});

	it("waits for analytics.js, ten seconds at most", () => {
		vi.useFakeTimers();
		hear(segment());
		const track = vi.fn();
		vi.advanceTimersByTime(1000);
		globals.analytics = { track };
		vi.advanceTimersByTime(250);
		expect(track).toHaveBeenCalledTimes(1);

		delete globals.analytics;
		hear(segment());
		vi.advanceTimersByTime(10_000);
		globals.analytics = { track };
		vi.advanceTimersByTime(10_000);
		expect(track).toHaveBeenCalledTimes(1);
	});
});

describe("Statsig", () => {
	it("logs a custom event through Statsig.instance(), or the client given", () => {
		const logEvent = vi.fn();
		globals.Statsig = { instance: () => ({ logEvent }) };
		hear(statsig());
		expect(logEvent).toHaveBeenCalledWith({
			eventName: "experiment_viewed",
			value: "checkout",
			metadata: { experiment: "checkout", variant: "test", experiment_id: "41" },
		});
		const client = { logEvent: vi.fn() };
		hear(statsig({ client, event: "plovent_exposure" }));
		expect(client.logEvent.mock.calls[0]?.[0]).toMatchObject({ eventName: "plovent_exposure" });
	});
});

describe("Amplitude", () => {
	it("tracks $exposure with flag_key, variant and experiment_key", () => {
		const track = vi.fn();
		globals.amplitude = { track };
		hear(amplitude());
		expect(track).toHaveBeenCalledWith("$exposure", {
			flag_key: "checkout",
			variant: "test",
			experiment_key: "41",
		});
		const client = { track: vi.fn() };
		hear(amplitude({ client }), { ...exposure, experimentId: undefined });
		expect(client.track).toHaveBeenCalledWith("$exposure", {
			flag_key: "checkout",
			variant: "test",
		});
	});
});

describe("Heap", () => {
	it("tracks Experiment Viewed as Segment's spec names it", () => {
		const track = vi.fn();
		globals.heap = { track };
		hear(heap());
		expect(track).toHaveBeenCalledWith("Experiment Viewed", {
			experiment_id: "41",
			experiment_name: "checkout",
			variation_id: "test",
			variation_name: "test",
		});
	});
});

describe("Adobe", () => {
	it("pushes experiment-viewed to the Adobe Client Data Layer", () => {
		hear(adobe());
		expect(globals.adobeDataLayer).toEqual([
			{
				event: "experiment-viewed",
				experiment: { id: "checkout", variant: "test", ploventId: 41 },
			},
		]);
	});
});

describe("every recipe", () => {
	it("is named for its tool, consent granted unless set", () => {
		const made = [gtm(), ga4(), segment(), statsig(), amplitude(), heap(), adobe()];
		expect(made.map((one) => one.name)).toEqual([
			"gtm",
			"ga4",
			"segment",
			"statsig",
			"amplitude",
			"heap",
			"adobe",
		]);
		expect(made.every((one) => one.consent === undefined)).toBe(true);
		expect(segment({ name: "segment-eu" }).name).toBe("segment-eu");
	});
});
