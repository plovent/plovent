/**
 * A project's daily quota where nothing sets one, as its budget gives it
 * (API.md §3.10): what the usage objects hold ingest to, and what the API
 * holds an agent's budget to.
 */

import { USD_PER_MILLION_EVENTS } from "./event-cost.gen.ts";

/**
 * Events a project takes a UTC day at the least, unless it, or
 * `DAILY_EVENT_QUOTA`, says: a million, far above a small or medium site,
 * and what a project without a budget takes.
 */
export const DEFAULT_DAILY_EVENT_QUOTA = 1_000_000;

/** How many times its budget's daily share of events a project may take in a day. */
export const DAILY_SHARES = 3;

/**
 * The daily quota a budget gives, where nothing else says: `DAILY_SHARES`
 * times a thirtieth of the events the month's budget buys, at
 * `USD_PER_MILLION_EVENTS`, and never under `DEFAULT_DAILY_EVENT_QUOTA`, so
 * that a budget set low, by an agent or by mistake, never refuses a site's
 * real traffic: past the budget its visitors are sampled, not turned away.
 */
export function dailyQuotaFor(budget: number | null): number {
	if (budget === null || !(budget > 0)) return DEFAULT_DAILY_EVENT_QUOTA;
	const share = Math.round(((DAILY_SHARES * budget) / 30 / USD_PER_MILLION_EVENTS) * 1e6);
	return Math.max(DEFAULT_DAILY_EVENT_QUOTA, share);
}

/**
 * The budget whose quota is the floor, in US dollars: some $21. Below it the
 * quota holds at `DEFAULT_DAILY_EVENT_QUOTA` while sampling starts sooner,
 * so a limited credential's budget under it is a person's to approve.
 */
export const FLOOR_BUDGET =
	(DEFAULT_DAILY_EVENT_QUOTA * 30 * USD_PER_MILLION_EVENTS) / (DAILY_SHARES * 1e6);
