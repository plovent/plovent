/**
 * AI visibility (API.md §5.72): what the answer engines asked each day cite,
 * read from `ai_visibility_checks`, which the daily run writes, a row a
 * check. The rows are of prompts and answers, never of a visitor: nothing
 * here joins one to a person, a session or an event.
 *
 * The rows of a run of days are read as they are, the most recent first
 * and bounded (100 prompts, seven engines and 90 days are 63,000), and
 * summed here: the citation rate per engine and day, per prompt, the other
 * domains most cited, and the site's own pages cited.
 *
 * - **A check that failed is no answer**: it is counted apart (`failed`)
 *   and never in a rate.
 * - **The citation rate is the share of answers citing an own host**, the
 *   brand rate the share naming the brand.
 */

import { literal } from "./dialect.ts";

/** The most rows read: a hundred prompts of seven engines over 90 days. */
export const AI_VISIBILITY_ROWS = 63_000;

/** The checks of a run of days, inclusive, `YYYY-MM-DD`, the most recent first. */
export function aiVisibilityRowsSql(
	location: string,
	days: { from: string; to: string },
	limit = AI_VISIBILITY_ROWS,
): string {
	return `SELECT date, checked_at, prompt_id, prompt, engine, model, cited, own_best_position,
    brand_named, citations, error, cost_usd
FROM ${location}
WHERE date >= ${literal(days.from)} AND date <= ${literal(days.to)}
ORDER BY date DESC, checked_at DESC
LIMIT ${Math.max(1, Math.floor(limit))}`;
}

interface CheckRow {
	date: string;
	checked_at: number;
	prompt_id: string;
	prompt: string;
	engine: string;
	cited: boolean;
	own_best_position: number | null;
	brand_named: boolean;
	citations: Array<{ url: string; host: string; position: number; own: boolean }>;
	error: string | null;
	cost_usd: number;
}

/** Answers, and those citing the site and naming its brand, as every rate is said. */
export interface AiRate {
	checks: number;
	answered: number;
	failed: number;
	cited: number;
	brand_named: number;
	/** `cited` over `answered`; null where nothing was answered. */
	citation_rate: number | null;
	brand_rate: number | null;
}

export interface AiEngineRate extends AiRate {
	engine: string;
	cost_usd: number;
	/** The site's best place among the answers' citations, where cited, as a mean. */
	mean_position: number | null;
}

export interface AiDayRate extends AiRate {
	date: string;
	engine: string;
}

export interface AiPromptRate extends AiRate {
	prompt_id: string;
	prompt: string;
	last_checked: string | null;
	/** Per engine: its latest answer, cited or not; null where that failed. */
	latest: Record<string, boolean | null>;
}

export interface AiDomainCount {
	host: string;
	/** Answers citing it. */
	answers: number;
}

export interface AiCitedPage {
	url: string;
	host: string;
	path: string;
	/** Answers citing it. */
	answers: number;
	engines: string[];
	best_position: number;
}

export interface AiVisibilitySummary {
	totals: AiRate & { cost_usd: number };
	engines: AiEngineRate[];
	daily: AiDayRate[];
	prompts: AiPromptRate[];
	domains: AiDomainCount[];
	pages: AiCitedPage[];
}

const numberOf = (value: unknown): number | null => {
	if (value === null || value === undefined) return null;
	const n = typeof value === "bigint" ? Number(value) : Number(value);
	return Number.isFinite(n) ? n : null;
};

const boolOf = (value: unknown) => value === true || value === 1 || value === "true";

const msOf = (value: unknown): number => {
	if (value instanceof Date) return value.getTime();
	if (typeof value === "string") {
		// `2026-12-14 06:02:00+00` as engines print a timestamp: ISO 8601's way, UTC where it says no zone.
		const iso = value
			.trim()
			.replace(" ", "T")
			.replace(/([+-]\d{2})$/, "$1:00");
		return Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(iso) ? iso : `${iso}Z`) || 0;
	}
	return numberOf(value) ?? 0;
};

function citationsOf(value: unknown): CheckRow["citations"] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(one): one is CheckRow["citations"][number] =>
				typeof one === "object" &&
				one !== null &&
				typeof (one as { url?: unknown }).url === "string" &&
				typeof (one as { host?: unknown }).host === "string",
		);
	} catch {
		return [];
	}
}

/** `aiVisibilityRowsSql`'s rows, read. */
export function checkRowsOf(rows: ReadonlyArray<Record<string, unknown>>): CheckRow[] {
	return rows.map((row) => ({
		date: String(row.date ?? ""),
		checked_at: msOf(row.checked_at),
		prompt_id: String(row.prompt_id ?? ""),
		prompt: String(row.prompt ?? ""),
		engine: String(row.engine ?? ""),
		cited: boolOf(row.cited),
		own_best_position: numberOf(row.own_best_position),
		brand_named: boolOf(row.brand_named),
		citations: citationsOf(row.citations),
		error: typeof row.error === "string" && row.error ? row.error : null,
		cost_usd: numberOf(row.cost_usd) ?? 0,
	}));
}

class Tally {
	checks = 0;
	answered = 0;
	failed = 0;
	cited = 0;
	brand = 0;
	cost = 0;
	positions = 0;
	positioned = 0;
	add(row: CheckRow) {
		this.checks++;
		this.cost += row.cost_usd;
		if (row.error) {
			this.failed++;
			return;
		}
		this.answered++;
		if (row.cited) this.cited++;
		if (row.brand_named) this.brand++;
		if (row.own_best_position !== null) {
			this.positions += row.own_best_position;
			this.positioned++;
		}
	}
	rate(): AiRate {
		return {
			checks: this.checks,
			answered: this.answered,
			failed: this.failed,
			cited: this.cited,
			brand_named: this.brand,
			citation_rate: this.answered ? this.cited / this.answered : null,
			brand_rate: this.answered ? this.brand / this.answered : null,
		};
	}
}

const tallyIn = <K>(map: Map<K, Tally>, key: K) => {
	let tally = map.get(key);
	if (!tally) map.set(key, (tally = new Tally()));
	return tally;
};

const pathOf = (url: string) => {
	try {
		return new URL(url).pathname;
	} catch {
		return url;
	}
};

/** The checks summed: per engine, per engine and day, per prompt, other domains and own pages cited. */
export function summarizeAiVisibility(
	rows: readonly CheckRow[],
	limits: { domains?: number; pages?: number } = {},
): AiVisibilitySummary {
	const total = new Tally();
	const engines = new Map<string, Tally>();
	const days = new Map<string, Tally>();
	const prompts = new Map<string, Tally>();
	const promptInfo = new Map<
		string,
		{ prompt: string; last: number; latest: Map<string, { at: number; cited: boolean | null }> }
	>();
	const domains = new Map<string, number>();
	const pages = new Map<string, AiCitedPage & { engineSet: Set<string> }>();
	for (const row of rows) {
		total.add(row);
		tallyIn(engines, row.engine).add(row);
		tallyIn(days, `${row.date}\u0000${row.engine}`).add(row);
		tallyIn(prompts, row.prompt_id).add(row);
		let info = promptInfo.get(row.prompt_id);
		if (!info)
			promptInfo.set(row.prompt_id, (info = { prompt: row.prompt, last: 0, latest: new Map() }));
		if (row.checked_at >= info.last) {
			info.last = row.checked_at;
			info.prompt = row.prompt;
		}
		const latest = info.latest.get(row.engine);
		if (!latest || row.checked_at > latest.at)
			info.latest.set(row.engine, { at: row.checked_at, cited: row.error ? null : row.cited });
		if (row.error) continue;
		for (const host of new Set(row.citations.filter((one) => !one.own).map((one) => one.host)))
			domains.set(host, (domains.get(host) ?? 0) + 1);
		const seen = new Set<string>();
		for (const citation of row.citations) {
			if (!citation.own || seen.has(citation.url)) continue;
			seen.add(citation.url);
			let page = pages.get(citation.url);
			if (!page) {
				page = {
					url: citation.url,
					host: citation.host,
					path: pathOf(citation.url),
					answers: 0,
					engines: [],
					best_position: citation.position,
					engineSet: new Set(),
				};
				pages.set(citation.url, page);
			}
			page.answers++;
			page.engineSet.add(row.engine);
			page.best_position = Math.min(page.best_position, citation.position);
		}
	}
	const rateOrder = (a: AiRate, b: AiRate) =>
		(b.citation_rate ?? -1) - (a.citation_rate ?? -1) || b.checks - a.checks;
	return {
		totals: { ...total.rate(), cost_usd: total.cost },
		engines: [...engines]
			.map(([engine, tally]) => ({
				engine,
				...tally.rate(),
				cost_usd: tally.cost,
				mean_position: tally.positioned ? tally.positions / tally.positioned : null,
			}))
			.sort((a, b) => rateOrder(a, b) || a.engine.localeCompare(b.engine)),
		daily: [...days]
			.map(([key, tally]) => {
				const [date = "", engine = ""] = key.split("\u0000");
				return { date, engine, ...tally.rate() };
			})
			.sort((a, b) => a.date.localeCompare(b.date) || a.engine.localeCompare(b.engine)),
		prompts: [...prompts]
			.map(([id, tally]) => {
				const info = promptInfo.get(id);
				return {
					prompt_id: id,
					prompt: info?.prompt ?? "",
					...tally.rate(),
					last_checked: info?.last ? new Date(info.last).toISOString() : null,
					latest: Object.fromEntries(
						[...(info?.latest ?? new Map())].map(([engine, one]) => [engine, one.cited]),
					),
				};
			})
			.sort((a, b) => rateOrder(a, b) || a.prompt.localeCompare(b.prompt)),
		domains: [...domains]
			.map(([host, answers]) => ({ host, answers }))
			.sort((a, b) => b.answers - a.answers || a.host.localeCompare(b.host))
			.slice(0, limits.domains ?? 25),
		pages: [...pages.values()]
			.map(({ engineSet, ...page }) => ({ ...page, engines: [...engineSet].sort() }))
			.sort((a, b) => b.answers - a.answers || a.url.localeCompare(b.url))
			.slice(0, limits.pages ?? 50),
	};
}
