/**
 * The `search_performance` question (API.md §5.72): Search Console's
 * clicks, impressions, CTR and position for one connected property's search
 * type, by day or by query, page, country or device, against the days
 * before, read from the tables its daily read writes. Of pages and queries,
 * never visitors: nothing here joins a query to a person, a session or an
 * event.
 *
 * - **The days end where the data does.** Search Console's final data lags
 *   about three days: a window that ends later is moved back to end on the
 *   last day the property's tables hold, its length kept, and the answer
 *   says which days it read.
 * - **One property at a time**: a domain property and a URL-prefix one of
 *   the same site count the same clicks, so several are never summed.
 * - **Position is weighted by impressions** in every total and row
 *   (`@plovent/query`'s `metricsOf`), never a plain average.
 * - **Totals are `by_date`'s**: a breakdown's rows add up to less, as
 *   Google withholds rare queries.
 * - **AI Overviews and AI Mode** (`scope: "generative_ai"`) are read from
 *   their own tables (`search_ai_*`), `web` only, by page, day, country or
 *   device: Google gives them clicks, impressions and CTR, no position and
 *   no query, so every position said is null and a query is refused.
 * - **Landing conversions join by page alone.** With a goal, each page's
 *   Google organic sessions and the conversions credited to them
 *   (`attribution`'s `google_organic_landing`, §5.70) are read over the same
 *   Pacific days and set beside its clicks by host and path; a query is
 *   never credited, as no referrer carries one.
 *
 * And `search_opportunities`: the property's search findings (low CTR on
 * the first pages, striking distance, falling pages), each naming its query
 * and page, by `@plovent/query`'s `SEARCH_OPPORTUNITY_RULES`.
 */

import {
	addSums,
	type AttributionRead,
	countryAlpha2,
	fallingPagesSql,
	landingKeyOf,
	lowCtrSql,
	metricsOf,
	type QueryPlan,
	SEARCH_OPPORTUNITIES_MAX,
	SEARCH_OPPORTUNITY_RULES,
	type SearchMetrics,
	type SearchOpportunityType,
	type SearchScope,
	type SearchSums,
	searchDaysSql,
	searchRowsSql,
	strikingDistanceSql,
	sumsOf,
} from "@plovent/query";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	GENERATIVE_AI,
	GENERATIVE_AI_FIRST_DAY,
	GENERATIVE_AI_SEARCH_TYPE,
	HISTORY_DAYS,
	SEARCH_AI_TABLES,
	SEARCH_ANALYTICS_TABLES,
	type SearchConnection,
	shiftDay,
} from "@plovent/warehouse/search";
import * as v from "valibot";
import { invalid } from "./errors.ts";
import { type Answering, ask, settingOf, type WholeQuestion } from "./question.ts";
import {
	Attribution,
	type SearchOpportunitiesQuestion,
	type SearchPerformanceQuestion,
} from "./schema.ts";
import { windowOf } from "./time.ts";

/** What the question reads a project's Search Console with: its connections, and the tables made. */
export interface SearchReader {
	connections(): Promise<readonly SearchConnection[]>;
	tables(): Promise<readonly WarehouseTableRef[]>;
}

type Dimension = NonNullable<SearchPerformanceQuestion["dimension"]>;
type Scope = NonNullable<SearchPerformanceQuestion["scope"]>;
type Status = "ok" | "not_read" | "not_connected" | "not_configured";

interface Days {
	from: string;
	to: string;
}

/** A page's Google organic sessions and the conversions credited to them. */
interface Landing {
	sessions: number;
	conversions: number;
}

/** A row of the answer: its value and metrics, the days before's where asked, its landing's where asked. */
interface Row extends SearchMetrics {
	key: string | null;
	previous: SearchMetrics | null;
	landing: Landing | null;
}

/** Search Console's days are Pacific: the conversions set beside them are counted over the same days. */
const SEARCH_ZONE = "America/Los_Angeles";

/** The landing pages credited, at most: an `attribution` question's most rows. */
const LANDINGS_READ = 1000;

/** The days a window covers, at least one: a day is Search Console's least. */
const DAY_MS = 86_400_000;

/** An instant's day in a zone, `YYYY-MM-DD`. */
function dayIn(ms: number, zone: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));
}

/**
 * What AI Overviews and AI Mode's figures can't be asked: another search
 * type than `web`, a query (Google gives none), a page's queries, or a
 * goal's conversions (a visit from an AI Overview comes from Google as one
 * from its other results does, so none can be credited to it alone).
 */
function refuseGenerativeAi(question: SearchPerformanceQuestion, dimension: Dimension): void {
	if (question.search_type !== undefined && question.search_type !== GENERATIVE_AI_SEARCH_TYPE) {
		throw invalid(
			"invalid_value",
			'AI Overviews and AI Mode\'s figures are read for `web` alone: ask `scope: "generative_ai"` without `search_type`',
			"search_type",
		);
	}
	if (dimension === "query" || question.query !== undefined) {
		throw invalid(
			"invalid_value",
			"Google gives AI Overviews and AI Mode's figures by page, date, country and device, never by query",
			dimension === "query" ? "dimension" : "query",
		);
	}
	for (const attr of ["page", "path"] as const) {
		if (question[attr] !== undefined) {
			throw invalid(
				"invalid_value",
				`\`${attr}\` keeps to a page's queries, which Google doesn't give for AI Overviews and AI Mode: search pages with \`search\``,
				attr,
			);
		}
	}
	if (question.conversion_goal !== undefined) {
		throw invalid(
			"invalid_value",
			"A visit from an AI Overview or AI Mode reaches the site from Google as one from its other results does, so no conversion is credited to them alone: ask `conversion_goal` without `scope`",
			"conversion_goal",
		);
	}
}

/** Which filters go with which dimension: a query's pages, or a page's queries; a goal with pages alone. */
function refuseFilters(question: SearchPerformanceQuestion, dimension: Dimension): void {
	if (question.query !== undefined && dimension !== "page") {
		throw invalid(
			"invalid_value",
			'`query` keeps to a query\'s rows by page: ask it with `dimension: "page"`',
			"query",
		);
	}
	for (const attr of ["page", "path"] as const) {
		if (question[attr] !== undefined && dimension !== "query") {
			throw invalid(
				"invalid_value",
				`\`${attr}\` keeps to a page's rows by query: ask it with \`dimension: "query"\``,
				attr,
			);
		}
	}
	if (question.page !== undefined && question.path !== undefined) {
		throw invalid("invalid_value", "`page` and `path` each name the page: give one", "path");
	}
	if (
		question.conversion_goal !== undefined &&
		(dimension !== "page" || question.query !== undefined)
	) {
		throw invalid(
			"invalid_value",
			'`conversion_goal` credits landing pages: ask it with `dimension: "page"` and no `query`, as a search query is never credited with a conversion',
			"conversion_goal",
		);
	}
}

/** The connection asked for, by its property or its id; else the first connected. */
function chosen(
	connections: readonly SearchConnection[],
	asked: string | undefined,
): SearchConnection | undefined {
	if (asked === undefined) {
		return [...connections].sort((a, b) => a.created_at - b.created_at)[0];
	}
	const found = connections.find((one) => one.property === asked || one.id === asked);
	if (!found) {
		throw invalid(
			"invalid_value",
			`\`${asked}\` is not a connected property; these are: ${connections.map((one) => `\`${one.property}\``).join(", ")}`,
			"property",
		);
	}
	return found;
}

/** Each day's totals' table: `search_ai_by_date` for AI Overviews and AI Mode. */
const daysTableOf = (scope: Scope) =>
	scope === GENERATIVE_AI ? SEARCH_AI_TABLES.ai_by_date.name : SEARCH_ANALYTICS_TABLES.by_date.name;

/** The table a breakdown's rows are read from: `by_query_page` for a query's pages or a page's queries. */
function tableOf(
	question: SearchPerformanceQuestion,
	dimension: Exclude<Dimension, "date">,
	scope: Scope = "overall",
) {
	if (scope === GENERATIVE_AI) {
		return SEARCH_AI_TABLES[`ai_by_${dimension as Exclude<Dimension, "date" | "query">}`].name;
	}
	const paired =
		question.query !== undefined || question.page !== undefined || question.path !== undefined;
	return paired
		? SEARCH_ANALYTICS_TABLES.by_query_page.name
		: SEARCH_ANALYTICS_TABLES[`by_${dimension}`].name;
}

interface Known {
	property?: string | null;
	properties?: string[];
	last_day?: string | null;
}

/** The connection a question reads and the tables made, or why it cannot be read. */
type Resolved =
	| { ok: false; status: Exclude<Status, "ok">; detail: string; known: Known }
	| {
			ok: true;
			connection: SearchConnection;
			known: { property: string; properties: string[]; last_day: string };
			/** The last day the search type's tables hold. */
			last: string;
			/** Each table made, by its SQL name: its location. */
			tables: Map<string, string>;
	  };

/** The property a question reads, with its search type read and a day of it read. */
async function resolve(
	answering: Answering,
	asked: string | undefined,
	searchType: SearchConnection["search_types"][number],
	scope: Scope = "overall",
): Promise<Resolved> {
	const reader = answering.search;
	if (!reader) {
		return {
			ok: false,
			status: "not_configured",
			detail:
				"Search Console connections need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound",
			known: {},
		};
	}
	const connections = await reader.connections();
	if (connections.length === 0) {
		return {
			ok: false,
			status: "not_connected",
			detail:
				"No Search Console property is connected: connect one on the Connections page, or with `POST /v0/search_console`",
			known: {},
		};
	}
	const connection = chosen(connections, asked) as SearchConnection;
	const properties = connections.map((one) => one.property);
	const ai = scope === GENERATIVE_AI;
	const last = connection.read_through[ai ? GENERATIVE_AI : searchType] ?? null;
	const known = { property: connection.property, properties, last_day: last };
	if (!connection.search_types.includes(searchType)) {
		return {
			ok: false,
			status: "not_read",
			detail: `${connection.property}'s \`${searchType}\` results are not read: add it to the connection's search types`,
			known,
		};
	}
	const tables = new Map((await reader.tables()).map((table) => [table.name, table.location]));
	if (last === null || !tables.has(daysTableOf(scope))) {
		return {
			ok: false,
			status: "not_read",
			detail:
				connection.status === "needs_setup" && connection.setup
					? `${connection.property} is not read yet: ${connection.setup.message}. ${connection.setup.fix}`
					: ai
						? `${connection.property}'s AI Overviews and AI Mode figures are not read yet: they are read from ${GENERATIVE_AI_FIRST_DAY}, after its search results, within the hour or two after a first read`
						: `${connection.property} is not read yet: its first read takes a few minutes, and reaches back 16 months over the hour after`,
			known,
		};
	}
	return { ok: true, connection, known: { ...known, last_day: last }, last, tables };
}

/** SQL run as it is, over Search Console's tables: its rows. */
const runOf = (answering: Answering) => async (sql: string) =>
	(await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as QueryPlan)).rows;

export async function askSearchPerformance(
	question: SearchPerformanceQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const scopeAsked: Scope = question.scope ?? "overall";
	const ai = scopeAsked === GENERATIVE_AI;
	const dimension: Dimension = question.dimension ?? (ai ? "page" : "query");
	if (ai) refuseGenerativeAi(question, dimension);
	else refuseFilters(question, dimension);
	// `all` is what Google keeps: 16 months.
	const given =
		question.window?.from === "all"
			? { ...question.window, from: `-${HISTORY_DAYS}d` }
			: question.window;
	const window = windowOf(given, "-28d", setting.clock);
	const meta = {
		window: { from: window.from.toISOString(), to: window.to.toISOString() },
		timezone: setting.zone.name,
	};
	if (question.dry_run) return { kind: "search_performance", results: null, meta };
	const searchType = question.search_type ?? "web";
	const said = (status: Status, detail: string | null, more: Known = {}) => ({
		kind: "search_performance",
		results: {
			status,
			detail,
			property: null,
			properties: [],
			search_type: searchType,
			scope: scopeAsked,
			dimension,
			days: null,
			previous_days: null,
			last_day: null,
			totals: null,
			previous_totals: null,
			daily: [],
			rows: [],
			table: null,
			landing: null,
			...more,
		},
		meta,
	});
	const found = await resolve(answering, question.property, searchType, scopeAsked);
	if (!found.ok) return said(found.status, found.detail, found.known);
	const { connection, known, last, tables } = found;
	const daily = tables.get(daysTableOf(scopeAsked)) as string;
	// AI Overviews and AI Mode have no position: every metric said without one.
	const figures = (sums: SearchSums) => metricsOf(sums, !ai);

	// As many whole days as the window (`-7d`, from the start of the day a week ago to now, is
	// seven), ending on its last day or the last one read, whichever is earlier. A day short by
	// a change of clocks is a day.
	const length = Math.min(
		HISTORY_DAYS,
		Math.max(1, Math.floor((window.to.getTime() - window.from.getTime()) / DAY_MS + 0.05)),
	);
	const asked = dayIn(window.to.getTime() - 1, setting.zone.name);
	const to = asked < last ? asked : last;
	const days: Days = { from: shiftDay(to, -(length - 1)), to };
	const compare = question.compare !== false;
	const previousDays: Days | null = compare
		? { from: shiftDay(days.from, -length), to: shiftDay(days.from, -1) }
		: null;
	const scope = (span: Days): SearchScope => ({
		property: connection.property,
		searchType,
		from: span.from,
		to: span.to,
		...(ai ? { positioned: false } : {}),
	});
	const run = runOf(answering);

	const table =
		dimension === "date" ? daysTableOf(scopeAsked) : tableOf(question, dimension, scopeAsked);
	const location = tables.get(table);
	const limit = question.limit ?? 100;
	const rowsAsk = (span: Days, keys?: readonly string[]) => ({
		...scope(span),
		dimension: dimension as Exclude<Dimension, "date">,
		...(question.query !== undefined ? { query: question.query } : {}),
		...(question.page !== undefined ? { page: question.page } : {}),
		...(question.path !== undefined ? { path: question.path } : {}),
		...(question.search !== undefined ? { search: question.search } : {}),
		...(keys ? { keys } : {}),
		limit,
	});
	const [dayRows, current, landing] = await Promise.all([
		run(
			searchDaysSql(daily, scope(previousDays ? { from: previousDays.from, to: days.to } : days)),
		),
		dimension === "date" || location === undefined
			? Promise.resolve([])
			: run(searchRowsSql(location, rowsAsk(days))),
		question.conversion_goal
			? landingsOf(question.conversion_goal, days, answering)
			: Promise.resolve(null),
	]);
	const inDays = (span: Days) => (row: Record<string, unknown>) =>
		String(row.date) >= span.from && String(row.date) <= span.to;
	const dailyNow = dayRows
		.filter(inDays(days))
		.map((row) => ({ date: String(row.date), ...figures(sumsOf(row)) }));
	const totals = figures(addSums(dayRows.filter(inDays(days)).map(sumsOf)));
	const previousTotals = previousDays
		? figures(addSums(dayRows.filter(inDays(previousDays)).map(sumsOf)))
		: null;

	let rows: Row[];
	if (dimension === "date") {
		rows = dailyNow
			.toSorted((a, b) => (a.date < b.date ? 1 : -1))
			.slice(0, limit)
			.map(({ date, ...metrics }) => ({ key: date, ...metrics, previous: null, landing: null }));
	} else {
		const keys = current.map((row) => String(row.key));
		const before =
			previousDays && location !== undefined && keys.length > 0
				? await run(searchRowsSql(location, rowsAsk(previousDays, keys)))
				: [];
		const earlier = new Map(before.map((row) => [String(row.key), figures(sumsOf(row))]));
		rows = current.map((row) => {
			const key = row.key === null || row.key === undefined ? null : String(row.key);
			// A page's landing: its host and path, as a session's entry is named.
			const landed = landing && key !== null ? landingKeyOf(key) : null;
			return {
				key: dimension === "country" ? countryAlpha2(key) : key,
				...figures(sumsOf(row)),
				previous: previousDays ? (earlier.get(String(key)) ?? figures(addSums([]))) : null,
				landing: landing
					? ((landed === null ? undefined : landing.pages.get(landed)) ?? {
							sessions: 0,
							conversions: 0,
						})
					: null,
			};
		});
	}
	return {
		kind: "search_performance",
		results: {
			status: "ok" as Status,
			detail: null,
			...known,
			search_type: searchType,
			scope: scopeAsked,
			dimension,
			days,
			previous_days: previousDays,
			totals,
			previous_totals: previousTotals,
			daily: dailyNow,
			rows,
			table: location === undefined ? null : table,
			landing: landing
				? {
						model: landing.model,
						lookback_days: landing.lookback_days,
						sessions: landing.sessions,
						conversions: landing.conversions,
						more: landing.more,
					}
				: null,
		},
		meta,
	};
}

/**
 * Each landing page's Google organic sessions over the days, and the goal's
 * conversions in those days credited to them under the project's model and
 * lookback: an `attribution` question by `google_organic_landing` over the
 * same Pacific days as Search Console's. Every other session is still a
 * touch, so it keeps its share of the credit.
 */
async function landingsOf(
	goal: NonNullable<SearchPerformanceQuestion["conversion_goal"]>,
	days: Days,
	answering: Answering,
) {
	const question = v.parse(Attribution, {
		kind: "attribution",
		window: { from: days.from, to: days.to },
		timezone: SEARCH_ZONE,
		conversion_goal: goal,
		breakdown: "google_organic_landing",
		value_property: null,
		limit: LANDINGS_READ,
	});
	const answered = (await ask(question as WholeQuestion, answering)) as {
		results: AttributionRead;
	};
	const results = answered.results;
	const model = results.order_by.model;
	const pages = new Map<string, Landing>();
	let sessions = 0;
	let conversions = 0;
	for (const row of results.rows) {
		if (row.breakdown_value === null) continue;
		const credited = row[model].conversions;
		pages.set(row.breakdown_value, { sessions: row.sessions, conversions: credited });
		sessions += row.sessions;
		conversions += credited;
	}
	const round = (n: number) => Math.round(n * 1e6) / 1e6;
	return {
		model,
		lookback_days: results.lookback_days,
		sessions: round(sessions),
		conversions: round(conversions),
		more: results.has_more,
		pages,
	};
}

// ---- search_opportunities --------------------------------------------------------------

/** A finding: its type, its query and page, its days and figures, and its sentence. */
interface Finding extends SearchMetrics {
	type: SearchOpportunityType;
	query: string | null;
	page: string;
	days: Days;
	previous: SearchMetrics | null;
	sentence: string;
}

const counted = new Intl.NumberFormat("en");
const dayFormat = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	timeZone: "UTC",
});
const daySaid = (day: string) => dayFormat.format(new Date(`${day}T00:00:00Z`));
const percent = (share: number) => `${(Math.round(share * 1000) / 10).toLocaleString("en")}%`;
const place = (position: number | null) => (position === null ? "–" : position.toFixed(1));

/** A finding said with its numbers: Plovent's sentence, the same in the app and to an agent. */
function sentenceOf(finding: Omit<Finding, "sentence">): string {
	const days = `the ${SEARCH_OPPORTUNITY_RULES[finding.type].days} days to ${daySaid(finding.days.to)}`;
	if (finding.type === "low_ctr") {
		return `"${finding.query}" showed ${finding.page} ${counted.format(finding.impressions)} times in ${days}, at position ${place(finding.position)}, and was clicked ${percent(finding.ctr ?? 0)} of the time: its title and description may not answer the search.`;
	}
	if (finding.type === "striking_distance") {
		return `${finding.page} ranks ${place(finding.position)} for "${finding.query}", seen ${counted.format(finding.impressions)} times in ${days}: strengthening the page for it could move it up the first page.`;
	}
	const before = finding.previous?.clicks ?? 0;
	return `${finding.page} had ${counted.format(finding.clicks)} clicks from Google in ${days}, down ${percent(before > 0 ? (before - finding.clicks) / before : 0)} from ${counted.format(before)} in the ${SEARCH_OPPORTUNITY_RULES.falling_page.days} days before.`;
}

/**
 * Search findings (§5.72): one property's query and page pairs with low CTR
 * on the first pages over the last seven days read, those in striking
 * distance over the last 28, and pages whose clicks fell against the 28
 * before; the most impressions first, at most 20. A pair with low CTR is
 * said once, as that, its days being the latest.
 */
export async function askSearchOpportunities(
	question: SearchOpportunitiesQuestion,
	answering: Answering,
): Promise<unknown> {
	const searchType = question.search_type ?? "web";
	const limit = Math.min(question.limit ?? SEARCH_OPPORTUNITIES_MAX, SEARCH_OPPORTUNITIES_MAX);
	const said = (
		status: Status,
		detail: string | null,
		known: Known = {},
		findings: Finding[] = [],
		more = 0,
	) => ({
		kind: "search_opportunities",
		results: {
			status,
			detail,
			property: null,
			properties: [],
			search_type: searchType,
			last_day: null,
			rules: SEARCH_OPPORTUNITY_RULES,
			...known,
			findings,
			more,
		},
		meta: {},
	});
	if (question.dry_run) return { kind: "search_opportunities", results: null, meta: {} };
	const found = await resolve(answering, question.property, searchType);
	if (!found.ok) return said(found.status, found.detail, found.known);
	const { connection, known, last, tables } = found;
	const run = runOf(answering);
	const span = (days: number): Days => ({ from: shiftDay(last, -(days - 1)), to: last });
	const scope = (days: Days): SearchScope => ({
		property: connection.property,
		searchType,
		...days,
	});
	const rules = SEARCH_OPPORTUNITY_RULES;
	const pairs = tables.get(SEARCH_ANALYTICS_TABLES.by_query_page.name);
	const pages = tables.get(SEARCH_ANALYTICS_TABLES.by_page.name);
	const lowDays = span(rules.low_ctr.days);
	const nearDays = span(rules.striking_distance.days);
	const fallDays = span(rules.falling_page.days);
	const fallBefore = shiftDay(fallDays.from, -rules.falling_page.days);
	const most = SEARCH_OPPORTUNITIES_MAX;
	const [low, near, falling] = await Promise.all([
		pairs ? run(lowCtrSql(pairs, scope(lowDays), most)) : Promise.resolve([]),
		// As many more as low CTR may take, so a pair said there leaves the rest their 20.
		pairs ? run(strikingDistanceSql(pairs, scope(nearDays), most * 2)) : Promise.resolve([]),
		pages ? run(fallingPagesSql(pages, scope(fallDays), fallBefore, most)) : Promise.resolve([]),
	]);
	const pairOf = (row: Record<string, unknown>) => `${String(row.query)}\n${String(row.page)}`;
	const lowPairs = new Set(low.map(pairOf));
	const made = (
		type: SearchOpportunityType,
		row: Record<string, unknown>,
		days: Days,
		previous: SearchSums | null = null,
	): Finding => {
		const finding = {
			type,
			query: type === "falling_page" ? null : String(row.query),
			page: String(row.page),
			days,
			...metricsOf(sumsOf(row)),
			previous: previous ? metricsOf(previous) : null,
		};
		return { ...finding, sentence: sentenceOf(finding) };
	};
	const all = [
		...low.map((row) => made("low_ctr", row, lowDays)),
		...near
			.filter((row) => !lowPairs.has(pairOf(row)))
			.slice(0, most)
			.map((row) => made("striking_distance", row, nearDays)),
		...falling.map((row) =>
			made(
				"falling_page",
				row,
				fallDays,
				sumsOf({
					clicks: row.previous_clicks,
					impressions: row.previous_impressions,
					position_weight: row.previous_position_weight,
				}),
			),
		),
	].toSorted(
		(a, b) =>
			b.impressions - a.impressions ||
			b.clicks - a.clicks ||
			(a.query ?? "").localeCompare(b.query ?? "") ||
			a.page.localeCompare(b.page),
	);
	return said("ok", null, known, all.slice(0, limit), Math.max(0, all.length - limit));
}
