/**
 * Search Console connections (API.md §5.72): what a property connected to
 * a project is, what each read of it was, and how a read is planned. The
 * customer's own service account, its JSON key sealed with
 * `ENCRYPTION_KEY` bound to the project and the connection, never said
 * back. Search Console's data is about pages and queries, never visitors:
 * nothing here names a person, a session or an event.
 */

import type { AdReadParams, GoogleServiceAccount, SetupProblem } from "../ads/types.ts";

/**
 * Google's `type`s read: `web` always, the rest a connection's choice
 * (read 2026-12-13). `discover` and `googleNews` are left out: they refuse
 * aggregating by property and report no position.
 */
export const SEARCH_TYPES = ["web", "image", "video", "news"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export const isSearchType = (value: unknown): value is SearchType =>
	typeof value === "string" && (SEARCH_TYPES as readonly string[]).includes(value);

/**
 * Google's AI Overviews and AI Mode, as one: Search Analytics' `scope:
 * "generativeAi"` (read 2026-12-13 from Google's reference and its
 * announcement of 2026-12-09). Clicks, impressions and CTR, never a
 * position or a query; by date, page, country and device; `web`,
 * `webMultimodal` and `discover` only, of which a connection reads `web`.
 * Kept in `read_through` under this key.
 */
export const GENERATIVE_AI = "generative_ai" as const;
/** The first day Google has AI Overviews and AI Mode figures for. */
export const GENERATIVE_AI_FIRST_DAY = "2026-05-18";
/** The search type AI Overviews and AI Mode are read for. */
export const GENERATIVE_AI_SEARCH_TYPE: SearchType = "web";

/** What `read_through` is kept by: a search type, or AI Overviews and AI Mode's tables. */
export type ReadKey = SearchType | typeof GENERATIVE_AI;

/** How the connection's key is shown: never the key. */
export interface SearchCredentialHint {
	kind: "service_account";
	/** The service account's email. */
	hint: string;
	/** Its Cloud project, where the key names one. */
	cloud_project: string | null;
}

/** `needs_setup`: a person must do something in Search Console or the Cloud console first. */
export type SearchConnectionStatus = "active" | "paused" | "needs_setup";

/** A Search Console property connected to a project: never its key, which is sealed apart. */
export interface SearchConnection {
	id: string;
	/** As Search Console lists it: `https://example.com/` or `sc-domain:example.com`. */
	property: string;
	/** `web` first, then any of `image`, `video`, `news` chosen. */
	search_types: SearchType[];
	credential: SearchCredentialHint;
	/** The service account's permission on the property as Search Console listed it at the last test. */
	permission: string | null;
	status: SearchConnectionStatus;
	setup: SetupProblem | null;
	created_at: number;
	created_by: string | null;
	updated_at: number;
	/** When the next read starts, epoch ms; null while paused. */
	next_read_at: number | null;
	/**
	 * By search type, the last Pacific day every table holds, `YYYY-MM-DD`;
	 * `generative_ai`, the last day AI Overviews and AI Mode's tables hold.
	 */
	read_through: Partial<Record<ReadKey, string>>;
	/** The UTC day sitemaps were last read, `YYYY-MM-DD`. */
	sitemaps_day: string | null;
	last_success_at: number | null;
}

/** The days of one search type a run reads, inclusive, Pacific dates. */
export interface SearchWindow {
	search_type: SearchType;
	/** `generative_ai`: AI Overviews and AI Mode's figures, into their own tables. */
	scope?: typeof GENERATIVE_AI;
	from: string;
	to: string;
}

/** What a window's days are kept by in `read_through`. */
export const readKeyOf = (window: Pick<SearchWindow, "search_type" | "scope">): ReadKey =>
	window.scope ?? window.search_type;

export type SearchRunStatus = "running" | "completed" | "failed" | "deferred";

/** One read of one connection. */
export interface SearchRun {
	id: string;
	connection: string;
	trigger: "daily" | "manual";
	/** The UTC day it was started, `YYYY-MM-DD`. */
	day: string;
	windows: SearchWindow[];
	/** Whether it reads the property's sitemaps too. */
	sitemaps: boolean;
	status: SearchRunStatus;
	started_at: number;
	finished_at: number | null;
	created_by: string | null;
	/** Rows written, by table. */
	rows: Record<string, number>;
	/** Calls made to Search Console. */
	requests: number;
	error: SetupProblem | null;
}

/** How a read ended, as its Workflow reports it, with the days each search type now holds. */
export type SearchRunOutcome = (
	| { status: "completed" }
	| { status: "failed"; error: SetupProblem; setup: boolean }
	| { status: "deferred"; error: SetupProblem; retry_after_ms: number }
) & {
	rows: Record<string, number>;
	requests: number;
	/** By search type (and `generative_ai`), the last day every table was written through, where the run got that far. */
	through: Partial<Record<ReadKey, string>>;
	/** Whether the sitemaps were read. */
	sitemaps_read: boolean;
};

/** What a Search Console read's Workflow is started with: the ad reads' Workflow (`AdReadParams`), told which. */
export interface SearchReadParams extends AdReadParams {
	/** The connection's id. */
	account: string;
	source: "search_console";
}

/** What a connection's key is sealed to: the project and the connection, so it opens nowhere else. */
export const searchSealedFor = (project: string, id: string) => `search-console:${project}:${id}`;

/** A connection's id, from a new time-ordered uuid. */
export const newSearchConnectionId = (uuid: string) => `scc_${uuid.replaceAll("-", "")}`;

/** The key a read opens: the service account's JSON key, as kept sealed. */
export type SearchCredential = GoogleServiceAccount;

/** Google keeps 16 months of daily data: a first read reaches back this many days. */
export const HISTORY_DAYS = 480;
/** Final data lags two to three days: a read ends this many days before today, Pacific. */
export const FRESHNESS_LAG_DAYS = 3;
/** The most days, summed over search types, one run reads: a first read is spread over runs. */
export const DAYS_PER_RUN = 60;
/** The wait between runs while a first read is still reaching back. */
export const BACKFILL_GAP_MS = 10 * 60_000;
/** The most reads started by hand a UTC day. */
export const MANUAL_RUNS_A_DAY = 4;

/** A day in Search Console's zone, `America/Los_Angeles`, as `YYYY-MM-DD`. */
export function pacificDay(ms: number): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "America/Los_Angeles",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));
}

const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** The day `days` after `day`, `YYYY-MM-DD`. */
export function shiftDay(day: string, days: number): string {
	return new Date(dayMs(day) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The days from `from` to `to`, inclusive; none where `from` is after `to`. */
export function iterDays(from: string, to: string): string[] {
	const out: string[] = [];
	for (let day = from; day <= to; day = shiftDay(day, 1)) out.push(day);
	return out;
}

/**
 * The days a search type is read through, given the last day it holds
 * (null before a first read) and today in Pacific time: from that day,
 * read again, or 480 days back (or `first`, the first day Google has),
 * whichever is later, to three days ago.
 */
export function resolveWindow(
	readThrough: string | null | undefined,
	today: string,
	first?: string,
): { from: string; to: string } {
	const back = shiftDay(today, -HISTORY_DAYS);
	const floor = first && first > back ? first : back;
	const to = shiftDay(today, -FRESHNESS_LAG_DAYS);
	if (!readThrough) return { from: floor, to };
	const last = readThrough.slice(0, 10);
	return { from: last > floor ? last : floor, to };
}

/**
 * What a connection reads, in order: each of its search types, then AI
 * Overviews and AI Mode's figures where it reads `web`, from May 18, 2026.
 */
function readsOf(
	connection: Pick<SearchConnection, "search_types">,
): Array<Pick<SearchWindow, "search_type" | "scope"> & { first?: string }> {
	const out: Array<Pick<SearchWindow, "search_type" | "scope"> & { first?: string }> =
		connection.search_types.map((search_type) => ({ search_type }));
	if (connection.search_types.includes(GENERATIVE_AI_SEARCH_TYPE)) {
		out.push({
			search_type: GENERATIVE_AI_SEARCH_TYPE,
			scope: GENERATIVE_AI,
			first: GENERATIVE_AI_FIRST_DAY,
		});
	}
	return out;
}

/**
 * The windows one run reads: each search type's from where it stopped,
 * then AI Overviews and AI Mode's, until `budget` days are taken, so a
 * first read of 16 months is spread over runs a few minutes apart.
 */
export function planWindows(
	connection: Pick<SearchConnection, "search_types" | "read_through">,
	today: string,
	budget: number = DAYS_PER_RUN,
): SearchWindow[] {
	const out: SearchWindow[] = [];
	let left = budget;
	for (const { first, ...read } of readsOf(connection)) {
		if (left <= 0) break;
		const { from, to } = resolveWindow(connection.read_through[readKeyOf(read)], today, first);
		if (from > to) continue;
		const days = iterDays(from, to);
		const taken = days.slice(0, left);
		out.push({ ...read, from, to: taken[taken.length - 1] as string });
		left -= taken.length;
	}
	return out;
}

/** Whether every search type, and AI Overviews, is read through three days ago: no first read still reaching back. */
export function caughtUp(
	connection: Pick<SearchConnection, "search_types" | "read_through">,
	today: string,
): boolean {
	const to = shiftDay(today, -FRESHNESS_LAG_DAYS);
	// A read whose first day is still to come has nothing to reach back for.
	return readsOf(connection).every(
		(read) => (connection.read_through[readKeyOf(read)] ?? "") >= to || (read.first ?? "") > to,
	);
}
