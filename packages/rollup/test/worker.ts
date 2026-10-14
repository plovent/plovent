// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// RollupDO. The real entrypoint is apps/edge-self.
import type { QueryEngine } from "@plovent/query";
import { RollupDO } from "../src/do.ts";

export { RollupDO };

/** When the walking object's events began: its walk starts here. */
export const WALK_START = Date.parse("2026-09-01T00:00:00Z");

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
		return new Response("plovent rollup test worker", { status: 200 });
	},
};
