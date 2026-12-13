/**
 * Search performance (API.md §5.72): Search Console's clicks, impressions,
 * CTR and position, read from the `search_analytics_*` tables its daily read
 * writes, by day or by query, page, country or device, for one property's
 * search type over a run of Pacific days. The rows are of pages and
 * queries, never of a visitor: nothing here joins one to a person, a
 * session or an event.
 *
 * - **Position is weighted by impressions**, always: each row's
 *   `sum(position * impressions)` is read beside its impressions, and the
 *   position said is their quotient, so a query seen once at position 90
 *   does not weigh what one seen a thousand times at position 2 does. A
 *   plain average of positions is never taken.
 * - **Totals are `by_date`'s**, the only table that counts the queries
 *   Google withholds; a breakdown's rows add up to less.
 * - **AI Overviews and AI Mode's tables** (`search_ai_*`) hold no
 *   position, as Google sends none for them: read with `positioned:
 *   false`, no position is summed and none is said.
 * - **A page is matched by its address**, or by its path where the site's
 *   own analytics names it so: the scheme and host cut, then the query
 *   string and fragment, as PostHog's search reports match one
 *   (`searchAndAiQueries.ts`, MIT).
 */

import { literal } from "./dialect.ts";

/** What a search performance answer is broken down by. */
export const SEARCH_DIMENSIONS = ["date", "query", "page", "country", "device"] as const;
export type SearchDimension = (typeof SEARCH_DIMENSIONS)[number];

/** One property's search type over a run of Pacific days, inclusive, `YYYY-MM-DD`. */
export interface SearchScope {
	property: string;
	searchType: string;
	from: string;
	to: string;
	/** False for a table without a position (AI Overviews and AI Mode's): none is summed. */
	positioned?: boolean;
}

/** A breakdown's rows: one table's, kept to a query, a page or a term, or to the rows named. */
export interface SearchRowsAsk extends SearchScope {
	dimension: Exclude<SearchDimension, "date">;
	/** Only this query's rows (`by_query_page`): the pages it led to. */
	query?: string;
	/** Only this page's rows, by its address as Google reports it (`by_query_page`). */
	page?: string;
	/** Only the rows of pages at this path, any host (`by_query_page`). */
	path?: string;
	/** Only the rows whose value holds this, any case. */
	search?: string;
	/** Only these values: the rows shown, read again over the period before. */
	keys?: readonly string[];
	/** The most rows, by clicks then impressions. */
	limit: number;
}

const scopeSql = (scope: SearchScope) =>
	`property = ${literal(scope.property)} AND search_type = ${literal(scope.searchType)} AND date >= ${literal(scope.from)} AND date <= ${literal(scope.to)}`;

/**
 * The sums every read takes: clicks, impressions, and position times
 * impressions, to weigh it by; no position where the table holds none.
 */
const sumsSql = (scope: SearchScope) =>
	scope.positioned === false
		? "CAST(sum(clicks) AS DOUBLE) AS clicks, CAST(sum(impressions) AS DOUBLE) AS impressions"
		: `CAST(sum(clicks) AS DOUBLE) AS clicks, CAST(sum(impressions) AS DOUBLE) AS impressions,
    CAST(sum(position * impressions) AS DOUBLE) AS position_weight`;

/** Each day's totals, from `by_date` (or `search_ai_by_date`), the only table that counts the queries Google withholds. */
export function searchDaysSql(location: string, scope: SearchScope): string {
	return `SELECT date, ${sumsSql(scope)}
FROM ${location}
WHERE ${scopeSql(scope)}
GROUP BY date
ORDER BY date`;
}

/** A page's path: its scheme and host cut, then its query string and fragment. */
export const PAGE_PATH_SQL =
	"regexp_replace(regexp_replace(page, '^[a-zA-Z]+://[^/]*', ''), '[?#].*$', '')";

/** The paths a path matches as Google reports it: a site's root is reported with or without its slash. */
export const pathsOf = (path: string): string[] => {
	const bare = path.replace(/[?#].*$/u, "");
	const kept = bare === "" ? "/" : bare;
	return kept === "/" ? ["/", ""] : [kept];
};

/** A breakdown's rows: each value's sums, most clicks first, at most `limit`. */
export function searchRowsSql(location: string, ask: SearchRowsAsk): string {
	const column = ask.dimension;
	const where = [scopeSql(ask)];
	if (ask.query !== undefined) where.push(`query = ${literal(ask.query)}`);
	if (ask.page !== undefined) where.push(`page = ${literal(ask.page)}`);
	if (ask.path !== undefined) {
		where.push(`${PAGE_PATH_SQL} IN (${pathsOf(ask.path).map(literal).join(", ")})`);
	}
	if (ask.search !== undefined && ask.search !== "") {
		where.push(`strpos(lower(${column}), ${literal(ask.search.toLowerCase())}) > 0`);
	}
	if (ask.keys !== undefined) {
		where.push(
			ask.keys.length === 0 ? "1 = 0" : `${column} IN (${ask.keys.map(literal).join(", ")})`,
		);
	}
	return `SELECT ${column} AS key, ${sumsSql(ask)}
FROM ${location}
WHERE ${where.join("\n  AND ")}
GROUP BY ${column}
ORDER BY clicks DESC, impressions DESC, key
LIMIT ${Math.max(1, Math.floor(ask.limit))}`;
}

/** Clicks, impressions, CTR and position, as every row and total says them. */
export interface SearchMetrics {
	clicks: number;
	impressions: number;
	/** Clicks over impressions, 0 to 1; null with no impression. */
	ctr: number | null;
	/** Weighted by impressions; null with no impression. */
	position: number | null;
}

/** What a read's row sums, before CTR and position are said. */
export interface SearchSums {
	clicks: number;
	impressions: number;
	position_weight: number;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** A row's sums, read as numbers whatever type the engine answered them in. */
export const sumsOf = (row: Record<string, unknown>): SearchSums => ({
	clicks: num(row.clicks),
	impressions: num(row.impressions),
	position_weight: num(row.position_weight),
});

/** Sums added: what a run of days or of rows totals to. */
export const addSums = (rows: readonly SearchSums[]): SearchSums =>
	rows.reduce(
		(sum, row) => ({
			clicks: sum.clicks + row.clicks,
			impressions: sum.impressions + row.impressions,
			position_weight: sum.position_weight + row.position_weight,
		}),
		{ clicks: 0, impressions: 0, position_weight: 0 },
	);

/**
 * Sums said as metrics: CTR clicks over impressions, position weighted by
 * impressions; null where `positioned` is false, as AI Overviews' is.
 */
export function metricsOf(sums: SearchSums, positioned = true): SearchMetrics {
	const seen = sums.impressions > 0;
	return {
		clicks: sums.clicks,
		impressions: sums.impressions,
		ctr: seen ? sums.clicks / sums.impressions : null,
		position: seen && positioned ? sums.position_weight / sums.impressions : null,
	};
}

/**
 * ISO 3166-1 alpha-3, as Search Console sends a country (in lower case),
 * to alpha-2, as the rest of Plovent says one: read from ISO's list on
 * 2026-12-13, with Kosovo's user-assigned `XKK`, which Google sends.
 */
const ALPHA3 =
	"AFG:AF ALA:AX ALB:AL DZA:DZ ASM:AS AND:AD AGO:AO AIA:AI ATA:AQ ATG:AG ARG:AR ARM:AM ABW:AW AUS:AU AUT:AT AZE:AZ BHS:BS BHR:BH BGD:BD BRB:BB BLR:BY BEL:BE BLZ:BZ BEN:BJ BMU:BM BTN:BT BOL:BO BES:BQ BIH:BA BWA:BW BVT:BV BRA:BR IOT:IO BRN:BN BGR:BG BFA:BF BDI:BI CPV:CV KHM:KH CMR:CM CAN:CA CYM:KY CAF:CF TCD:TD CHL:CL CHN:CN CXR:CX CCK:CC COL:CO COM:KM COG:CG COD:CD COK:CK CRI:CR CIV:CI HRV:HR CUB:CU CUW:CW CYP:CY CZE:CZ DNK:DK DJI:DJ DMA:DM DOM:DO ECU:EC EGY:EG SLV:SV GNQ:GQ ERI:ER EST:EE SWZ:SZ ETH:ET FLK:FK FRO:FO FJI:FJ FIN:FI FRA:FR GUF:GF PYF:PF ATF:TF GAB:GA GMB:GM GEO:GE DEU:DE GHA:GH GIB:GI GRC:GR GRL:GL GRD:GD GLP:GP GUM:GU GTM:GT GGY:GG GIN:GN GNB:GW GUY:GY HTI:HT HMD:HM VAT:VA HND:HN HKG:HK HUN:HU ISL:IS IND:IN IDN:ID IRN:IR IRQ:IQ IRL:IE IMN:IM ISR:IL ITA:IT JAM:JM JPN:JP JEY:JE JOR:JO KAZ:KZ KEN:KE KIR:KI PRK:KP KOR:KR KWT:KW KGZ:KG LAO:LA LVA:LV LBN:LB LSO:LS LBR:LR LBY:LY LIE:LI LTU:LT LUX:LU MAC:MO MDG:MG MWI:MW MYS:MY MDV:MV MLI:ML MLT:MT MHL:MH MTQ:MQ MRT:MR MUS:MU MYT:YT MEX:MX FSM:FM MDA:MD MCO:MC MNG:MN MNE:ME MSR:MS MAR:MA MOZ:MZ MMR:MM NAM:NA NRU:NR NPL:NP NLD:NL NCL:NC NZL:NZ NIC:NI NER:NE NGA:NG NIU:NU NFK:NF MKD:MK MNP:MP NOR:NO OMN:OM PAK:PK PLW:PW PSE:PS PAN:PA PNG:PG PRY:PY PER:PE PHL:PH PCN:PN POL:PL PRT:PT PRI:PR QAT:QA REU:RE ROU:RO RUS:RU RWA:RW BLM:BL SHN:SH KNA:KN LCA:LC MAF:MF SPM:PM VCT:VC WSM:WS SMR:SM STP:ST SAU:SA SEN:SN SRB:RS SYC:SC SLE:SL SGP:SG SXM:SX SVK:SK SVN:SI SLB:SB SOM:SO ZAF:ZA SGS:GS SSD:SS ESP:ES LKA:LK SDN:SD SUR:SR SJM:SJ SWE:SE CHE:CH SYR:SY TWN:TW TJK:TJ TZA:TZ THA:TH TLS:TL TGO:TG TKL:TK TON:TO TTO:TT TUN:TN TUR:TR TKM:TM TCA:TC TUV:TV UGA:UG UKR:UA ARE:AE GBR:GB USA:US UMI:UM URY:UY UZB:UZ VUT:VU VEN:VE VNM:VN VGB:VG VIR:VI WLF:WF ESH:EH YEM:YE ZMB:ZM ZWE:ZW XKK:XK";

const ALPHA2 = new Map(ALPHA3.split(" ").map((pair) => pair.split(":") as [string, string]));

/**
 * A country as Search Console sent it, alpha-3 in any case, said as
 * alpha-2 (`usa` → `US`); null for Google's unknown region (`zzz`) or
 * nothing; any other code as it came, upper-cased.
 */
export function countryAlpha2(code: string | null | undefined): string | null {
	if (!code) return null;
	const upper = code.toUpperCase();
	if (upper === "ZZZ") return null;
	return ALPHA2.get(upper) ?? upper;
}
