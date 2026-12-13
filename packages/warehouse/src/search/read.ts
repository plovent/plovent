/**
 * One read of one Search Console property (API.md §5.72), in steps a
 * Workflow keeps (`../ads/workflow.ts`, the ad reads' `AD_READS`):
 *
 * 1. **start**: the run is the connection's object's to make, with its windows;
 * 2. **a step per table and day** (per 30 days for the small tables: by
 *    date, country and device), each asking Google one day at a time and
 *    writing what it read, the days it covers replaced; a step retried
 *    after its commit writes nothing again; AI Overviews and AI Mode's
 *    window last, into the `search_ai_*` tables, asked with `scope:
 *    "generativeAi"` and kept without a position, as Google sends none;
 *    `web`'s pages by impressions told to the object too, for the site
 *    audit's URL Inspection;
 * 3. **sitemaps**, once a UTC day, replaced whole for the property;
 * 4. **finish**: the outcome told to the object, with how far each search
 *    type was read through, so the next run starts there.
 *
 * Each step first asks whether the connection is still kept: one
 * disconnected stops at its next step. A refusal is never thrown out of a
 * step: a setup problem ends the run (`needs_setup`); a quota still spent
 * after five waits in place sleeps the Workflow a minute and tries the
 * step again, four times, then defers the run; the day's quota defers it
 * to tomorrow. Anything else is thrown, for the Workflow to retry. The key
 * is opened inside each step and never returned from one.
 */

import type { AdSteps } from "../ads/read.ts";
import { AdReadError, type GoogleServiceAccount, type SetupProblem } from "../ads/types.ts";
import { type AdTarget, replaceRowsByKey } from "../ads/write.ts";
import {
	analyticsRowOf,
	type Fetch,
	listSitemaps,
	listSites,
	queryDay,
	searchToken,
	sitemapRowOf,
	Throttle,
	addUserFix,
	type SearchWho,
} from "./google.ts";
import type { SearchPageDay, SearchRunContext, SearchTest } from "./object.ts";
import { SEARCH_PAGES_KEPT } from "./state.ts";
import {
	isPropertyForm,
	isSearchConsoleUiUrl,
	propertyCovers,
	propertyHost,
	suggestRegisteredProperty,
} from "./property.ts";
import {
	SEARCH_AI_KINDS,
	SEARCH_ANALYTICS_KINDS,
	type SearchAiKind,
	type SearchAnalyticsKind,
	type SearchTableKind,
	SITEMAPS_TABLE,
	searchDayKey,
	searchTableName,
	searchTableSpec,
} from "./tables.ts";
import {
	iterDays,
	type ReadKey,
	readKeyOf,
	type SearchReadParams,
	type SearchRunOutcome,
	type SearchWindow,
} from "./types.ts";

export interface SearchReadObject {
	startRun(run: string): Promise<SearchRunContext | null>;
	/** Whether the run may go on: its connection still kept. */
	active(run: string): Promise<boolean>;
	finishRun(run: string, outcome: SearchRunOutcome): Promise<unknown>;
	/** Tables the run made or wrote: SQL may read them from now on. */
	tablesMade(kinds: SearchTableKind[]): Promise<unknown>;
	/** `web`'s pages by impressions of the days read, for the site audit's URL Inspection. */
	pageImpressions(run: string, days: SearchPageDay[]): Promise<unknown>;
}

export interface SearchReadDeps {
	object: SearchReadObject;
	/** The connection's key, opened. */
	credential(context: SearchRunContext): Promise<GoogleServiceAccount>;
	fetch: Fetch;
	now: () => number;
	/** Waits within a step, between paced calls. */
	wait: (ms: number) => Promise<void>;
	target(): AdTarget;
}

/** How a step ended, as the Workflow keeps it: never the rows, never the key. */
type StepResult =
	| { ok: true; rows: number; requests: number; stopped?: boolean }
	| {
			ok: false;
			kind: AdReadError["kind"];
			problem: SetupProblem;
			retry_after_ms: number;
			daily: boolean;
			requests: number;
	  };

/** The most times a rate-limited step is tried again in one run. */
export const SEARCH_RATE_LIMIT_TRIES = 4;

/** The tables a window's days are written to: AI Overviews and AI Mode's own, or the analytics tables. */
export const kindsOf = (
	window: Pick<SearchWindow, "scope">,
): Array<SearchAnalyticsKind | SearchAiKind> =>
	window.scope === "generative_ai" ? SEARCH_AI_KINDS : SEARCH_ANALYTICS_KINDS;

/** A run's days of one table cut into steps: one day each, or up to the table's `days_per_step`. */
export function stepsOf(
	window: SearchWindow,
	kind: SearchAnalyticsKind | SearchAiKind,
): string[][] {
	const days = iterDays(window.from, window.to);
	const size = Math.max(1, searchTableSpec(kind).days_per_step);
	const out: string[][] = [];
	for (let i = 0; i < days.length; i += size) out.push(days.slice(i, i + size));
	return out;
}

/** One property's read, in steps. */
export async function runSearchRead(
	steps: AdSteps,
	deps: SearchReadDeps,
	params: SearchReadParams,
): Promise<void> {
	const context = await steps.do("start", () => deps.object.startRun(params.run));
	if (!context) return;
	const { run, connection } = context;
	const property = connection.property;
	const throttle = new Throttle(deps);
	const rows: Record<string, number> = {};
	const made = new Set<SearchTableKind>();
	let requests = 0;
	// By search type (or AI Overviews) and table, the last day written, each table's days in order.
	const written = new Map<string, string>();

	const through = (): Partial<Record<ReadKey, string>> => {
		const out: Partial<Record<ReadKey, string>> = {};
		for (const window of run.windows) {
			const key = readKeyOf(window);
			const days = kindsOf(window).map((kind) => written.get(`${key}:${kind}`) ?? "");
			const least = days.reduce((a, b) => (b < a ? b : a));
			if (least) out[key] = least;
		}
		return out;
	};

	const step = (name: string, work: (who: SearchWho, counted: () => void) => Promise<number>) =>
		steps.do<StepResult>(name, async () => {
			let counted = 0;
			try {
				if (!(await deps.object.active(run.id)))
					return { ok: true, rows: 0, requests: 0, stopped: true };
				const key = await deps.credential(context);
				const n = await work({ property, key }, () => {
					counted++;
				});
				return { ok: true, rows: n, requests: counted };
			} catch (error) {
				if (error instanceof AdReadError)
					return {
						ok: false,
						kind: error.kind,
						problem: error.problem,
						retry_after_ms: error.retryAfterMs,
						daily: error.daily,
						requests: counted,
					};
				throw error;
			}
		});

	const finish = (outcome: SearchRunOutcome) =>
		steps.do("finish", async () => {
			if (made.size > 0) await deps.object.tablesMade([...made]);
			await deps.object.finishRun(run.id, outcome);
			return true;
		});

	let sitemapsRead = false;
	/** A step tried until it passes, a rate limit slept through; the run's end where it did not. */
	const attempt = async (
		name: string,
		work: (who: SearchWho, counted: () => void) => Promise<number>,
	): Promise<{ end: "done" | "stopped" | "ended"; rows: number }> => {
		let outcome: StepResult | null = null;
		for (let tries = 1; tries <= SEARCH_RATE_LIMIT_TRIES + 1; tries++) {
			outcome = await step(tries === 1 ? name : `${name} #${tries}`, work);
			requests += outcome.requests;
			if (outcome.ok || outcome.kind !== "rate_limited" || outcome.daily) break;
			if (tries > SEARCH_RATE_LIMIT_TRIES) break;
			await steps.sleep(`${name} wait ${tries}`, Math.max(60_000, outcome.retry_after_ms));
		}
		if (!outcome) return { end: "done", rows: 0 };
		if (outcome.ok) return { end: outcome.stopped ? "stopped" : "done", rows: outcome.rows };
		const base = { rows, requests, through: through(), sitemaps_read: sitemapsRead };
		await finish(
			outcome.kind === "rate_limited"
				? {
						status: "deferred",
						error: outcome.problem,
						retry_after_ms: outcome.daily ? 0 : Math.max(60_000, outcome.retry_after_ms),
						...base,
					}
				: { status: "failed", error: outcome.problem, setup: outcome.kind === "setup", ...base },
		);
		return { end: "ended", rows: 0 };
	};

	const target = () => deps.target();
	for (const window of run.windows) {
		const type = window.search_type;
		const key = readKeyOf(window);
		const ai = window.scope === "generative_ai";
		for (const kind of kindsOf(window)) {
			const spec = searchTableSpec(kind);
			for (const days of stepsOf(window, kind)) {
				const first = days[0] as string;
				const last = days[days.length - 1] as string;
				const ended = await attempt(`${type} ${kind} ${first}`, async (who, counted) => {
					const token = await searchToken(who.key, deps);
					const read: Record<string, unknown>[] = [];
					const pageDays: SearchPageDay[] = [];
					for (const day of days) {
						const got = await queryDay(
							token,
							who,
							{
								day,
								dimensions: spec.dimensions,
								searchType: type,
								...(ai ? { scope: "generativeAi" as const } : {}),
							},
							deps,
							throttle,
							counted,
						);
						if (kind === "by_page" && type === "web" && !ai) {
							const pages = got
								.map((row) => analyticsRowOf(row, spec.dimensions, day))
								.map((row): [string, number] => [
									typeof row.page === "string" ? row.page : "",
									Number(row.impressions),
								])
								.filter(([page, impressions]) => page !== "" && impressions > 0)
								.sort((a, b) => b[1] - a[1])
								.slice(0, SEARCH_PAGES_KEPT);
							pageDays.push({ date: day, pages });
						}
						for (const row of got) {
							const shaped = analyticsRowOf(row, spec.dimensions, day);
							// Google sends no position for AI Overviews: none is kept.
							if (ai) delete shaped.position;
							read.push({
								...shaped,
								property,
								search_type: type,
								day_key: searchDayKey(property, type, String(shaped.date)),
								read_at: deps.now(),
							});
						}
					}
					const done = await replaceRowsByKey(
						target(),
						spec,
						searchTableName(target().project, kind),
						{
							column: "day_key",
							replaced: days.map((day) => searchDayKey(property, type, day)),
							rows: read,
							batch: `search:${run.id}:${kind}:${type}:${first}`,
							summary: { "plovent.search-property": property },
						},
					);
					if (pageDays.length > 0) await deps.object.pageImpressions(run.id, pageDays);
					return done.rows;
				});
				if (ended.end !== "done") return;
				rows[kind] = (rows[kind] ?? 0) + ended.rows;
				written.set(`${key}:${kind}`, last);
				made.add(kind);
			}
		}
	}

	if (run.sitemaps) {
		const ended = await attempt("sitemaps", async (who, counted) => {
			const token = await searchToken(who.key, deps);
			const sitemaps = await listSitemaps(token, who, deps, throttle, counted);
			const done = await replaceRowsByKey(
				target(),
				SITEMAPS_TABLE,
				searchTableName(target().project, "sitemaps"),
				{
					column: "property_key",
					replaced: [property],
					rows: sitemaps.map((one) => ({
						...sitemapRowOf(one),
						property,
						property_key: property,
						read_at: deps.now(),
					})),
					batch: `search:${run.id}:sitemaps`,
					summary: { "plovent.search-property": property },
				},
			);
			return done.rows;
		});
		if (ended.end !== "done") return;
		sitemapsRead = true;
		made.add("sitemaps");
		rows.sitemaps = ended.rows;
	}

	await finish({
		status: "completed",
		rows,
		requests,
		through: through(),
		sitemaps_read: sitemapsRead,
	});
}

// ---- A test of a connection ---------------------------------------------------------

/** What a test needs, and the hosts the project names as its site's, to warn against. */
export interface SearchTestDeps {
	fetch: Fetch;
	now: () => number;
	wait: (ms: number) => Promise<void>;
}

/** The problem said where Search Console's own address was given for a property. */
export const UI_URL_PROBLEM: SetupProblem = {
	code: "search_console_url",
	message: "That is the address of Search Console itself, not one of its properties",
	fix: "Give the property as Search Console lists it: `https://example.com/` or `sc-domain:example.com`.",
};

/**
 * The cheapest read that says whether the property can be read: the
 * properties the service account is a user of (`GET /sites`, one call).
 * Refused for good: Search Console's own address, a property listed only
 * by another name (that name said), one the service account is an
 * unverified user of, and a bare host that matches none. A property not
 * listed at all is a setup problem: the service account is not yet a user
 * of it. A host of the property's not among `siteHosts` is a note.
 */
export async function testSearchConsole(
	property: string,
	key: GoogleServiceAccount,
	deps: SearchTestDeps,
	siteHosts: readonly string[] = [],
): Promise<SearchTest> {
	if (isSearchConsoleUiUrl(property))
		return { ok: false, kind: "invalid", problem: UI_URL_PROBLEM, refuse: true, requests: 0 };
	const who: SearchWho = { property, key };
	let requests = 0;
	try {
		const token = await searchToken(key, deps);
		const sites = await listSites(token, who, deps, new Throttle(deps), () => {
			requests++;
		});
		const listed = new Map(sites.map((site) => [site.siteUrl, site.permissionLevel]));
		if (!listed.has(property)) {
			const suggestion = suggestRegisteredProperty(property, listed.keys());
			if (suggestion) {
				return {
					ok: false,
					kind: "invalid",
					refuse: true,
					requests,
					problem: {
						code: "property_not_listed",
						message: `\`${property}\` is not a Search Console property, but the service account is a user of \`${suggestion}\``,
						fix: `Give the property exactly as Search Console lists it: \`${suggestion}\`.`,
					},
				};
			}
			if (!isPropertyForm(property)) {
				return {
					ok: false,
					kind: "invalid",
					refuse: true,
					requests,
					problem: {
						code: "property_form",
						message: `\`${property}\` names no property`,
						fix: "Give the property as Search Console lists it: a URL-prefix property `https://example.com/` or a domain property `sc-domain:example.com`.",
					},
				};
			}
			return {
				ok: false,
				kind: "setup",
				requests,
				problem: {
					code: sites.length === 0 ? "no_properties" : "property_not_shared",
					message:
						sites.length === 0
							? `The service account ${key.client_email} is a user of no Search Console property`
							: `The service account ${key.client_email} is not a user of ${property}`,
					fix: addUserFix(who),
				},
			};
		}
		const permission = listed.get(property) ?? null;
		if (permission === "siteUnverifiedUser") {
			return {
				ok: false,
				kind: "invalid",
				refuse: true,
				requests,
				problem: {
					code: "property_unverified",
					message: `The service account ${key.client_email} has no verified access to ${property}`,
					fix: `Verify the property in Search Console first, then ${addUserFix(who)}`,
				},
			};
		}
		const notes: string[] = [];
		const host = propertyHost(property);
		if (siteHosts.length > 0 && !siteHosts.some((one) => propertyCovers(property, one))) {
			notes.push(
				`The property's host (${host ?? property}) is none of the project's site hosts (${siteHosts.join(", ")}): its data is read all the same; check it is this project's site.`,
			);
		}
		return { ok: true, permission, notes, requests };
	} catch (error) {
		if (error instanceof AdReadError)
			return {
				ok: false,
				kind: error.kind,
				problem: error.problem,
				requests: Math.max(requests, 1),
			};
		throw error;
	}
}
