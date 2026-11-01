/**
 * A run's config from what was asked: its gaps filled in, its connections
 * held to `MAX_OPEN`, and, unless `workersPerRegion` is given, its load
 * objects counted from its rate (`plan.ts`).
 */

import { MAX_OPEN } from "./driver.ts";
import { DEFAULT_STAGES } from "./pacing.ts";
import { planLoad } from "./plan.ts";
import { SUITE_SCENARIOS } from "./scenarios.ts";
import type { RunConfig } from "./summary.ts";

export const ALL_ARMS = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
export const DEFAULT_REGIONS = ["wnam", "enam", "weur", "apac"];

/** A run's config, its gaps filled in: its load objects counted from its rate unless given. */
export function runConfigOf(
	given: Partial<RunConfig> &
		Pick<RunConfig, "target" | "token"> & {
			assumedLatencyMs?: number;
			maxObjects?: number;
			latencyByScenario?: Record<string, number>;
		},
): RunConfig {
	const run = given.run ?? `lab-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}`;
	if (!/^[a-z0-9-]{1,40}$/.test(run))
		throw new Error("a run's name is lowercase letters, digits and -");
	const scenarios = given.scenarios ?? [...SUITE_SCENARIOS];
	const stages = given.stages ?? DEFAULT_STAGES;
	const regions = given.regions ?? DEFAULT_REGIONS;
	const plan =
		given.workersPerRegion === undefined
			? planLoad({
					scenarios,
					stages,
					regions,
					arms: (given.arms ?? ALL_ARMS).length,
					eventsPerCell: given.eventsPerCell ?? 1_000_000,
					...(given.assumedLatencyMs ? { assumedLatencyMs: given.assumedLatencyMs } : {}),
					...(given.maxObjects ? { maxObjects: given.maxObjects } : {}),
					...(given.latencyByScenario ? { latencyByScenario: given.latencyByScenario } : {}),
				})
			: undefined;
	return {
		run,
		target: given.target,
		token: given.token,
		arms: given.arms ?? ALL_ARMS,
		scenarios,
		eventsPerCell: given.eventsPerCell ?? 1_000_000,
		stages,
		regions,
		workersPerRegion: given.workersPerRegion ?? plan?.perRegion ?? 1,
		concurrency: Math.min(given.concurrency ?? MAX_OPEN, MAX_OPEN),
		seed: given.seed ?? 20_261_029,
		...(plan ? { plan } : {}),
	};
}
