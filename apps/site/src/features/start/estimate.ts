/**
 * What a deployment would cost an account, from its sites' traffic: the
 * page views Cloudflare counted on each of its zones last week, made a
 * month's events, priced as the calculator prices them (prices.gen.ts,
 * from bench/src/month-model.ts). Shown before installing, so the bill is
 * no surprise; nothing here is a quote.
 */

import { STOPS } from "../../lib/prices.gen.ts";

/** A zone's traffic as Cloudflare counted it over `Traffic.days`. */
export interface SiteTraffic {
	zone: string;
	/** The zone's name, where Cloudflare said it; its tag otherwise. */
	name: string;
	pageViews: number;
	visits: number;
	/**
	 * Of `pageViews`, about how many verified bots asked for: AI and search
	 * crawlers and the like, which don't run the snippet and so send no
	 * events. Null where Cloudflare didn't say.
	 */
	botPageViews: number | null;
}

/** An account's sites, busiest first, over the days counted. */
export interface Traffic {
	days: number;
	sites: SiteTraffic[];
}

/**
 * Events a page view brings, at the two ends: 2, the page view and its
 * leave, as plovent-browser sends with nothing else on; 7.0, what the
 * ingest lab's browsing visitors sent a page, autocapture, heatmaps, web
 * vitals and exceptions on (packages/lab's browser-mix, counted over
 * 20,000 visits: 634,865 events for 90,768 page views).
 */
export const EVENTS_PER_PAGE_VIEW = { low: 2, high: 7 } as const;

const DAYS_A_MONTH = 30;

/** A month at some count of page views, priced. */
export interface Month {
	/** Page views a month, from the days counted. */
	pageViews: number;
	/** Events a month, at each end of `EVENTS_PER_PAGE_VIEW`. */
	events: { low: number; high: number };
	/**
	 * The deployment's month on Cloudflare: anonymous visitors, plovent-browser's
	 * default, with questions over 7-day windows at the low end, and 90-day
	 * ones at the high; no recordings.
	 */
	usd: { low: number; high: number };
	/** The same with every visitor identified, each a person kept a year. */
	identifiedUsd: { low: number; high: number };
}

export interface Estimate {
	/** Every page view Cloudflare counted, bots' included. */
	all: Month;
	/** Without verified bots' page views; null where Cloudflare didn't say which they were. */
	people: Month | null;
}

/** The account's month, or null where Cloudflare counted no page views. */
export function estimateOf(traffic: Traffic): Estimate | null {
	if (traffic.days <= 0) return null;
	const weekly = traffic.sites.reduce((sum, site) => sum + site.pageViews, 0);
	const all = monthOf((weekly / traffic.days) * DAYS_A_MONTH);
	if (!all) return null;
	const split = traffic.sites.every((site) => site.botPageViews !== null);
	const bots = traffic.sites.reduce((sum, site) => sum + (site.botPageViews ?? 0), 0);
	return {
		all,
		people: split ? monthOf(((weekly - bots) / traffic.days) * DAYS_A_MONTH) : null,
	};
}

/** A month of `pageViews`, priced; null for none. */
function monthOf(pageViews: number): Month | null {
	if (pageViews <= 0) return null;
	const events = {
		low: pageViews * EVENTS_PER_PAGE_VIEW.low,
		high: pageViews * EVENTS_PER_PAGE_VIEW.high,
	};
	return {
		pageViews,
		events,
		usd: {
			low: monthAt(events.low, (stop) => stop.plovent[0]?.low ?? 0),
			high: monthAt(events.high, (stop) => stop.plovent[0]?.high ?? 0),
		},
		identifiedUsd: {
			low: monthAt(events.low, (stop) => stop.identified[0]?.low ?? 0),
			high: monthAt(events.high, (stop) => stop.identified[0]?.high ?? 0),
		},
	};
}

/**
 * A month's price at `events`, between the calculator's stops: straight
 * between the two around it, the first stop's below it (the plan's $5 is
 * most of a small month), and on from the last two above it.
 */
function monthAt(events: number, usd: (stop: (typeof STOPS)[number]) => number): number {
	const first = STOPS[0];
	if (!first || events <= first.events) return first ? usd(first) : 0;
	for (let at = 1; at < STOPS.length; at++) {
		const above = STOPS[at] as (typeof STOPS)[number];
		if (events <= above.events || at === STOPS.length - 1) {
			const below = STOPS[at - 1] as (typeof STOPS)[number];
			const share = (events - below.events) / (above.events - below.events);
			return usd(below) + share * (usd(above) - usd(below));
		}
	}
	return usd(first);
}
