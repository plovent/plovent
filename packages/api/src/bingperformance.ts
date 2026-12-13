/**
 * The `bing_performance` question (API.md §5.72): Bing Webmaster Tools'
 * impressions, clicks, CTR and average position for one site, by query,
 * page or day, read from the tables its weekly read writes. Of pages and
 * queries, never visitors: nothing here joins a query to a person, a
 * session or an event.
 *
 * - **The days end where the data does.** Bing updates its figures once a
 *   week: a window that ends later is moved back to end on the latest day
 *   the site's tables hold, its length kept, and the answer says which
 *   days it read.
 * - **One site at a time**: each site Bing lists is read apart.
 * - **Position is Bing's own average**, weighted by impressions over days
 *   (`@plovent/query`'s `bingMetricsOf`), never a plain average.
 * - **Totals are the top rows'**: Bing lists its top queries and pages
 *   alone, so they add up to less than the site's whole.
 */

import {
	addBingSums,
	bingDaysSql,
	bingMetricsOf,
	bingRowsSql,
	bingSumsOf,
	type QueryPlan,
} from "@plovent/query";
import { BING_TABLES, siteKey } from "@plovent/warehouse/bing";
import { invalid } from "./errors.ts";
import { type Answering, settingOf } from "./question.ts";
import type { BingPerformanceQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";

type Dimension = NonNullable<BingPerformanceQuestion["dimension"]>;
type Status = "ok" | "not_read" | "not_connected" | "not_configured";

const DAY_MS = 86_400_000;
/** Every day kept, for `all`: Bing answers six months a read, and the tables keep what it drops. */
const ALL_DAYS = 3_660;

const dayIn = (ms: number, zone: string) =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));

const shiftDay = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** SQL run as it is, over Bing's tables: its rows. */
const runOf = (answering: Answering) => async (sql: string) =>
	(await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as QueryPlan)).rows;

export async function askBingPerformance(
	question: BingPerformanceQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering);
	const dimension: Dimension = question.dimension ?? "query";
	const given =
		question.window?.from === "all"
			? { ...question.window, from: `-${ALL_DAYS}d` }
			: question.window;
	const window = windowOf(given, "-28d", setting.clock);
	const meta = {
		window: { from: window.from.toISOString(), to: window.to.toISOString() },
		timezone: setting.zone.name,
	};
	if (question.dry_run) return { kind: "bing_performance", results: null, meta };
	const said = (status: Status, detail: string | null, more: object = {}) => ({
		kind: "bing_performance",
		results: {
			status,
			detail,
			site: null,
			sites: [],
			dimension,
			days: null,
			last_day: null,
			totals: null,
			daily: [],
			rows: [],
			table: null,
			...more,
		},
		meta,
	});
	const reader = answering.bing;
	if (!reader)
		return said(
			"not_configured",
			"Bing Webmaster Tools connections need the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound",
		);
	const connections = [...(await reader.connections())].sort((a, b) => a.created_at - b.created_at);
	if (connections.length === 0)
		return said(
			"not_connected",
			"No Bing Webmaster Tools key is connected: connect one on the Connections page, or with `POST /v0/bing_webmaster`",
		);
	const sites = [...new Set(connections.flatMap((one) => one.read_sites))];
	const asked = question.site;
	const site =
		asked === undefined ? sites[0] : sites.find((one) => siteKey(one) === siteKey(asked));
	if (asked !== undefined && site === undefined) {
		throw invalid(
			"invalid_value",
			`\`${asked}\` is not a site read; these are: ${sites.map((one) => `\`${one}\``).join(", ") || "none yet"}`,
			"site",
		);
	}
	const owner = connections.find((one) => site !== undefined && one.read_sites.includes(site));
	const last = site === undefined ? null : (owner?.read_through[site] ?? null);
	const table = dimension === "page" ? BING_TABLES.page_stats.name : BING_TABLES.query_stats.name;
	const location = new Map((await reader.tables()).map((one) => [one.name, one.location])).get(
		table,
	);
	if (site === undefined || last === null || location === undefined) {
		const setup = connections.find((one) => one.setup)?.setup;
		return said(
			"not_read",
			setup
				? `Bing Webmaster Tools is not read yet: ${setup.message}. ${setup.fix}`
				: "Bing Webmaster Tools is not read yet: its first read takes a few minutes after the key is connected",
			{ site: site ?? null, sites },
		);
	}

	const length = Math.min(
		ALL_DAYS,
		Math.max(1, Math.floor((window.to.getTime() - window.from.getTime()) / DAY_MS + 0.05)),
	);
	const askedTo = dayIn(window.to.getTime() - 1, setting.zone.name);
	const to = askedTo < last ? askedTo : last;
	const days = { from: shiftDay(to, -(length - 1)), to };
	const scope = { site, ...days };
	const run = runOf(answering);
	const limit = question.limit ?? 100;
	const [dayRows, keyed] = await Promise.all([
		run(bingDaysSql(location, scope)),
		dimension === "date"
			? Promise.resolve([])
			: run(
					bingRowsSql(location, {
						...scope,
						column: dimension,
						...(question.search !== undefined ? { search: question.search } : {}),
						limit,
					}),
				),
	]);
	const daily = dayRows.map((row) => ({
		date: String(row.date),
		...bingMetricsOf(bingSumsOf(row)),
	}));
	const rows =
		dimension === "date"
			? daily
					.toSorted((a, b) => (a.date < b.date ? 1 : -1))
					.slice(0, limit)
					.map(({ date, ...metrics }) => ({ key: date, ...metrics }))
			: keyed.map((row) => ({ key: String(row.key), ...bingMetricsOf(bingSumsOf(row)) }));
	return {
		kind: "bing_performance",
		results: {
			status: "ok" as Status,
			detail: null,
			site,
			sites,
			dimension,
			days,
			last_day: last,
			totals: bingMetricsOf(addBingSums(dayRows.map(bingSumsOf))),
			daily,
			rows,
			table,
		},
		meta,
	};
}
