/**
 * When a project reaches its limits at the pace it's going: its month's
 * spend against its budget, and its day's events against its daily quota,
 * as `GET /v0`'s `ingest` counts them (API.md §3.10). Each is a straight
 * line through what's been counted so far, as the deployment's own
 * `projected` is; spend that comes in bursts reaches it sooner or later.
 */

const DAY_MS = 86_400_000;

/** The first instant of `now`'s UTC month, and of the next. */
function monthOf(now: number) {
	const date = new Date(now);
	const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
	const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
	return { start, end };
}

/**
 * When the month's spend reaches `budget` at its pace so far: `reached`
 * where it has, the instant where it will this month, `not-this-month`
 * where its pace keeps under, and null where there's no pace to go by yet
 * (nothing spent, or less than an hour of the month gone).
 */
export function budgetReached(
	spent: number,
	budget: number,
	now: number,
): { kind: "reached" } | { kind: "on"; at: number } | { kind: "not-this-month" } | null {
	if (spent >= budget) return { kind: "reached" };
	const { start, end } = monthOf(now);
	const elapsed = now - start;
	if (spent <= 0 || elapsed < DAY_MS / 24) return null;
	const at = start + (budget / spent) * elapsed;
	return at < end ? { kind: "on", at } : { kind: "not-this-month" };
}

/**
 * When today's events reach `quota` at the day's pace so far: as
 * `budgetReached`, by the UTC day, which the quota is counted in.
 */
export function quotaReached(
	events: number,
	quota: number,
	now: number,
): { kind: "reached" } | { kind: "on"; at: number } | { kind: "not-today" } | null {
	if (events >= quota) return { kind: "reached" };
	const start = Math.floor(now / DAY_MS) * DAY_MS;
	const elapsed = now - start;
	if (events <= 0 || elapsed < DAY_MS / 48) return null;
	const at = start + (quota / events) * elapsed;
	return at < start + DAY_MS ? { kind: "on", at } : { kind: "not-today" };
}

/** What share of the month has gone, 0 to 1: what the spend bar's mark shows. */
export function monthGone(now: number): number {
	const { start, end } = monthOf(now);
	return (now - start) / (end - start);
}
