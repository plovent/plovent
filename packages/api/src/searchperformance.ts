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
 */

import {
	addSums,
	countryAlpha2,
	metricsOf,
	type QueryPlan,
	type SearchMetrics,
	type SearchScope,
	searchDaysSql,
	searchRowsSql,
	sumsOf,
} from "@plovent/query";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	HISTORY_DAYS,
	SEARCH_ANALYTICS_TABLES,
	type SearchConnection,
	shiftDay,
} from "@plovent/warehouse/search";
import { invalid } from "./errors.ts";
import { type Answering, settingOf } from "./question.ts";
import type { SearchPerformanceQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

/** What the question reads a project's Search Console with: its connections, and the tables made. */
export interface SearchReader {
	connections(): Promise<readonly SearchConnection[]>;
	tables(): Promise<readonly WarehouseTableRef[]>;
}

type Dimension = NonNullable<SearchPerformanceQuestion["dimension"]>;
type Status = "ok" | "not_read" | "not_connected" | "not_configured";

interface Days {
	from: string;
	to: string;
}

/** A row of the answer: its value and metrics, and the days before's where asked. */
interface Row extends SearchMetrics {
	key: string | null;
	previous: SearchMetrics | null;
}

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

/** Which filters go with which dimension: a query's pages, or a page's queries. */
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

/** The table a breakdown's rows are read from: `by_query_page` for a query's pages or a page's queries. */
function tableOf(question: SearchPerformanceQuestion, dimension: Exclude<Dimension, "date">) {
	const paired =
		question.query !== undefined || question.page !== undefined || question.path !== undefined;
	return paired
		? SEARCH_ANALYTICS_TABLES.by_query_page.name
		: SEARCH_ANALYTICS_TABLES[`by_${dimension}`].name;
}

export async function askSearchPerformance(
	question: SearchPerformanceQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const dimension: Dimension = question.dimension ?? "query";
	refuseFilters(question, dimension);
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
	const said = (
		status: Status,
		detail: string | null,
		more: { property?: string | null; properties?: string[]; last_day?: string | null } = {},
	) => ({
		kind: "search_performance",
		results: {
			status,
			detail,
			property: null,
			properties: [],
			search_type: searchType,
			dimension,
			days: null,
			previous_days: null,
			last_day: null,
			totals: null,
			previous_totals: null,
			daily: [],
			rows: [],
			table: null,
			...more,
		},
		meta,
	});
	const reader = answering.search;
	if (!reader) {
		return said(
			"not_configured",
			"Search Console connections need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound",
		);
	}
	const connections = await reader.connections();
	if (connections.length === 0) {
		return said(
			"not_connected",
			"No Search Console property is connected: connect one on the Connections page, or with `POST /v0/search_console`",
		);
	}
	const connection = chosen(connections, question.property) as SearchConnection;
	const properties = connections.map((one) => one.property);
	const last = connection.read_through[searchType] ?? null;
	const known = { property: connection.property, properties, last_day: last };
	if (!connection.search_types.includes(searchType)) {
		return said(
			"not_read",
			`${connection.property}'s \`${searchType}\` results are not read: add it to the connection's search types`,
			known,
		);
	}
	const tables = new Map((await reader.tables()).map((table) => [table.name, table.location]));
	const daily = tables.get(SEARCH_ANALYTICS_TABLES.by_date.name);
	if (last === null || daily === undefined) {
		return said(
			"not_read",
			connection.status === "needs_setup" && connection.setup
				? `${connection.property} is not read yet: ${connection.setup.message}. ${connection.setup.fix}`
				: `${connection.property} is not read yet: its first read takes a few minutes, and reaches back 16 months over the hour after`,
			known,
		);
	}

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
	});
	const run = async (sql: string) =>
		(await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as QueryPlan)).rows;

	const table =
		dimension === "date" ? SEARCH_ANALYTICS_TABLES.by_date.name : tableOf(question, dimension);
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
	const [dayRows, current] = await Promise.all([
		run(
			searchDaysSql(daily, scope(previousDays ? { from: previousDays.from, to: days.to } : days)),
		),
		dimension === "date" || location === undefined
			? Promise.resolve([])
			: run(searchRowsSql(location, rowsAsk(days))),
	]);
	const inDays = (span: Days) => (row: Record<string, unknown>) =>
		String(row.date) >= span.from && String(row.date) <= span.to;
	const dailyNow = dayRows
		.filter(inDays(days))
		.map((row) => ({ date: String(row.date), ...metricsOf(sumsOf(row)) }));
	const totals = metricsOf(addSums(dayRows.filter(inDays(days)).map(sumsOf)));
	const previousTotals = previousDays
		? metricsOf(addSums(dayRows.filter(inDays(previousDays)).map(sumsOf)))
		: null;

	let rows: Row[];
	if (dimension === "date") {
		rows = dailyNow
			.toSorted((a, b) => (a.date < b.date ? 1 : -1))
			.slice(0, limit)
			.map(({ date, ...metrics }) => ({ key: date, ...metrics, previous: null }));
	} else {
		const keys = current.map((row) => String(row.key));
		const before =
			previousDays && location !== undefined && keys.length > 0
				? await run(searchRowsSql(location, rowsAsk(previousDays, keys)))
				: [];
		const earlier = new Map(before.map((row) => [String(row.key), metricsOf(sumsOf(row))]));
		rows = current.map((row) => {
			const key = row.key === null || row.key === undefined ? null : String(row.key);
			return {
				key: dimension === "country" ? countryAlpha2(key) : key,
				...metricsOf(sumsOf(row)),
				previous: previousDays ? (earlier.get(String(key)) ?? metricsOf(addSums([]))) : null,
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
			dimension,
			days,
			previous_days: previousDays,
			totals,
			previous_totals: previousTotals,
			daily: dailyNow,
			rows,
			table: location === undefined ? null : table,
		},
		meta,
	};
}
