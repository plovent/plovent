import type { exceptionProcessor } from "@plovent/error-tracking";

/**
 * Error tracking with each project's exceptions counted into Workers
 * Analytics Engine, where `ERROR_COUNTS` is bound (the urgent errors path's
 * step 13): a data point a call, its project the index and blob, its
 * exceptions taken the double. What a Cloudflare Monitor can alert on should
 * Plovent's own path stall, as it reads Cloudflare's store, not Plovent's.
 * A write that fails is passed over: it never holds ingest.
 */
export function countedExceptions(
	processor: ReturnType<typeof exceptionProcessor>,
	counts: AnalyticsEngineDataset | undefined,
): ReturnType<typeof exceptionProcessor> {
	if (!counts) return processor;
	return {
		...processor,
		async process(project, events, context) {
			const outcomes = await processor.process(project, events, context);
			const taken = outcomes.filter((one) => one.kind !== "dropped").length;
			if (taken > 0) {
				try {
					counts.writeDataPoint({ indexes: [project], blobs: [project], doubles: [taken] });
				} catch (error) {
					console.error("error counts not written", error);
				}
			}
			return outcomes;
		},
	};
}
