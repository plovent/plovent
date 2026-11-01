/**
 * Checking the rollup and the 15-minute counts again where the daily job
 * dropped events stored twice.
 *
 * Both were made from a copy when it arrived, and reconciliation and the
 * counts' ledger checked them against an events table that still held it, so
 * they agreed. Once `scripts/dedupe_events.py` drops the copy, they hold one
 * event more than the events table, and nothing would look at those hours
 * again. So the job reports the hours of arrival it took copies from, and
 * this has both checked again from there: the counts' hours marked unchecked,
 * and reconciliation rewound to the first of them. What now disagrees is
 * mended as any disagreement is, the rollup by a row of negative events; until
 * then neither answers for those hours, and questions read the events.
 *
 * `POST /_plovent/copies` with `{"hours": [<epoch ms of each hour>]}`, under
 * the daily job's `ERASURE_TOKEN`: the job's one secret, as it is for its
 * erasures. Without the token or the rollup's object, the path is 404.
 */

import { authorized } from "@plovent/query";
import type { CountsStore } from "./counts.ts";
import type { ReconcileStore } from "./reconcile.ts";

export const COPIES_PATHS: ReadonlySet<string> = new Set(["/_plovent/copies", "/_plovent/copies/"]);

const HOUR_MS = 3_600_000;

/** The most hours one report holds: the job looks a week back, and this is a month. */
const MAX_HOURS = 31 * 24;

export interface CopiesOptions {
	/** `ERASURE_TOKEN`. Unset, the path does not exist. */
	token?: string;
	/** The rollup's object, which keeps both ledgers. */
	store?: Pick<ReconcileStore, "rewindReconciliation"> & Pick<CountsStore, "markCountsDirty">;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** Handles the daily job's report of the hours it took copies from, or returns null for any other path. */
export async function handleCopies(
	request: Request,
	options: CopiesOptions,
): Promise<Response | null> {
	if (!COPIES_PATHS.has(new URL(request.url).pathname)) return null;
	const { token, store } = options;
	if (!token || !store) return new Response("Not found", { status: 404 });
	if (!authorized(request, token)) return json({ error: "unauthorized" }, 401);
	if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: "body is not JSON" }, 400);
	}
	const hours = (body as { hours?: unknown } | null)?.hours;
	if (
		!Array.isArray(hours) ||
		hours.length === 0 ||
		hours.length > MAX_HOURS ||
		!hours.every((hour) => Number.isSafeInteger(hour) && hour >= 0 && hour % HOUR_MS === 0)
	) {
		return json(
			{
				error: `\`hours\` must be 1 to ${MAX_HOURS} hours, each the epoch milliseconds of its start`,
			},
			400,
		);
	}
	const each = [...new Set(hours as number[])].sort((a, b) => a - b);
	await store.markCountsDirty(each);
	await store.rewindReconciliation(each[0] as number);
	return json({ hours: each.length, rewound_to: new Date(each[0] as number).toISOString() });
}
