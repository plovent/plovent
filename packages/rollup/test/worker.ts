// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// RollupDO. The real entrypoint is apps/edge-self.
import type { QueryEngine } from "@plovent/query";
import { RollupDO } from "../src/do.ts";

export { RollupDO };

/**
 * When the walking object's events began: its walk starts here, a week
 * before the run, on the hour. Inside one alarm's walk (60 days), so the
 * walk reaches now; a fixed date fell outside it once the calendar passed.
 */
export const WALK_START = Math.floor((Date.now() - 7 * 24 * 3_600_000) / 3_600_000) * 3_600_000;

/**
 * RollupDO with an engine to walk the late index over, where the test pool
 * has no R2 SQL: events from `WALK_START`, none of them late.
 */
export class WalkingRollupDO extends RollupDO {
	protected override lateEngine(): QueryEngine {
		return {
			run: async (plan) =>
				plan.sql.includes("min(ingested_at) AS first")
					? { rows: [{ first: new Date(WALK_START).toISOString() }] }
					: { rows: [] },
		};
	}
}

export default {
	fetch(): Response {
		return new Response("Plovent rollup test worker", { status: 200 });
	},
};
