/**
 * One read of one Bing Webmaster Tools connection (API.md §5.72), in steps
 * a Workflow keeps (`../ads/workflow.ts`, the ad reads' `AD_READS`):
 *
 * 1. **start**: the run is the connection's object's to make;
 * 2. **sites**: `GetUserSites`, the connection's sites chosen of those the
 *    key's account has verified (every one where none is named);
 * 3. **a step per site and table**: `GetQueryStats`, `GetPageStats`,
 *    `GetCrawlStats` and `GetCrawlIssues`, each answering about six months
 *    (no date range is taken), written with the days answered replaced
 *    (`bing_crawl_issues` whole for the site), so what Bing no longer
 *    answers is kept; a step retried after its commit writes nothing again;
 * 4. **finish**: the outcome told to the object, with each site's latest day.
 *
 * Each step first asks whether the connection is still kept: one
 * disconnected stops at its next step. A refusal is never thrown out of a
 * step: a setup problem ends the run (`needs_setup`); Bing's throttling
 * defers it an hour, the call never sent again at once. Anything else is
 * thrown, for the Workflow to retry, with the key redacted. The key is
 * opened inside each step and never returned from one.
 */

import type { AdSteps } from "../ads/read.ts";
import { AdReadError, type SetupProblem } from "../ads/types.ts";
import { type AdTarget, replaceRowsByKey } from "../ads/write.ts";
import type { BingRunContext, BingTest } from "./object.ts";
import {
	BING_TABLE_KINDS,
	BING_TABLES,
	type BingTableKind,
	bingDayKey,
	bingTableName,
} from "./tables.ts";
import {
	BING_MAX_SITES,
	type BingCredential,
	type BingReadParams,
	type BingRunOutcome,
} from "./types.ts";
import {
	bingCall,
	chooseSites,
	crawlIssueRowOf,
	crawlStatsRowOf,
	type Fetch,
	NO_VERIFIED_SITES,
	redactKey,
	sitesOf,
	statsRowOf,
} from "./webmaster.ts";

export interface BingReadObject {
	startRun(run: string): Promise<BingRunContext | null>;
	/** Whether the run may go on: its connection still kept. */
	active(run: string): Promise<boolean>;
	finishRun(run: string, outcome: BingRunOutcome): Promise<unknown>;
	/** Tables the run made or wrote: SQL may read them from now on. */
	tablesMade(kinds: BingTableKind[]): Promise<unknown>;
}

export interface BingReadDeps {
	object: BingReadObject;
	/** The connection's key, opened. */
	credential(context: BingRunContext): Promise<BingCredential>;
	fetch: Fetch;
	now: () => number;
	/** Waits within a step, before a call is asked again. */
	wait: (ms: number) => Promise<void>;
	target(): AdTarget;
	/** Where a dropped row is said; never the key. */
	warn?: (message: string) => void;
}

/** How a step ended, as the Workflow keeps it: never the rows, never the key. */
type StepResult<T> =
	| { ok: true; value: T; requests: number; stopped?: boolean }
	| {
			ok: false;
			kind: AdReadError["kind"];
			problem: SetupProblem;
			retry_after_ms: number;
			requests: number;
	  };

/** The rows of one site's table as Bing answered them, and the rows dropped for a date that doesn't parse. */
export function rowsOf(
	kind: BingTableKind,
	items: ReadonlyArray<Record<string, unknown>>,
	site: string,
): { rows: Record<string, unknown>[]; dropped: number } {
	const rows: Record<string, unknown>[] = [];
	let dropped = 0;
	for (const item of items) {
		const row =
			kind === "query_stats"
				? statsRowOf(item, site, "query")
				: kind === "page_stats"
					? statsRowOf(item, site, "page")
					: kind === "crawl_stats"
						? crawlStatsRowOf(item, site)
						: crawlIssueRowOf(item, site);
		if (row) rows.push(row);
		else if (kind !== "crawl_issues") dropped++;
	}
	return { rows, dropped };
}

/** One connection's read, in steps. */
export async function runBingRead(
	steps: AdSteps,
	deps: BingReadDeps,
	params: BingReadParams,
): Promise<void> {
	const context = await steps.do("start", () => deps.object.startRun(params.run));
	if (!context) return;
	const { run, connection } = context;
	const rows: Record<string, number> = {};
	const made = new Set<BingTableKind>();
	const through: Record<string, string> = {};
	let requests = 0;
	let sites: string[] = [];

	const step = <T>(name: string, work: (key: string, counted: () => void) => Promise<T>) =>
		steps.do<StepResult<T>>(name, async () => {
			let counted = 0;
			let key = "";
			try {
				if (!(await deps.object.active(run.id)))
					return { ok: true, value: null as T, requests: 0, stopped: true };
				key = (await deps.credential(context)).api_key;
				const value = await work(key, () => {
					counted++;
				});
				return { ok: true, value, requests: counted };
			} catch (error) {
				if (error instanceof AdReadError)
					return {
						ok: false,
						kind: error.kind,
						problem: {
							...error.problem,
							message: redactKey(error.problem.message, key),
						},
						retry_after_ms: error.retryAfterMs,
						requests: counted,
					};
				// The cause's message may hold the key: only its redacted text goes on.
				// oxlint-disable-next-line eslint/preserve-caught-error -- the cause's message holds the key.
				if (error instanceof Error) throw new Error(redactKey(error.message, key));
				throw error;
			}
		});

	const finish = (outcome: BingRunOutcome) =>
		steps.do("finish", async () => {
			if (made.size > 0) await deps.object.tablesMade([...made]);
			await deps.object.finishRun(run.id, outcome);
			return true;
		});

	/** A step's end: its value, or the run ended as the refusal says. */
	const ended = async <T>(outcome: StepResult<T>): Promise<T | undefined> => {
		requests += outcome.requests;
		if (outcome.ok) return outcome.stopped ? undefined : outcome.value;
		const base = { rows, requests, sites, through };
		await finish(
			outcome.kind === "rate_limited"
				? {
						status: "deferred",
						error: outcome.problem,
						retry_after_ms: Math.max(3_600_000, outcome.retry_after_ms),
						...base,
					}
				: { status: "failed", error: outcome.problem, setup: outcome.kind === "setup", ...base },
		);
		return undefined;
	};

	const chosen = await ended(
		await step("sites", async (key, counted) => {
			const listed = sitesOf(await bingCall("GetUserSites", {}, key, deps, counted));
			const picked = chooseSites(listed, connection.sites);
			if (!picked.ok) throw new AdReadError("setup", picked.problem);
			if (picked.sites.length === 0) throw new AdReadError("setup", NO_VERIFIED_SITES);
			return picked.sites.slice(0, BING_MAX_SITES);
		}),
	);
	if (!chosen) return;
	sites = chosen;

	for (const site of sites) {
		for (const kind of BING_TABLE_KINDS) {
			const spec = BING_TABLES[kind];
			const done = await ended(
				await step(`${kind} ${site}`, async (key, counted) => {
					const items = await bingCall(spec.method, { siteUrl: site }, key, deps, counted);
					const { rows: shaped, dropped } = rowsOf(kind, items, site);
					if (dropped > 0)
						deps.warn?.(
							`Bing Webmaster Tools ${spec.method} for ${site}: ${dropped} rows dropped for a date that doesn't parse`,
						);
					const readAt = deps.now();
					const days = [...new Set(shaped.map((row) => String(row.date)))].sort();
					// Nothing answered of a dated table: nothing to replace, and no table made for it.
					if (spec.replace === "days" && shaped.length === 0)
						return { rows: 0, last: null, wrote: false };
					const written = await replaceRowsByKey(
						deps.target(),
						spec,
						bingTableName(deps.target().project, kind),
						spec.replace === "days"
							? {
									column: "day_key",
									replaced: days.map((day) => bingDayKey(site, day)),
									rows: shaped.map((row) => ({
										...row,
										day_key: bingDayKey(site, String(row.date)),
										read_at: readAt,
									})),
									batch: `bing:${run.id}:${kind}:${site}`,
									summary: { "plovent.bing-site": site },
								}
							: {
									column: "site_key",
									replaced: [site],
									rows: shaped.map((row) => ({ ...row, site_key: site, read_at: readAt })),
									batch: `bing:${run.id}:${kind}:${site}`,
									summary: { "plovent.bing-site": site },
								},
					);
					return { rows: written.rows, last: days[days.length - 1] ?? null, wrote: true };
				}),
			);
			if (!done) return;
			rows[spec.name] = (rows[spec.name] ?? 0) + done.rows;
			if (kind === "query_stats" && done.last) through[site] = done.last;
			if (done.wrote) made.add(kind);
		}
	}

	await finish({ status: "completed", rows, requests, sites, through });
}

// ---- A test of a connection ---------------------------------------------------------

export interface BingTestDeps {
	fetch: Fetch;
	wait: (ms: number) => Promise<void>;
}

/**
 * The cheapest read that says whether the key can be read: the sites its
 * account lists (`GetUserSites`, one call). Refused for good: a key Bing
 * refuses, and a site asked for that the account has not verified (with
 * what the account lists for it). No verified site is a setup problem: a
 * person verifies one, and the connection is read then.
 */
export async function testBing(
	key: string,
	asked: readonly string[],
	deps: BingTestDeps,
): Promise<BingTest> {
	let requests = 0;
	try {
		const listed = sitesOf(
			await bingCall("GetUserSites", {}, key, { fetch: deps.fetch, wait: deps.wait }, () => {
				requests++;
			}),
		);
		const picked = chooseSites(listed, asked);
		if (!picked.ok)
			return { ok: false, kind: "invalid", refuse: true, problem: picked.problem, requests };
		if (picked.sites.length === 0)
			return { ok: false, kind: "setup", problem: NO_VERIFIED_SITES, requests };
		return { ok: true, sites: picked.sites, requests };
	} catch (error) {
		if (error instanceof AdReadError) {
			const problem = { ...error.problem, message: redactKey(error.problem.message, key) };
			return error.problem.code === "api_key_invalid"
				? { ok: false, kind: "invalid", refuse: true, problem, requests: Math.max(requests, 1) }
				: { ok: false, kind: error.kind, problem, requests: Math.max(requests, 1) };
		}
		// oxlint-disable-next-line eslint/preserve-caught-error -- the cause's message holds the key.
		if (error instanceof Error) throw new Error(redactKey(error.message, key));
		throw error;
	}
}
