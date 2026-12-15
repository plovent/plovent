/**
 * Live alerts' counts held to the events table, hour by hour (API.md §5.29,
 * "Live alerts"), as error tracking's are (`issuereconcile.ts`). Each live
 * alert counts the events it matched in each hour they arrived in, and
 * keeps two days of it; once an hour has settled, past the table's commits,
 * the table's own count of the alert's event, its filters applied, that
 * arrived in it, each once, is read, and both are kept, a week. The
 * difference is the alert's honesty about being live: more counted than
 * stored, events lost after matching; more stored than counted, a batch the
 * alert never heard, or filters the edge and the table read apart. A notice
 * is never taken back for it.
 */

import { ApiError } from "./errors.ts";
import type { LibraryClient, LiveFilters } from "@plovent/library";
import { LiveArrivalsUncountable } from "@plovent/query";

/** One alert's hour: its event and filters, counted in the table. */
export type CountArrivals = (target: { event: string; filters: LiveFilters }) => Promise<number>;

export interface LiveReconciled {
	hour: number;
	/** Alerts held to the table that hour. */
	alerts: number;
	/** Those whose counts differed. */
	drifted: number;
	/** Those whose filters the table could not count, each with why. */
	unread: number;
}

/** Why the table could not count an alert's filters, where that is for good; null for a failure to throw. */
function unreadable(error: unknown): string | null {
	if (error instanceof LiveArrivalsUncountable) return error.message;
	if (
		error instanceof ApiError &&
		error.status >= 400 &&
		error.status < 500 &&
		error.status !== 429
	)
		return error.body.detail;
	return null;
}

/**
 * An hour's live counts held to the table's, and each alert's kept. The
 * alerts are read one after another, as each is one read of the hour's
 * events; an engine's failure fails the hour, which is not tried again.
 */
export async function reconcileLiveHour(
	library: LibraryClient,
	count: CountArrivals,
	hour: number,
	now: number,
): Promise<LiveReconciled> {
	const targets = await library.liveHourTargets(hour);
	if (targets.length === 0) return { hour, alerts: 0, drifted: 0, unread: 0 };
	const checked: Array<{
		alert_id: string;
		live: number;
		stored: number | null;
		error: string | null;
	}> = [];
	for (const target of targets) {
		try {
			const stored = await count({ event: target.event, filters: target.filters });
			checked.push({ alert_id: target.id, live: target.live, stored, error: null });
		} catch (error) {
			const why = unreadable(error);
			if (why === null) throw error;
			checked.push({ alert_id: target.id, live: target.live, stored: null, error: why });
		}
	}
	await library.recordLiveDrift(hour, checked, now);
	return {
		hour,
		alerts: checked.length,
		drifted: checked.filter((one) => one.stored !== null && one.stored !== one.live).length,
		unread: checked.filter((one) => one.stored === null).length,
	};
}
