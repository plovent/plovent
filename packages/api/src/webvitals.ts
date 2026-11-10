/**
 * The `web_vitals` question (API.md §5.50): Core Web Vitals by path, as
 * Cloudflare Web Analytics measured them of real visitors, beside the
 * site's own page views and a conversion goal's rate on the same paths, so
 * a slow page converting worse is in one table. Plovent captures no vitals
 * itself: Cloudflare's beacon already does (`account-analytics.ts`).
 *
 * The site's side is each path's sessions and those that converted
 * (`@plovent/query`'s `page-conversions.ts`): priced, held to its budget,
 * cached and answered from Basin SQL whatever Cloudflare says. Cloudflare's
 * side is read beside it, kept in the location's cache, and costs no
 * budget. They are joined by path alone, its query and trailing slash aside
 * (`pathKey`): never by person, as Cloudflare's beacon knows none. A dry run
 * reads neither.
 */

import {
	type FilterNode,
	type PageConversionsQuery,
	pageConversionsQuery,
	readPageConversions,
} from "@plovent/query";
import {
	pathKey,
	type PathVitals,
	type VitalsRead,
	VITALS_THRESHOLDS,
} from "./account-analytics.ts";
import {
	type Answering,
	answerAll,
	fromTheStart,
	goalOf,
	outcomeMeta,
	settingOf,
} from "./question.ts";
import type { WebVitalsQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

/** What `cloudflare` says where the deployment hands no reader: a test's, or an engine alone. */
const UNREAD: VitalsRead = {
	status: "not_configured",
	detail: "this deployment does not read Cloudflare's analytics",
	hosts: [],
	read: null,
	pages: [],
	truncated: false,
};

/** The site's paths read: the most viewed first. */
const SITE_PATHS = 500;

const isoOf = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

/** A rate to four places; null of nothing. */
const rateOf = (part: number | null, whole: number) =>
	part !== null && whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;

/** A path's p75 LCP as web.dev rates it; null where Cloudflare measured none. */
export function lcpRating(ms: number | null): "good" | "needs_improvement" | "poor" | null {
	if (ms === null) return null;
	const { good, poor } = VITALS_THRESHOLDS.lcp;
	return ms * 1000 <= good ? "good" : ms * 1000 <= poor ? "needs_improvement" : "poor";
}

/** A path's own side: its page views, sessions and visitors, and the sessions that converted. */
export interface SitePath {
	views: number;
	sessions: number;
	visitors: number;
	/** Null without a goal. */
	conversions: number | null;
}

/** One row of the answer: a path, Cloudflare's side and the site's. */
export interface WebVitalsRow {
	path: string;
	cloudflare: Omit<PathVitals, "path"> | null;
	views: number;
	sessions: number;
	visitors: number;
	conversions: number | null;
	conversion_rate: number | null;
}

/** Each LCP rating's paths, their sessions and conversions together: does slow convert worse? */
export interface ByLcp {
	rating: "good" | "needs_improvement" | "poor";
	paths: number;
	page_loads: number;
	sessions: number;
	conversions: number | null;
	conversion_rate: number | null;
}

/** The two sides, joined by path: every path either has, Cloudflare's most loaded first. */
export function joinWebVitals(
	pages: readonly PathVitals[],
	site: ReadonlyMap<string, SitePath>,
	goal: boolean,
	limit: number,
): { rows: WebVitalsRow[]; has_more: boolean; by_lcp: ByLcp[] } {
	const none: SitePath = { views: 0, sessions: 0, visitors: 0, conversions: goal ? 0 : null };
	const rowOf = (path: string, cloudflare: WebVitalsRow["cloudflare"], own: SitePath) => ({
		path,
		cloudflare,
		views: own.views,
		sessions: own.sessions,
		visitors: own.visitors,
		conversions: goal ? (own.conversions ?? 0) : null,
		conversion_rate: goal ? rateOf(own.conversions ?? 0, own.sessions) : null,
	});
	const rows: WebVitalsRow[] = pages.map(({ path, ...vitals }) =>
		rowOf(path, vitals, site.get(path) ?? none),
	);
	const seen = new Set(pages.map((page) => page.path));
	for (const [path, own] of site) if (!seen.has(path)) rows.push(rowOf(path, null, own));
	rows.sort(
		(a, b) =>
			(b.cloudflare?.page_loads ?? -1) - (a.cloudflare?.page_loads ?? -1) ||
			b.views - a.views ||
			a.path.localeCompare(b.path),
	);
	const ratings = new Map<ByLcp["rating"], ByLcp>();
	for (const row of rows) {
		const rating = lcpRating(row.cloudflare?.lcp_p75_ms ?? null);
		if (!rating || !row.cloudflare) continue;
		const group = ratings.get(rating) ?? {
			rating,
			paths: 0,
			page_loads: 0,
			sessions: 0,
			conversions: goal ? 0 : null,
			conversion_rate: null,
		};
		group.paths += 1;
		group.page_loads += row.cloudflare.page_loads;
		group.sessions += row.sessions;
		if (group.conversions !== null) group.conversions += row.conversions ?? 0;
		ratings.set(rating, group);
	}
	const by_lcp = (["good", "needs_improvement", "poor"] as const).flatMap((rating) => {
		const group = ratings.get(rating);
		return group ? [{ ...group, conversion_rate: rateOf(group.conversions, group.sessions) }] : [];
	});
	return { rows: rows.slice(0, limit), has_more: rows.length > limit, by_lcp };
}

export async function askWebVitals(
	question: WebVitalsQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering, true);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const host = question.host?.toLowerCase();
	const goal = goalOf(question.conversion_goal, setting);
	const own: FilterNode | undefined = host
		? { type: "event", key: "$host", operator: "exact", value: [host] }
		: undefined;
	const filters =
		own && setting.filters ? { all: [setting.filters, own] } : (own ?? setting.filters);
	const query: PageConversionsQuery = {
		window,
		...(filters ? { filters } : {}),
		...(goal ? { goal } : {}),
		limit: SITE_PATHS,
		person_properties: setting.person_properties,
	};
	// Cloudflare is asked while Basin SQL is, where the question is answered at all.
	const reading: Promise<VitalsRead> =
		question.dry_run || !answering.vitals
			? Promise.resolve(UNREAD)
			: answering.vitals(window, host).catch((error: unknown) => ({
					...UNREAD,
					status: "unavailable" as const,
					detail: `Cloudflare's side was not read (${error instanceof Error ? error.name : "error"})`,
				}));
	const [outcome] = await answerAll(
		[{ build: (given) => pageConversionsQuery(query, given), window }],
		question,
		setting,
		answering,
	);
	const read = await reading;
	if (!outcome) throw new Error("no outcome");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "web_vitals", results: null, meta };
	const site = new Map<string, SitePath>();
	for (const row of readPageConversions(query, outcome.answered.result.rows).rows) {
		const key = pathKey(row.path);
		const kept = site.get(key);
		// Two of the site's paths for one key (`/a` and `/a/`): counted together.
		site.set(key, {
			views: (kept?.views ?? 0) + row.views,
			sessions: (kept?.sessions ?? 0) + row.sessions,
			visitors: (kept?.visitors ?? 0) + row.visitors,
			conversions:
				row.converted_sessions === null ? null : (kept?.conversions ?? 0) + row.converted_sessions,
		});
	}
	const cloudflareRead = read.status === "ok" || read.status === "partial";
	const joined = joinWebVitals(
		cloudflareRead ? read.pages : [],
		site,
		goal !== undefined,
		question.limit ?? 50,
	);
	return {
		kind: "web_vitals",
		results: {
			...joined,
			cloudflare: {
				status: read.status,
				detail: read.detail,
				hosts: read.hosts,
				from: isoOf(read.read?.from),
				to: isoOf(read.read?.to),
				truncated: read.truncated,
			},
		},
		meta,
	};
}
