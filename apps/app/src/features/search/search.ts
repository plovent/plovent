/**
 * What the Search page, the Overview's Search card and a page's searches
 * share (API.md §5.72): the questions they ask of `search_performance`, how
 * a change against the days before is said, and how a query, a page, a
 * country, a device and a day are shown. AI Overviews and AI Mode's figures
 * (`scope: "generative_ai"`) come without a position or a query, as Google
 * gives neither. The Site audit tab (`site-audit.tsx`) is the deployment's
 * own fetch of the site, the Crawlers tab (`crawlers.tsx`) what search
 * crawlers got from the site's own Worker, the Bing tab (`bing.tsx`) Bing
 * Webmaster Tools' weekly figures. Search Console's figures are of pages
 * and queries, never of visitors.
 */

import * as v from "valibot";

import type { AnswerTo, Question } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { label } from "../overview/values.ts";

export type SearchAnswer = NonNullable<AnswerTo<{ kind: "search_performance" }>["results"]>;
export type SearchRow = SearchAnswer["rows"][number];
export type SearchFigures = NonNullable<SearchAnswer["totals"]>;

/** The Search page's tabs: what a row of its table is. */
export const SEARCH_TABS = [
	{ value: "query", label: "Queries", head: "Query" },
	{ value: "page", label: "Pages", head: "Page" },
	{ value: "country", label: "Countries", head: "Country" },
	{ value: "device", label: "Devices", head: "Device" },
	{ value: "ai", label: "AI Overviews", head: "Page" },
] as const;
export type SearchTab = (typeof SEARCH_TABS)[number]["value"];

/** The Site audit tab beside them: the deployment's own daily fetch of the site, no Search Console needed. */
export const AUDIT_TAB = { value: "audit", label: "Site audit" } as const;
/** And the Crawlers tab: what search crawlers got from the site's own Worker, no Search Console needed. */
export const CRAWLERS_TAB = { value: "crawlers", label: "Crawlers" } as const;
/** And the Bing tab: Bing Webmaster Tools' weekly figures (`bing.tsx`), no Search Console needed. */
export const BING_TAB = { value: "bing", label: "Bing" } as const;
/** And the AI visibility tab: whether answer engines cite the site (`ai-visibility.tsx`), no Search Console needed. */
export const AI_VISIBILITY_TAB = { value: "ai_visibility", label: "AI visibility" } as const;
export type SearchPageTab =
	| SearchTab
	| typeof AUDIT_TAB.value
	| typeof CRAWLERS_TAB.value
	| typeof BING_TAB.value
	| typeof AI_VISIBILITY_TAB.value;

const text = (max: number) =>
	v.fallback(v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(max))), undefined);

/** What the Search page keeps in its address: the tab, the term searched, the property, and the row opened. */
export const SearchPageSearch = v.object({
	tab: v.fallback(
		v.optional(
			v.picklist([
				"query",
				"page",
				"country",
				"device",
				"ai",
				"audit",
				"crawlers",
				"bing",
				"ai_visibility",
			]),
		),
		undefined,
	),
	/** On the AI Overviews tab, its rows by day rather than by page; on the Bing tab, by page rather than by query. */
	by: v.fallback(v.optional(v.picklist(["day", "page"])), undefined),
	/** On the Bing tab, the site read, where a key reads several. */
	site: text(2000),
	/** The term the rows are kept to. */
	q: text(200),
	/** The property read, where the project has several. */
	property: text(2000),
	/** A query opened: the pages it led to. */
	query: text(2000),
	/** A page opened, by its address: the queries that led to it. */
	page: text(2000),
	/** The event whose conversions are credited to the pages Google's organic results landed visits on. */
	goal: text(400),
});
export type SearchPageSearch = v.InferOutput<typeof SearchPageSearch>;

/** A `search_performance` question over the range, its other fields as given. */
export const searchQuestion = (
	from: string,
	fields: Omit<Question<"search_performance">, "kind" | "window"> = {},
): Question<"search_performance"> => ({ kind: "search_performance", window: { from }, ...fields });

/** A move against the days before, in percent to one place; none where there was nothing before. */
export function percentChange(now: number, before: number | null | undefined): number | null {
	if (before === null || before === undefined || before === 0) return null;
	return Math.round(((now - before) / before) * 1000) / 10;
}

/** A position's move in places, to one place: negative is up the page. None where either is unknown. */
export function positionMove(now: number | null, before: number | null | undefined): number | null {
	if (now === null || before === null || before === undefined) return null;
	return Math.round((now - before) * 10) / 10;
}

/** A rate of clicks, as a percentage to one place; a dash with no impression. */
export const formatCtr = (ctr: number | null) =>
	ctr === null ? "–" : `${(Math.round(ctr * 1000) / 10).toLocaleString("en")}%`;

/** An average position, to one place; a dash with no impression. */
export const formatPosition = (position: number | null) =>
	position === null ? "–" : (Math.round(position * 10) / 10).toFixed(1);

/** A move in places, signed: `▲ 1.2` up the page, `▼ 0.4` down it. */
export function formatMove(move: number | null): { text: string; better: boolean | null } {
	if (move === null) return { text: "–", better: null };
	if (move === 0) return { text: "0", better: null };
	// A lower position is higher on the page: better.
	return { text: `${move < 0 ? "▲" : "▼"} ${Math.abs(move).toFixed(1)}`, better: move < 0 };
}

/** A percent change, signed; a dash where there was nothing to compare. */
export const formatChange = (change: number | null) =>
	change === null ? "–" : `${change > 0 ? "+" : ""}${change.toLocaleString("en")}%`;

const DEVICES: Record<string, string> = { DESKTOP: "Desktop", MOBILE: "Mobile", TABLET: "Tablet" };

/** A page's address without its scheme, as a row has room for. */
export const shortPage = (url: string) => url.replace(/^https?:\/\//u, "");

/** A day of Search Console's, `YYYY-MM-DD`, as a person reads it: Dec 10. */
export const formatSearchDay = (day: string) =>
	new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(
		new Date(`${day}T00:00:00Z`),
	);

/** A row's value as a person reads it: a country by name and flag, a device by name, a page without its scheme, a day. */
export function rowLabel(tab: SearchTab | "date", key: string | null): string {
	if (key === null || key === "") return tab === "country" ? "Unknown" : "(none)";
	if (tab === "country") return label("country", key);
	if (tab === "device") return DEVICES[key] ?? key;
	if (tab === "page" || tab === "ai") return shortPage(key);
	if (tab === "date") return formatSearchDay(key);
	return key;
}

/** What the figures cover: "Dec 4 to Dec 10". */
export const daysSaid = (days: { from: string; to: string } | null) =>
	days ? `${formatSearchDay(days.from)} to ${formatSearchDay(days.to)}` : "";

/** The headline figures, each with its move against the days before, as the Search card and page show them; no position for AI Overviews. */
export function headline(results: SearchAnswer) {
	const now = results.totals;
	const before = results.previous_totals;
	if (!now) return [];
	const figures = [
		{
			key: "clicks",
			label: "Clicks",
			value: formatCount(now.clicks),
			change: before ? percentChange(now.clicks, before.clicks) : undefined,
			increaseIsBad: false,
		},
		{
			key: "impressions",
			label: "Impressions",
			value: formatCount(now.impressions),
			change: before ? percentChange(now.impressions, before.impressions) : undefined,
			increaseIsBad: false,
		},
		{
			key: "ctr",
			label: "CTR",
			value: formatCtr(now.ctr),
			change: before && now.ctr !== null ? percentChange(now.ctr, before.ctr) : undefined,
			increaseIsBad: false,
		},
		{
			key: "position",
			label: "Avg. position",
			value: formatPosition(now.position),
			// A lower position is better: a rise is bad.
			change: before ? percentChange(now.position ?? 0, before.position) : undefined,
			increaseIsBad: true,
		},
	] as const;
	// Google gives AI Overviews and AI Mode no position.
	return results.scope === "generative_ai"
		? figures.filter((figure) => figure.key !== "position")
		: figures;
}

/** Each day's figures, the latest first, as the AI Overviews tab's rows by day are. */
export function dayRows(results: SearchAnswer): SearchRow[] {
	return results.daily
		.toSorted((a, b) => (a.date < b.date ? 1 : -1))
		.map(({ date, ...figures }) => ({ key: date, ...figures, previous: null, landing: null }));
}

/** Each day's clicks over the days read, a day with no row a zero. */
export function dailyClicks(results: SearchAnswer): number[] {
	if (!results.days) return [];
	const byDay = new Map(results.daily.map((day) => [day.date, day.clicks]));
	const out: number[] = [];
	for (
		let day = results.days.from;
		day <= results.days.to;
		day = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
	) {
		out.push(byDay.get(day) ?? 0);
	}
	return out;
}

/** The note every breakdown carries: why its rows add up to less than the totals. */
export const WITHHELD =
	"Google leaves out rare queries to protect searchers' privacy, so the rows add up to less than the totals above, which count every search. Position is averaged by impressions.";

export const DOCS = "https://plovent.com/docs/search";

/** The note under AI Overviews' rows: what Google gives of them, and what it doesn't. */
export const AI_NOTE =
	"AI Overviews and AI Mode together, as Google reports them, from May 18, 2026: the clicks and impressions of links to the site shown in them. Google gives no position and no queries for them, and their clicks are among the totals above.";

/** A page's Google organic sessions and the conversions credited to them, by the page's address. */
export type Landings = Map<string, { sessions: number; conversions: number }>;

/** Each page's landing, by its address, from an answer asked with a goal. */
export function landingsOf(results: SearchAnswer | null | undefined): Landings | null {
	if (!results || results.status !== "ok" || !results.landing) return null;
	const landings: Landings = new Map();
	for (const row of results.rows) {
		if (row.key !== null && row.landing) landings.set(row.key, row.landing);
	}
	return landings;
}

/** A search finding, as `search_opportunities` answers one. */
export type SearchFinding = NonNullable<
	AnswerTo<{ kind: "search_opportunities" }>["results"]
>["findings"][number];

/** A file or a folder a site never serves, or another platform's: what scanners ask any host for. */
const PROBED: readonly RegExp[] = [
	/(?:^|\/)\.(?:env|git|svn|hg|aws|ssh|vscode|idea|docker|kube|npmrc|ds_store|ht(?:access|passwd))(?:[./_-]|$)/iu,
	/(?:^|\/)wp-(?:admin|login|content|includes|config|json|cron)(?:[./]|$)/iu,
	/(?:^|\/)(?:xmlrpc|phpinfo|eval-stdin|wlwmanifest)\.\w+$/iu,
	/(?:^|\/)(?:phpmyadmin|cgi-bin|actuator|server-status|vendor\/phpunit)(?:\/|$)/iu,
];

/** Whether a path is one scanners try on every host (`/.env`, `/.git/config`), so no page of the site's to mend. */
export const scannerProbe = (path: string): boolean => PROBED.some((probe) => probe.test(path));
