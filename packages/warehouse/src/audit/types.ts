/**
 * The daily site audit (API.md §5.72): what a project's audit reads, what
 * each run of it was, and its limits. The deployment fetches the project's
 * own site, as a crawler would, under its own name: never Googlebot's.
 * Nothing it keeps names a visitor.
 */

import type { AdReadParams, SetupProblem } from "../ads/types.ts";
import type { AuditIndexNow } from "./indexnow.ts";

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

/** URLs asked of Search Console's URL Inspection a day unless the project's `inspect_per_day` says. */
export const INSPECT_DEFAULT = 100;
/** The most `inspect_per_day` may say: Google's 2,000 a day a property (read 2026-12-13). */
export const INSPECT_MAX = 2_000;
/** URLs inspected in one Workflow step. */
export const INSPECT_PER_STEP = 50;
/** The days before a URL is inspected again, unless it has a finding it did not have then. */
export const INSPECT_AGAIN_DAYS = 7;
/** The days of inspections findings are read from: a URL's latest within them. */
export const INSPECT_FINDING_DAYS = 14;

/** Why a URL was inspected: its impressions, the audit's findings of it, or its sitemap alone. */
export type InspectReason = "impressions" | "findings" | "sitemap";

/** What a project's audit reads: its own hosts, where they are named, and how many pages a day. */
export interface AuditConfig {
	hosts: string[];
	/** What names the hosts: the `site_hosts` setting, the deployment's configuration, or the site's own server. */
	source: "site_hosts" | "cloudflare_hosts" | "learned";
	pages_per_day: number;
	/** URLs asked of URL Inspection a day, where a Search Console property covers them; 100 unless said. */
	inspect_per_day?: number;
	/** The project's IndexNow key, where it set `indexnow`: changed sitemap URLs are posted. */
	indexnow?: { key: string } | null;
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

/** A run's URL Inspection: how many URLs it chose and asked, and what stopped a property. */
export interface AuditInspection {
	/** URLs chosen to be inspected. */
	planned: number;
	/** URLs Google answered for. */
	inspected: number;
	/** Calls made to Search Console. */
	requests: number;
	/** The properties whose inspections stopped, and why. */
	problems: Array<{ property: string; problem: SetupProblem }>;
	/** The inspect steps counted, so a step tried again counts once. */
	steps: number[];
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
	/** URLs it may ask URL Inspection about; absent on runs before it could. */
	inspect_per_day?: number;
	/** Its URL Inspection, once planned; null where no Search Console property covers the site. */
	inspection?: AuditInspection | null;
	/** The IndexNow key it posts with, where the project set `indexnow`; absent or null where it did not. */
	indexnow_key?: string | null;
	/** Its IndexNow, once its sitemaps are read; null where the project did not set `indexnow`. */
	indexnow?: AuditIndexNow | null;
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

/** `inspect_per_day` as a run takes it: a whole number from 0 (none) to 2,000, 100 unless set. */
export function inspectPerDayOf(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? Math.min(value, INSPECT_MAX)
		: INSPECT_DEFAULT;
}

/** A URL to inspect, the Search Console connection whose property covers it, and why it was chosen. */
export interface InspectTarget {
	url: string;
	connection: string;
	reason: InspectReason;
	/** The audit's sitemap listing it, where one does. */
	sitemap: string | null;
}

/** A run's URL Inspection, as its object plans it: the URLs, and each connection's property and sealed key. */
export interface InspectPlan {
	targets: InspectTarget[];
	connections: Array<{ id: string; property: string; sealed: string }>;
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
