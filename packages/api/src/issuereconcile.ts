/**
 * Error tracking's live counts held to the events table, hour by hour (the
 * urgent errors path's step 11, API.md §5.22). Each issue's shards count the
 * exceptions they link in each hour, by when they linked them, and keep two
 * days of it; once an hour has settled, past the table's commits, the
 * table's own count of the exceptions that arrived in it (`__ingest_ts`),
 * each once, is read, and where the two differ for an issue the drift is
 * kept, a week: more linked than stored, events lost after linking or too
 * big to store; more stored than linked, a link that failed and stored them
 * as sent. A notice is never taken back for it.
 */

import { type Drift, hourStart, type IssueStore } from "@plovent/error-tracking";
import {
	type BuildOptions,
	issueArrivalsQuery,
	type QueryEngine,
	readIssueArrivals,
} from "@plovent/query";

/** How far behind now the hour reconciled ends: the table's commits, with an hour to spare. */
export const RECONCILE_SETTLE_MS = 3_600_000;

/** The latest hour settled at `now`: its start, epoch ms. */
export const settledHour = (now: number) => hourStart(now - RECONCILE_SETTLE_MS) - 3_600_000;

export interface Reconciled {
	hour: number;
	/** False for an hour before the shards counted hours: nothing read or kept. */
	held: boolean;
	/** Issues either side counted that hour. */
	issues: number;
	drift: Drift[];
}

/** An hour's live counts held to the table's, and its drift kept. */
export async function reconcileIssueHour(
	store: IssueStore,
	engine: QueryEngine,
	build: BuildOptions,
	hour: number,
	now: number,
): Promise<Reconciled> {
	if (hour < (await store.reconcileFrom(now))) return { hour, held: false, issues: 0, drift: [] };
	const [answer, linked] = await Promise.all([
		engine.run(issueArrivalsQuery(new Date(hour), build)),
		store.issueHour(hour),
	]);
	const stored = readIssueArrivals(answer.rows);
	const issues = new Set([...Object.keys(linked), ...stored.keys()]);
	const drift: Drift[] = [];
	for (const issue_id of [...issues].sort()) {
		const one = { linked: linked[issue_id] ?? 0, stored: stored.get(issue_id) ?? 0 };
		if (one.linked !== one.stored) drift.push({ hour, issue_id, ...one });
	}
	await store.recordDrift(hour, drift, now);
	return { hour, held: true, issues: issues.size, drift };
}
