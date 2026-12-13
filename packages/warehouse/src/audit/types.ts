/**
 * The daily site audit (API.md §5.72): what a project's audit reads, what
 * each run of it was, and its limits. The deployment fetches the project's
 * own site, as a crawler would, under its own name: never Googlebot's.
 * Nothing it keeps names a visitor.
 */

import type { AdReadParams, SetupProblem } from "../ads/types.ts";

/** The audit's user agent: who it is and where that is said. */
export const AUDIT_AGENT = "PloventAudit/1.0 (+https://plovent.com/docs/search#audit)";
/** Its product token, as a `robots.txt` group names it. */
export const AUDIT_ROBOTS_TOKEN = "ploventaudit";
/** The crawler whose `robots.txt` rules a sitemap URL is checked against. */
export const GOOGLEBOT_TOKEN = "googlebot";

/** Page URLs fetched a day unless the project's `audit_pages_per_day` says. */
export const AUDIT_PAGES_DEFAULT = 200;
/** The most `audit_pages_per_day` may say. */
export const AUDIT_PAGES_MAX = 1_000;
/** Sitemaps read a run, an index's own and those it names alike. */
export const AUDIT_SITEMAPS_MAX = 50;
/** What of a sitemap is read: 10 MiB, past which it is said to be read only in part. */
export const AUDIT_SITEMAP_READ_BYTES = 10 * 1_048_576;
/** The most sitemap URLs a project's audit keeps to rotate through. */
export const AUDIT_URLS_KEPT = 50_000;
/** Pages fetched in one Workflow step. */
export const AUDIT_PAGES_PER_STEP = 20;
/** The days of fetched pages findings are read from: a page's latest row within them. */
export const AUDIT_FINDING_DAYS = 7;
/** The UTC hour from which the hourly cron starts the day's run. */
export const AUDIT_HOUR_UTC = 4;

/** What a project's audit reads: its own hosts, where they are named, and how many pages a day. */
export interface AuditConfig {
	hosts: string[];
	/** What names the hosts: the `site_hosts` setting, the deployment's configuration, or the site's own server. */
	source: "site_hosts" | "cloudflare_hosts" | "learned";
	pages_per_day: number;
}

export type AuditRunStatus = "running" | "completed" | "failed";

/** What a run found of one host's `robots.txt` and sitemaps. */
export interface AuditHostRead {
	host: string;
	/** `robots.txt`'s status; null where it was not reached. */
	robots_status: number | null;
	/** Sitemaps read of the host, indexes and those they name. */
	sitemaps: number;
	/** Page URLs its sitemaps listed. */
	listed: number;
}

/** One run of a project's audit. */
export interface AuditRun {
	id: string;
	trigger: "daily";
	/** The UTC day it was started, `YYYY-MM-DD`: its rows' `date`. */
	day: string;
	hosts: string[];
	pages_per_day: number;
	status: AuditRunStatus;
	started_at: number;
	finished_at: number | null;
	/** Each host's `robots.txt` and sitemaps, once read. */
	read: AuditHostRead[];
	/** Sitemap URLs on none of the project's hosts, left unfetched. */
	off_host: number;
	/** Pages chosen to be fetched this run. */
	planned: number;
	/** Pages fetched, each with a row. */
	fetched: number;
	/** Requests made to the site, redirects each one. */
	requests: number;
	/** The page steps counted, so a step tried again counts once. */
	steps: number[];
	error: SetupProblem | null;
}

/** How a run ended, as its Workflow reports it. */
export interface AuditRunOutcome {
	status: Exclude<AuditRunStatus, "running">;
	fetched: number;
	requests: number;
	error: SetupProblem | null;
}

/** A sitemap URL, as the run's object keeps it to rotate through. */
export interface AuditUrl {
	url: string;
	host: string;
	/** The sitemap that listed it. */
	sitemap: string;
	lastmod: string | null;
}

/** What an audit's Workflow is started with: the ad reads' Workflow (`AdReadParams`), told which. */
export interface AuditReadParams extends AdReadParams {
	source: "site_audit";
}

/** A run's context, while it runs: the run and the hosts it may fetch. */
export interface AuditRunContext {
	run: AuditRun;
}

/** `audit_pages_per_day` as a run takes it: a whole number from 1 to 1,000, 200 unless set. */
export function pagesPerDayOf(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
		? Math.min(value, AUDIT_PAGES_MAX)
		: AUDIT_PAGES_DEFAULT;
}

/** A name hashed to eight hex characters: a run's id holds no project's name. */
export function tagOf(text: string): string {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}
