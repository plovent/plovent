/**
 * The rollup's one object, by its name, apart from its code (do.ts) and the
 * cron's (scheduled.ts): what calls it, capture's queue among them, needs no
 * more than this to reach it.
 */

import type { RollupDO } from "./do.ts";

/** The one object. There is a single rollup for the whole deployment. */
export const ROLLUP_CURSOR_NAME = "cursor";

/** The findings, as the query route asks for them. */
export function reconcileStore(env: { ROLLUP_CURSOR: DurableObjectNamespace<RollupDO> }) {
	return env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
}
