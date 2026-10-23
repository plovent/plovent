/**
 * Each exception names the Ray ID of the request that served the page
 * (`$cf_ray`), read from the document's `Server-Timing` as `@plovent/worker`
 * writes it (`cf-ray;desc="…"`), so Plovent's issue links to what Cloudflare
 * kept of that request.
 */

import { createProcessing } from "../../src/errors/processing.ts";

const RAY = "8d3f2c1b7a9e1234-LHR";

/** The page's navigation timing, with the `Server-Timing` it was served with. */
const servedWith = (...serverTiming: Array<{ name: string; description: string }>) =>
	vi
		.spyOn(performance, "getEntriesByType")
		.mockImplementation((type: string) =>
			type === "navigation" ? ([{ serverTiming }] as unknown as PerformanceEntryList) : [],
		);

function processing() {
	const sent: Array<Record<string, unknown>> = [];
	const created = createProcessing({
		capture: (properties) => {
			sent.push(properties);
			return true;
		},
		suppressionRules: () => [],
		captureExtensionExceptions: () => false,
		logger: () => undefined,
		rateLimiterBucketSize: 10,
		rateLimiterRefillRate: 1,
		refillIntervalMs: 10_000,
	});
	return { created, sent };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("an exception's Ray ID", () => {
	it("is the page's, on every exception: caught, autocaptured and sent as built", () => {
		servedWith({ name: "db", description: "" }, { name: "cf-ray", description: RAY });
		const { created, sent } = processing();
		created.captured(new Error("handled"), {}, { plan: "pro" });
		created.autocaptured(new Error("uncaught"), {});
		created.send({ $exception_list: [{ type: "Error", value: "built" }] });
		created.stop();
		expect(sent.map((properties) => properties.$cf_ray)).toEqual([RAY, RAY, RAY]);
		expect(sent[0]).toMatchObject({ plan: "pro" });
	});

	it("is the caller's where it names one", () => {
		servedWith({ name: "cf-ray", description: RAY });
		const { created, sent } = processing();
		created.captured(new Error("from a request"), {}, { $cf_ray: "8d3f2c1b7a9e5678-AMS" });
		created.stop();
		expect(sent[0]?.$cf_ray).toBe("8d3f2c1b7a9e5678-AMS");
	});

	it("is none where the page was served without one, or with one that is not one", () => {
		servedWith({ name: "cf-ray", description: 'x";evil' });
		const { created, sent } = processing();
		created.captured(new Error("no ray"), {}, undefined);
		vi.restoreAllMocks();
		created.captured(new Error("no timing at all"), {}, undefined);
		created.stop();
		expect(sent.map((properties) => "$cf_ray" in properties)).toEqual([false, false]);
	});
});
