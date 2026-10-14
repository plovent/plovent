/** A flag as the API answers with it (FLAGS.md §5). */

import type { StoredFlag } from "@plovent/flags";
import { iso } from "./time.ts";

export function flagJson(flag: StoredFlag) {
	return {
		id: flag.id,
		key: flag.key,
		name: flag.name,
		active: flag.active,
		filters: flag.filters,
		version: flag.version,
		evaluation_runtime: flag.evaluation_runtime,
		evaluation_contexts: flag.evaluation_contexts,
		created_at: iso(flag.created_at),
		updated_at: iso(flag.updated_at),
		created_by: flag.created_by,
	};
}
