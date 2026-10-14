/**
 * Whether an event passes a destination's filters, as PostHog decides
 * (`nodejs/src/cdp/utils/hog-function-filtering.ts` at `6e7cc9f`,
 * `filterFunctionInstrumented`): filters with nothing but bytecode pass
 * without running; event filters with no action filters must name the event
 * first; otherwise the compiled filters run, and pass only by returning
 * `true`.
 */

import { exec, HOG_EXTERNAL } from "@plovent/hog";
import type { FilterGlobals } from "./globals.ts";
import { sanitizeLogMessage } from "./logs.ts";
import type { AppMetric, HogFunctionFilters, LogEntry } from "./types.ts";

/** PostHog's default VM limit, which filters run under. */
const FILTER_TIMEOUT_MS = 5_000;

export interface FilterResult {
	match: boolean;
	error?: string;
	logs: LogEntry[];
	metrics: AppMetric[];
}

/** The pre-filter: event filters, and no action filters, that do not name the event. */
function preFilter(filters: HogFunctionFilters, globals: FilterGlobals): boolean {
	return (filters.events ?? []).some((event) => event.id === null || event.id === globals.event);
}

export function filterFunction(
	filters: HogFunctionFilters | null | undefined,
	globals: FilterGlobals,
	now: () => number = Date.now,
): FilterResult {
	const result: FilterResult = { match: false, logs: [], metrics: [] };
	try {
		const keys = Object.keys(filters ?? {}).filter((key) => key !== "bytecode_contract");
		if (filters && keys.length === 1 && "bytecode" in filters) {
			result.match = true;
			return result;
		}
		if (filters?.events?.length && !filters.actions?.length && !preFilter(filters, globals)) {
			result.metrics.push({ metric_kind: "other", metric_name: "filtered", count: 1 });
			return result;
		}
		if (!filters?.bytecode)
			throw new Error("Filters were not compiled correctly and so could not be executed");
		const outcome = exec(filters.bytecode, {
			globals,
			timeout: FILTER_TIMEOUT_MS,
			maxAsyncSteps: 0,
			external: HOG_EXTERNAL,
		});
		if (outcome.error) throw outcome.error;
		result.match = typeof outcome.result === "boolean" && outcome.result;
		if (!result.match)
			result.metrics.push({ metric_kind: "other", metric_name: "filtered", count: 1 });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result.metrics.push({ metric_kind: "other", metric_name: "filtering_failed", count: 1 });
		// Cut as every log line is (`sanitizeLogMessage`): PostHog writes this one whole.
		result.logs.push({
			level: "error",
			timestamp: now(),
			message: sanitizeLogMessage([`Error filtering event ${globals.uuid ?? ""}: ${message}`]),
		});
		result.error = message;
	}
	return result;
}
