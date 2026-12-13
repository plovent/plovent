/**
 * Bing Webmaster Tools connections (API.md §5.72): what a key connected to
 * a project is, what each read of it was, and when it is read. The
 * customer's own API key, made in Bing Webmaster Tools under Settings →
 * API access (one a user, covering every site the user has verified),
 * sealed with `ENCRYPTION_KEY` bound to the project and the connection,
 * never said back and never written to an error or a log. Bing's data is
 * about pages and queries, never visitors: nothing here names a person, a
 * session or an event.
 */

import type { AdReadParams, SetupProblem } from "../ads/types.ts";

/** How the connection's key is shown: its last four characters, never the key. */
export interface BingCredentialHint {
	kind: "api_key";
	hint: string;
}

/** `needs_setup`: a person must do something in Bing Webmaster Tools first. */
export type BingConnectionStatus = "active" | "paused" | "needs_setup";

/** A Bing Webmaster Tools key connected to a project: never the key, which is sealed apart. */
export interface BingConnection {
	id: string;
	/** The sites asked for, as given; none: every site the key's user has verified. */
	sites: string[];
	credential: BingCredentialHint;
	status: BingConnectionStatus;
	setup: SetupProblem | null;
	created_at: number;
	created_by: string | null;
	updated_at: number;
	/** When the next read starts, epoch ms; null while paused. */
	next_read_at: number | null;
	/** The verified sites read, as Bing lists them, at the last test or read. */
	read_sites: string[];
	/** By site, the latest day `bing_query_stats` holds, `YYYY-MM-DD`. */
	read_through: Record<string, string>;
	last_success_at: number | null;
}

export type BingRunStatus = "running" | "completed" | "failed" | "deferred";

/** One read of one connection: every table of every site it reads. */
export interface BingRun {
	id: string;
	connection: string;
	trigger: "weekly" | "manual";
	/** The UTC day it was started, `YYYY-MM-DD`. */
	day: string;
	/** The sites read, as Bing lists them, once the run has asked. */
	sites: string[];
	status: BingRunStatus;
	started_at: number;
	finished_at: number | null;
	created_by: string | null;
	/** Rows written, by table. */
	rows: Record<string, number>;
	/** Calls made to Bing. */
	requests: number;
	error: SetupProblem | null;
}

/** How a read ended, as its Workflow reports it, with the sites read and each one's latest day. */
export type BingRunOutcome = (
	| { status: "completed" }
	| { status: "failed"; error: SetupProblem; setup: boolean }
	| { status: "deferred"; error: SetupProblem; retry_after_ms: number }
) & {
	rows: Record<string, number>;
	requests: number;
	/** The sites the run found to read, where it got that far. */
	sites: string[];
	/** By site, the latest day of query stats written. */
	through: Record<string, string>;
};

/** What a Bing read's Workflow is started with: the ad reads' Workflow (`AdReadParams`), told which. */
export interface BingReadParams extends AdReadParams {
	/** The connection's id. */
	account: string;
	source: "bing_webmaster";
}

/** The key a read opens, as kept sealed. */
export interface BingCredential {
	api_key: string;
}

/** What a connection's key is sealed to: the project and the connection, so it opens nowhere else. */
export const bingSealedFor = (project: string, id: string) => `bing-webmaster:${project}:${id}`;

/** A connection's id, from a new time-ordered uuid. */
export const newBingConnectionId = (uuid: string) => `bwc_${uuid.replaceAll("-", "")}`;

/** A key as the connection shows it: its last four characters. */
export const bingKeyHint = (key: string) => `…${key.slice(-4)}`;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Bing updates its query and page figures once a week (read 2026-12-13,
 * Bing's reference for `GetQueryStats` and `GetPageStats`): a connection
 * is read once a week. Crawl figures are daily, and each call answers
 * about six months of them, so a weekly read misses none.
 */
export const BING_READ_INTERVAL_MS = 7 * DAY;
/** A throttled read (`ThrottleUser`, `ThrottleHost`) is tried again after this: Bing says no reset time. */
export const BING_THROTTLE_RETRY_MS = HOUR;
/** The most reads started by hand a UTC day. */
export const BING_MANUAL_RUNS_A_DAY = 4;
/** The most sites one connection reads: four calls a site a read. */
export const BING_MAX_SITES = 50;
