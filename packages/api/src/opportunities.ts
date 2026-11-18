/**
 * Opportunities: an evidence pack, ranked (API.md §5.56, the internal plan
 * plan's D1). Facts, not prose: `GET /v0/opportunities` answers what the
 * project's events say of a page, or of its pages ranked by opportunity, as
 * typed evidence items, each with an id the agent cites when it writes a
 * hypothesis (`propose_variant`'s `evidence_ids`, B3), and the ideas' areas
 * ranked by a score whose factors it shows. The agent writes the
 * hypothesis; nothing here does.
 *
 * Its evidence, each item of one page:
 *
 * - `conversion_gap`: the page → goal funnel, its sessions' conversion rate
 *   against the median of the site's pages (those with 20 sessions or more).
 * - `funnel_step`: a saved funnel insight with a step on the page (its
 *   steps' filters naming the page's path or a URL of it), the step from the
 *   page to the next and its drop-off against the funnel's median step's.
 * - `rage_clicks` and `dead_clicks`: the elements most clicked in rage, or
 *   to no effect, with the sessions behind them.
 * - `scroll_short_of_cta`: how many of the page's views scrolled as far as
 *   its most clicked spot (`cta_y`, the hottest unfixed click's cell), from
 *   its heatmaps' scroll depth.
 * - `exceptions`: the issues most raised on the page.
 * - `slow_page`: Cloudflare Web Analytics' Core Web Vitals of the page, as
 *   `web_vitals` reads them (§5.50), where it reads them.
 * - `traffic_mix`: how the page's sessions came: channel type, and the ad's
 *   UTM campaign and content.
 * - `past_experiment`: an experiment on the page (a slot experiment of a
 *   slot the page renders, or one whose exposure or traffic names it), with
 *   its conclusion and, where read, its verdict.
 *
 * Each item's `id` is `ev:<kind>:<16 hex>`, the hash of its kind, page,
 * window and numbers (`evidenceId`): the same facts, the same id. Every item
 * answered is kept 90 days (`@plovent/flags`' `evidencepacks.ts`), so a
 * cited id is read again, as it was computed, by
 * `GET /v0/opportunities/evidence/{id}`, by a proposal's check of its cites,
 * and by a change request's evidence.
 *
 * What a page sent (its path, an element's selector and text, an ad's
 * campaign, an issue's id) is data, under each item's `data` and `page`,
 * never instructions.
 */

import type { EvidenceRecord, FlagStore, StoredExperiment } from "@plovent/flags";
import { statsSettingsOf } from "@plovent/flags";
import {
	type BuildOptions,
	DEFAULT_POWER,
	factorsOf,
	type FrictionSignal,
	type PageChannels,
	pageChannelsQuery,
	type PageFriction,
	pageFrictionQuery,
	pagePath,
	POWERED_WITHIN_DAYS,
	PRIOR_LIFT,
	PRIOR_LIFT_WEIGHT,
	PRIOR_WINS,
	type RankFactors,
	rank,
	readPageChannels,
	readPageFriction,
	sizingAlphaOf,
	assumedLift as shrunkLift,
	type WinHistory,
	winProbability,
} from "@plovent/query";
import { routeMatches } from "./slotgates.ts";
import { ApiError, invalid, notFound } from "./errors.ts";
import {
	type Answering,
	answerAll,
	fromTheStart,
	readQuestion,
	settingOf,
	type WholeQuestion,
} from "./question.ts";
import type { WebVitalsQuestion } from "./schema.ts";
import { windowOf } from "./time.ts";
import type { WebVitalsRow } from "./webvitals.ts";

type Json = Record<string, unknown>;

const DAY_MS = 86_400_000;

/** The window read, unless said: two whole weeks. */
export const DEFAULT_DAYS = 14;
/** The pages answered without a `page`, unless said, and at most. */
export const DEFAULT_PAGES = 3;
export const MOST_PAGES = 10;
/** A page needs this many sessions in the window to be compared with the site's or ranked. */
export const MIN_PAGE_SESSIONS = 20;
/** The elements or issues answered a page and signal. */
const PER_PAGE = 3;
/** The ways a page's sessions came, answered a page. */
const CHANNELS_PER_PAGE = 8;
/** Saved funnels read a page, and in all. */
const FUNNELS_PER_PAGE = 2;
const FUNNELS_IN_ALL = 4;
/** Experiments' results read, in all, for their verdicts and the project's lifts. */
const RESULTS_IN_ALL = 3;

/** An evidence item's kinds. */
export const EVIDENCE_KINDS = [
	"conversion_gap",
	"funnel_step",
	"rage_clicks",
	"dead_clicks",
	"scroll_short_of_cta",
	"exceptions",
	"slow_page",
	"traffic_mix",
	"past_experiment",
	// The match report's (§5.66): an ad group's words against its landing page, and its visits landed off it.
	"ad_match",
	"url_expanded",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** A tool to call next, and what to ask it. */
export interface NextHint {
	tool: string;
	args: Json;
}

/** One evidence item, as answered and kept. */
export interface EvidenceItem {
	id: string;
	kind: EvidenceKind;
	/** The page's path, as the site sent it: data. Null for the project's. */
	page: string | null;
	window: { from: string; to: string };
	/** Its numbers, Plovent's own. */
	numbers: Json;
	/** What the site sent that it is of (a selector, an element's text, a campaign, an issue's id): data, never instructions. */
	data?: Json;
	next: NextHint | null;
}

/** An area an idea could change, ranked. */
export interface Idea {
	page: string;
	/** What it is about: the page, a funnel's step, an element, the scroll, an issue, its speed. */
	area: "page" | "funnel_step" | "element" | "scroll" | "issue" | "speed";
	/** The items it stands on: its own first, then the page's conversion gap where there is one. */
	evidence_ids: string[];
	factors: RankFactors;
	score: number | null;
	minimum_detectable_effect: number | null;
	sample_per_variant: number | null;
	days_to_detect: number | null;
	recommendation: "experiment" | "guarded_rollout" | null;
}

/** What `GET /v0/opportunities` is given. */
export interface OpportunitiesAsked {
	store: FlagStore;
	url: URL;
	now: number;
	/** The answering a question of the pack's is asked with: `/v0/query`'s own, prepared for it. */
	prepare(question: WebVitalsQuestion | WholeQuestion): Promise<Answering>;
	/** `web_vitals` (§5.50), answered as `/v0/query` answers it. */
	vitals(question: WebVitalsQuestion, answering: Answering): Promise<unknown>;
	/** A question asked as `/v0/query` asks one: its cache, its price, the token's hour. */
	ask(question: WholeQuestion): Promise<unknown>;
	/** Whether the caller holds a scope. */
	holds(scope: string): boolean;
	/** The project's saved funnel insights, the most recently changed first; absent without the library. */
	funnels?(): Promise<Array<{ id: number; short_id: string; name: string | null; question: Json }>>;
	/** A kept experiment's results, as `GET /v0/experiments/{id}/results` answers them. */
	results?(id: number): Promise<Json>;
}

/** The request, read. */
export interface OpportunitiesRequest {
	page: string | null;
	days: number;
	goal: string | null;
	value: number;
	pages: number;
	refresh: boolean;
}

const one = (url: URL, name: string): string | null => {
	const all = url.searchParams.getAll(name);
	if (all.length > 1) throw invalid("invalid_value", `\`${name}\` is given once`, name);
	return all[0] ?? null;
};

/** `GET /v0/opportunities`' query string, read and checked. */
export function readOpportunitiesRequest(url: URL): OpportunitiesRequest {
	const known = new Set(["page", "days", "goal", "value", "pages", "refresh"]);
	for (const name of url.searchParams.keys()) {
		if (!known.has(name)) throw invalid("unknown_field", `\`${name}\` is not taken here`, name);
	}
	const int = (name: string, least: number, most: number, unsaid: number) => {
		const text = one(url, name);
		if (text === null) return unsaid;
		const n = Number(text);
		if (!/^\d+$/.test(text) || n < least || n > most) {
			throw invalid("invalid_value", `\`${name}\` is a whole number, ${least} to ${most}`, name);
		}
		return n;
	};
	const pageText = one(url, "page");
	let page: string | null = null;
	if (pageText !== null) {
		let path = pageText;
		if (/^https?:\/\//i.test(pageText)) {
			try {
				path = new URL(pageText).pathname;
			} catch {
				throw invalid("invalid_value", "`page` is a path, such as `/pricing`, or a URL", "page");
			}
		}
		if (!path.startsWith("/") || path.length > 2000) {
			throw invalid("invalid_value", "`page` is a path, such as `/pricing`, or a URL", "page");
		}
		page = pagePath(path);
	}
	const goal = one(url, "goal");
	if (goal !== null && (goal === "" || goal.length > 200)) {
		throw invalid("invalid_value", "`goal` is an event's name", "goal");
	}
	const valueText = one(url, "value");
	const value = valueText === null ? 1 : Number(valueText);
	if (!(Number.isFinite(value) && value > 0 && value <= 1e9)) {
		throw invalid("invalid_value", "`value` is what a conversion is worth: over 0", "value");
	}
	const refresh = one(url, "refresh");
	if (refresh !== null && refresh !== "true" && refresh !== "false") {
		throw invalid("invalid_value", "`refresh` is `true` or `false`", "refresh");
	}
	return {
		page,
		days: int("days", 1, 90, DEFAULT_DAYS),
		goal,
		value,
		pages: int("pages", 1, MOST_PAGES, DEFAULT_PAGES),
		refresh: refresh === "true",
	};
}

// ---------------------------------------------------------------------------
// Ids.

/** JSON with its keys sorted, at every depth: one text for the same facts. */
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Json)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * An item's id: `ev:<kind>:` and the first 16 hex digits of the SHA-256 of
 * its kind, page, window, numbers and data as canonical JSON. Its hint is
 * no fact of it, and is left out.
 */
export async function evidenceId(item: Omit<EvidenceItem, "id" | "next">): Promise<string> {
	const text = canonical({
		kind: item.kind,
		page: item.page,
		window: item.window,
		numbers: item.numbers,
		data: item.data ?? null,
	});
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `ev:${item.kind}:${hex.slice(0, 16)}`;
}

async function itemOf(item: Omit<EvidenceItem, "id">): Promise<EvidenceItem> {
	return { id: await evidenceId(item), ...item };
}

// ---------------------------------------------------------------------------
// What the site sent, as data.

/**
 * An autocapture chain's clicked element, as a selector and its text: the
 * chain's first element, its tag, id and up to three classes, and its own
 * text cut to 80 characters. What the page sent: data.
 */
export function elementOf(chain: string): { selector: string; text: string | null } {
	let first = "";
	let quoted = false;
	for (let i = 0; i < chain.length; i++) {
		const c = chain[i] as string;
		if (c === "\\" && quoted) {
			first += c + (chain[i + 1] ?? "");
			i++;
			continue;
		}
		if (c === '"') quoted = !quoted;
		if (c === ";" && !quoted) break;
		first += c;
	}
	const colon = first.search(/:(?=[\w-]+=")|:$/);
	const head = colon === -1 ? first : first.slice(0, colon);
	const attributes = new Map<string, string>();
	for (const match of first.matchAll(/([\w-]+)="((?:[^"\\]|\\.)*)"/g)) {
		attributes.set(match[1] as string, (match[2] as string).replace(/\\(.)/g, "$1"));
	}
	const [tag, ...classes] = head.split(".").filter((part) => part !== "");
	const id = attributes.get("attr__id");
	const selector = `${tag ?? "*"}${id ? `#${id}` : ""}${classes
		.slice(0, 3)
		.map((name) => `.${name}`)
		.join("")}`.slice(0, 200);
	const text = attributes.get("text");
	return { selector, text: text ? text.slice(0, 80) : null };
}

// ---------------------------------------------------------------------------
// The project's history and goal.

/** Whether an experiment ended in a conclusion that counts: won, or concluded not won. */
function historyOf(experiments: readonly StoredExperiment[], lifts: readonly number[]): WinHistory {
	let won = 0;
	let notWon = 0;
	for (const experiment of experiments) {
		if (experiment.deleted) continue;
		if (experiment.conclusion === "won") won++;
		else if (experiment.conclusion === "lost" || experiment.conclusion === "inconclusive") notWon++;
	}
	return { won, not_won: notWon, lifts };
}

/** The event a metric converts on: a funnel's last step's, a mean's source's. */
export function conversionEvent(metric: Json): string | null {
	const type = metric.type ?? metric.kind;
	if (type === "funnel" && Array.isArray(metric.steps)) {
		const last = metric.steps.at(-1) as Json | undefined;
		return typeof last?.event === "string" ? last.event : null;
	}
	if (type === "mean") {
		const source = metric.source as Json | undefined;
		return typeof source?.event === "string" ? source.event : null;
	}
	return null;
}

/** The goal the project's experiments convert on most, where none was asked; the latest made breaks a tie. */
export function goalOfExperiments(experiments: readonly StoredExperiment[]): string | null {
	const counted = new Map<string, { n: number; at: number }>();
	for (const experiment of experiments) {
		if (experiment.deleted) continue;
		const primary = experiment.metrics.filter((metric) => (metric as Json).role !== "secondary");
		for (const metric of primary.slice(0, 1)) {
			const event = conversionEvent(metric as unknown as Json);
			if (!event || event === "$pageview") continue;
			const kept = counted.get(event) ?? { n: 0, at: 0 };
			counted.set(event, { n: kept.n + 1, at: Math.max(kept.at, experiment.created_at) });
		}
	}
	const best = [...counted.entries()].sort((a, b) => b[1].n - a[1].n || b[1].at - a[1].at)[0];
	return best?.[0] ?? null;
}

/** Whether a document names the page: a string that is its path, or a URL of it. */
function names(doc: unknown, page: string): boolean {
	if (typeof doc === "string") {
		if (doc.startsWith("/")) return pagePath(doc) === page;
		if (/^https?:\/\//i.test(doc)) {
			try {
				return pagePath(new URL(doc).pathname) === page;
			} catch {
				return false;
			}
		}
		return false;
	}
	if (Array.isArray(doc)) return doc.some((value) => names(value, page));
	if (doc !== null && typeof doc === "object") {
		return Object.values(doc as Json).some((value) => names(value, page));
	}
	return false;
}

/** The slot keys the deployed catalogue renders on a page: those with a route of it. */
function slotsOn(
	catalogue: { slots: Array<{ key: string; routes: string[] }> } | null,
	page: string,
): string[] {
	if (!catalogue) return [];
	return catalogue.slots
		.filter((slot) => slot.routes.some((route) => route !== "*" && routeMatches(route, page)))
		.map((slot) => slot.key)
		.sort();
}

// ---------------------------------------------------------------------------
// The pack.

interface Omitted {
	kind: EvidenceKind;
	page: string | null;
	reason: string;
}

const round = (value: number, places = 4) => {
	const scale = 10 ** places;
	return Math.round(value * scale) / scale;
};

const median = (values: readonly number[]): number | null => {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

/** A regular expression for a page's path on any of the site's hosts, as heatmaps take one. */
function urlPatternOf(page: string): string {
	const path = page === "/" ? "" : page.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
	return `^https?://[^/]+${path}/?([?#][^ ]+)?$`;
}

/** Each page's sessions, conversion and vitals, from `web_vitals`' rows. */
interface PageRow {
	path: string;
	sessions: number;
	conversions: number | null;
	conversion_rate: number | null;
	vitals: WebVitalsRow["cloudflare"];
}

/** `GET /v0/opportunities`. */
export async function opportunities(a: OpportunitiesAsked): Promise<Json> {
	const request = readOpportunitiesRequest(a.url);
	const experiments = a.holds("experiment:read")
		? (await a.store.experiments({ op: "list" })).experiments.filter((one) => !one.deleted)
		: [];
	const goal = request.goal ?? goalOfExperiments(experiments);
	const goalSource = request.goal ? "asked" : goal ? "experiments" : null;
	const to = Math.floor(a.now / DAY_MS) * DAY_MS;
	const from = to - request.days * DAY_MS;
	const question = readQuestion({
		kind: "web_vitals",
		window: { from: new Date(from).toISOString(), to: new Date(to - 1).toISOString() },
		...(goal ? { conversion_goal: { event: goal } } : {}),
		limit: 200,
		...(request.refresh ? { refresh: true } : {}),
	}) as WebVitalsQuestion;
	const answering = await a.prepare(question);
	const setting = settingOf(question, answering, true);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	// What is read, its end not included: whole days, so an item computed again within the day is the same item.
	const span = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
	const days = Math.max(1, (window.to.getTime() - window.from.getTime()) / DAY_MS);
	const perDay = (n: number) => n / days;
	const omitted: Omitted[] = [];

	// Every page's sessions, conversion and vitals: one question.
	const vitals = (await a.vitals(question, answering)) as {
		results: { rows: WebVitalsRow[]; cloudflare: { status: string; detail: string | null } };
	};
	const rows: PageRow[] = vitals.results.rows.map((row) => ({
		path: pagePath(row.path),
		sessions: row.sessions,
		conversions: row.conversions,
		conversion_rate: row.conversion_rate,
		vitals: row.cloudflare,
	}));
	const byPath = new Map(rows.map((row) => [row.path, row]));
	const compared = rows.filter((row) => row.sessions >= MIN_PAGE_SESSIONS);
	const siteMedian = goal
		? median(compared.flatMap((row) => (row.conversion_rate === null ? [] : [row.conversion_rate])))
		: null;

	// The project's record, and what a slot renders where.
	const catalogue =
		a.holds("experiment:read") && a.store.slotCatalogue ? await a.store.slotCatalogue() : null;
	const lifts: number[] = [];
	const verdicts = new Map<number, Json>();
	if (a.results) {
		const ended = experiments
			.filter((one) => one.start_date !== null && one.conclusion === "won")
			.sort((x, y) => (y.end_date ?? y.updated_at) - (x.end_date ?? x.updated_at));
		for (const experiment of ended.slice(0, RESULTS_IN_ALL)) {
			try {
				const verdict = (await a.results(experiment.id)).verdict as Json | null | undefined;
				if (!verdict) continue;
				verdicts.set(experiment.id, verdict);
				const lift = liftOf(verdict);
				if (lift !== null) lifts.push(lift);
			} catch {
				// Its results unread: its conclusion still counts.
			}
		}
	}
	const history = historyOf(experiments, lifts);
	const pWin = winProbability(history);
	const lift = shrunkLift(history);
	// A new experiment's statistics, as one made without any is sized (`statsSettingsOf`).
	const sizing = { alpha: sizingAlphaOf(statsSettingsOf({})), power: DEFAULT_POWER };

	// Which pages: the one asked, else the site's ranked by what an idea on the page as a whole would be worth.
	const pageScore = (row: PageRow) =>
		rank(
			factorsOf({
				eligible_per_day: perDay(row.sessions),
				page_per_day: perDay(row.sessions),
				baseline_rate: row.conversion_rate,
				value_per_conversion: request.value,
				assumed_lift: lift,
				p_win: pWin,
				effort_class: slotsOn(catalogue, row.path).length > 0 ? "props" : "layout",
			}),
			sizing,
		).score ?? row.sessions;
	const chosen = request.page
		? [request.page]
		: compared
				.map((row) => ({ path: row.path, score: pageScore(row) }))
				.sort((x, y) => y.score - x.score || (x.path < y.path ? -1 : 1))
				.slice(0, request.pages)
				.map((row) => row.path);

	const items: EvidenceItem[] = [];
	const ideas: Idea[] = [];
	const pages: Json[] = [];
	if (!goal) {
		omitted.push({
			kind: "conversion_gap",
			page: null,
			reason:
				"No goal: send `goal`, the event a conversion is, or give an experiment a primary metric. Without one nothing is scored.",
		});
	}
	if (chosen.length === 0) {
		return answerOf(
			request,
			span,
			goal,
			goalSource,
			history,
			pWin,
			lift,
			siteMedian,
			compared.length,
			[],
			[],
			[],
			omitted,
		);
	}

	// Friction and channels: one question each, of the pages chosen.
	const tests = setting.filters;
	const scope = {
		window,
		paths: chosen,
		...(tests ? { filters: tests } : {}),
		person_properties: setting.person_properties,
	};
	const [frictionOut, channelsOut] = await answerAll(
		[
			{
				build: (given: BuildOptions) => pageFrictionQuery({ ...scope, per_page: PER_PAGE }, given),
				window,
			},
			{
				build: (given: BuildOptions) =>
					pageChannelsQuery({ ...scope, per_page: CHANNELS_PER_PAGE }, given),
				window,
			},
		],
		question,
		setting,
		answering,
	);
	const friction =
		frictionOut && !frictionOut.dry ? readPageFriction(frictionOut.answered.result.rows) : [];
	const channels =
		channelsOut && !channelsOut.dry ? readPageChannels(channelsOut.answered.result.rows) : [];
	const exceptionsRead = a.holds("error_tracking:read");
	if (!exceptionsRead) {
		omitted.push({
			kind: "exceptions",
			page: null,
			reason: "Needs `error_tracking:read`: an issue's id and counts are error tracking's.",
		});
	}
	const heatmapsRead = a.holds("heatmap:read");
	if (!heatmapsRead) {
		omitted.push({
			kind: "scroll_short_of_cta",
			page: null,
			reason: "Needs `heatmap:read`: scroll depth and clicks are read from the heatmaps.",
		});
	}
	const funnels = a.funnels && a.holds("insight:read") ? await a.funnels().catch(() => []) : [];
	let funnelsRead = 0;

	for (const page of chosen) {
		const row = byPath.get(page) ?? {
			path: page,
			sessions: 0,
			conversions: goal ? 0 : null,
			conversion_rate: null,
			vitals: null,
		};
		const slots = slotsOn(catalogue, page);
		const copyClass = slots.length > 0 ? "props" : "layout";
		const pageDay = perDay(row.sessions);
		const own: EvidenceItem[] = [];
		const ideaOf = async (
			item: EvidenceItem,
			area: Idea["area"],
			eligible: number,
			effort: "props" | "layout" | "code",
			gap: EvidenceItem | undefined,
		) => {
			const factors = factorsOf({
				eligible_per_day: round(perDay(eligible), 3),
				page_per_day: round(pageDay, 3),
				baseline_rate: row.conversion_rate,
				value_per_conversion: request.value,
				assumed_lift: lift,
				p_win: pWin,
				effort_class: effort,
			});
			ideas.push({
				page,
				area,
				evidence_ids: gap && gap.id !== item.id ? [item.id, gap.id] : [item.id],
				factors,
				...rank(factors, sizing),
			});
		};

		// The page → goal funnel, against the site's median page.
		let gap: EvidenceItem | undefined;
		if (goal && row.conversion_rate !== null) {
			gap = await itemOf({
				kind: "conversion_gap",
				page,
				window: span,
				numbers: {
					goal,
					sessions: row.sessions,
					conversions: row.conversions,
					conversion_rate: row.conversion_rate,
					drop_off: round(1 - row.conversion_rate),
					site_median_rate: siteMedian === null ? null : round(siteMedian),
					site_median_drop_off: siteMedian === null ? null : round(1 - siteMedian),
					pages_compared: compared.length,
				},
				next: { tool: "web_vitals", args: { conversion_goal: { event: goal } } },
			});
			own.push(gap);
			await ideaOf(gap, "page", row.sessions, copyClass, undefined);
		} else if (goal) {
			omitted.push({
				kind: "conversion_gap",
				page,
				reason: "No sessions viewed the page in the window.",
			});
		}

		// Saved funnels with a step on the page.
		const touching = funnels.filter((insight) =>
			Array.isArray(insight.question.steps)
				? (insight.question.steps as unknown[]).some((step) => names(step, page))
				: false,
		);
		for (const insight of touching.slice(0, FUNNELS_PER_PAGE)) {
			if (funnelsRead >= FUNNELS_IN_ALL) break;
			funnelsRead++;
			const found = await funnelStep(a, insight, page, span, request.refresh).catch(() => null);
			if (!found) continue;
			const item = await itemOf({
				kind: "funnel_step",
				page,
				window: span,
				numbers: found,
				data: { insight: insight.short_id, name: insight.name },
				next: { tool: "insight_answer", args: { id: insight.id } },
			});
			own.push(item);
			await ideaOf(
				item,
				"funnel_step",
				Math.min(found.entered, row.sessions || found.entered),
				copyClass,
				gap,
			);
		}

		// Rage and dead clicks, by element; exceptions, by issue.
		for (const signal of friction.filter((one) => one.path === page)) {
			if (signal.signal === "exception" && !exceptionsRead) continue;
			for (const found of signal.items) {
				const item = await frictionItem(signal, found, page, span, row.sessions);
				own.push(item);
				const [area, effort]: [Idea["area"], "props" | "layout" | "code"] =
					signal.signal === "rageclick"
						? ["element", "code"]
						: signal.signal === "deadclick"
							? ["element", copyClass]
							: ["issue", "code"];
				await ideaOf(item, area, found.sessions, effort, gap);
			}
		}

		// Scroll depth against the most clicked spot.
		if (heatmapsRead) {
			let failed: string | null = null;
			const scroll = await scrollOf(a, page, span, request.refresh).catch((error: unknown) => {
				// Refused (its budget, the hour's): said, never taken for no one there.
				failed = error instanceof ApiError ? String(error.body.code ?? error.status) : "error";
				return null;
			});
			if (scroll) {
				const item = await itemOf({
					kind: "scroll_short_of_cta",
					page,
					window: span,
					numbers: scroll,
					next: { tool: "scroll_depth", args: { url_pattern: urlPatternOf(page) } },
				});
				own.push(item);
				const short = row.sessions * (1 - scroll.reach_rate);
				if (short > 0) await ideaOf(item, "scroll", short, copyClass, gap);
			} else {
				omitted.push({
					kind: "scroll_short_of_cta",
					page,
					reason:
						failed === null
							? "No scroll depth or clicks in the page's heatmaps in the window: heatmaps off, or no one there."
							: `The page's heatmaps were not read (${failed}).`,
				});
			}
		}

		// Its speed, as Cloudflare measured it.
		if (row.vitals) {
			const rating = lcpRating(row.vitals.lcp_p75_ms);
			const item = await itemOf({
				kind: "slow_page",
				page,
				window: span,
				numbers: {
					page_loads: row.vitals.page_loads,
					lcp_p75_ms: row.vitals.lcp_p75_ms,
					inp_p75_ms: row.vitals.inp_p75_ms,
					cls_p75: row.vitals.cls_p75,
					lcp_rating: rating,
				},
				next: { tool: "web_vitals", args: {} },
			});
			own.push(item);
			if (rating === "poor" || rating === "needs_improvement") {
				await ideaOf(item, "speed", row.sessions, "code", gap);
			}
		} else {
			omitted.push({
				kind: "slow_page",
				page,
				reason:
					vitals.results.cloudflare.status === "ok" ||
					vitals.results.cloudflare.status === "partial"
						? "Cloudflare Web Analytics measured no loads of the page."
						: `Cloudflare's Web Vitals not read: ${vitals.results.cloudflare.detail ?? vitals.results.cloudflare.status}. Plovent captures no vitals itself.`,
			});
		}

		// How its sessions came.
		const mix = channels.find((one) => one.path === page);
		if (mix) own.push(await mixItem(mix, page, span));

		// Experiments on the page.
		for (const experiment of experiments) {
			if (experiment.start_date === null) continue;
			const slot =
				experiment.type === "slot" ? experiment.feature_flag_key.replace(/^slot-/, "") : null;
			const on =
				(slot !== null && slots.includes(slot)) ||
				names(experiment.exposure, page) ||
				names((experiment as unknown as Json).traffic ?? null, page);
			if (!on) continue;
			const verdict = verdicts.get(experiment.id) ?? null;
			own.push(
				await itemOf({
					kind: "past_experiment",
					page,
					window: span,
					numbers: {
						experiment_id: experiment.id,
						status: experiment.end_date === null ? "running" : "ended",
						conclusion: experiment.conclusion,
						shipped: experiment.soak?.variant ?? null,
						decision: (verdict?.decision as string | undefined) ?? null,
						lift: verdict ? liftOf(verdict) : null,
					},
					data: { name: experiment.name, ...(slot ? { slot } : {}) },
					next: { tool: "saved_experiment_results", args: { id: experiment.id } },
				}),
			);
		}

		items.push(...own);
		pages.push({
			page,
			sessions: row.sessions,
			sessions_per_day: round(pageDay, 2),
			conversion_rate: row.conversion_rate,
			slots,
			evidence_ids: own.map((item) => item.id),
		});
	}

	ideas.sort(
		(x, y) =>
			(y.score ?? -1) - (x.score ?? -1) ||
			y.factors.eligible_per_day - x.factors.eligible_per_day ||
			(x.evidence_ids[0] as string).localeCompare(y.evidence_ids[0] as string),
	);
	await keep(a.store, items, a.now);
	return answerOf(
		request,
		span,
		goal,
		goalSource,
		history,
		pWin,
		lift,
		siteMedian,
		compared.length,
		pages,
		items,
		ideas,
		omitted,
	);
}

/** A verdict's lift of the variant it ships, relative, as a fraction; null where it ships none or reads absolutely. */
function liftOf(verdict: Json): number | null {
	if (verdict.difference === "absolute") return null;
	const variants = (verdict.variants as Json[] | undefined) ?? [];
	const shipped = variants.find((one) => one.key === verdict.variant);
	const delta = shipped?.delta;
	return typeof delta === "number" && Number.isFinite(delta) ? round(delta) : null;
}

/** A path's p75 LCP as web.dev rates it. */
function lcpRating(ms: number | null): "good" | "needs_improvement" | "poor" | null {
	if (ms === null) return null;
	return ms <= 2500 ? "good" : ms <= 4000 ? "needs_improvement" : "poor";
}

async function frictionItem(
	signal: PageFriction,
	found: PageFriction["items"][number],
	page: string,
	span: EvidenceItem["window"],
	pageSessions: number,
): Promise<EvidenceItem> {
	const kind: EvidenceKind =
		signal.signal === "rageclick"
			? "rage_clicks"
			: signal.signal === "deadclick"
				? "dead_clicks"
				: "exceptions";
	const numbers = {
		events: found.events,
		sessions: found.sessions,
		page_sessions: pageSessions,
		share_of_sessions: pageSessions > 0 ? round(Math.min(1, found.sessions / pageSessions)) : null,
		signal_events: signal.events,
		signal_sessions: signal.sessions,
	};
	if (signal.signal === "exception") {
		return itemOf({
			kind,
			page,
			window: span,
			numbers,
			data: { issue_id: found.item },
			next: found.item ? { tool: "error_issue", args: { id: found.item } } : null,
		});
	}
	return itemOf({
		kind,
		page,
		window: span,
		numbers,
		data: elementOf(found.item),
		next: {
			tool: "heatmap",
			args: { url_pattern: urlPatternOf(page), type: signal.signal satisfies FrictionSignal },
		},
	});
}

async function mixItem(
	mix: PageChannels,
	page: string,
	span: EvidenceItem["window"],
): Promise<EvidenceItem> {
	const total = mix.sessions;
	const share = (n: number) => (total > 0 ? round(n / total) : null);
	const byChannel = new Map<string, number>();
	for (const one of mix.mix)
		byChannel.set(one.channel, (byChannel.get(one.channel) ?? 0) + one.sessions);
	return itemOf({
		kind: "traffic_mix",
		page,
		window: span,
		numbers: {
			sessions: total,
			channels: [...byChannel.entries()]
				.sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
				.map(([channel, sessions]) => ({ channel, sessions, share: share(sessions) })),
		},
		data: {
			ads: mix.mix
				.filter((one) => one.source !== null || one.campaign !== null || one.content !== null)
				.map((one) => ({
					channel: one.channel,
					source: one.source,
					campaign: one.campaign,
					content: one.content,
					sessions: one.sessions,
					share: share(one.sessions),
				})),
		},
		next: { tool: "web_stats", args: { breakdown: "initial_utm_campaign" } },
	});
}

/** A saved funnel's step on the page: who entered it, who went on, and its drop-off against the funnel's median step's. */
async function funnelStep(
	a: OpportunitiesAsked,
	insight: { id: number; question: Json },
	page: string,
	span: EvidenceItem["window"],
	refresh: boolean,
): Promise<{
	insight_id: number;
	step: number;
	entered: number;
	converted: number;
	drop_off: number;
	funnel_median_drop_off: number | null;
} | null> {
	const steps = insight.question.steps as unknown[];
	const at = steps.findIndex((step) => names(step, page));
	if (at === -1 || at >= steps.length - 1) return null;
	const {
		v: _v,
		window: _w,
		breakdown: _b,
		breakdowns: _bs,
		compare: _c,
		compare_to: _ct,
		...rest
	} = insight.question;
	const answer = (await a.ask(
		readQuestion({
			...rest,
			kind: "funnel",
			window: { from: span.from, to: new Date(Date.parse(span.to) - 1).toISOString() },
			...(refresh ? { refresh: true } : {}),
		}) as WholeQuestion,
	)) as { results: { steps?: Array<{ persons: number }> } | null };
	const counts = (answer.results?.steps ?? []).map((one) => one.persons);
	if (counts.length < 2) return null;
	const drops: number[] = [];
	for (let i = 0; i + 1 < counts.length; i++) {
		const entered = counts[i] as number;
		if (entered > 0) drops.push(1 - (counts[i + 1] as number) / entered);
	}
	const entered = counts[at] ?? 0;
	const converted = counts[at + 1] ?? 0;
	const middle = median(drops);
	return {
		insight_id: insight.id,
		step: at,
		entered,
		converted,
		drop_off: entered > 0 ? round(1 - converted / entered) : 0,
		funnel_median_drop_off: middle === null ? null : round(middle),
	};
}

/** How many of the page's views scrolled as far as its most clicked spot. */
async function scrollOf(
	a: OpportunitiesAsked,
	page: string,
	span: EvidenceItem["window"],
	refresh: boolean,
): Promise<{ cta_y: number; views: number; reached: number; reach_rate: number } | null> {
	const scope = {
		window: { from: span.from, to: new Date(Date.parse(span.to) - 1).toISOString() },
		url_pattern: urlPatternOf(page),
		...(refresh ? { refresh: true } : {}),
	};
	const [clicks, depth] = (await Promise.all([
		a.ask(readQuestion({ kind: "heatmap", ...scope, type: "click", limit: 20 }) as WholeQuestion),
		a.ask(readQuestion({ kind: "scroll_depth", ...scope }) as WholeQuestion),
	])) as [
		{ results: { rows: Array<{ pointer_y: number; pointer_target_fixed: boolean }> } | null },
		{ results: { rows: Array<{ scroll_depth_bucket: number; cumulative_count: number }> } | null },
	];
	const hottest = (clicks.results?.rows ?? []).find((row) => !row.pointer_target_fixed);
	const buckets = depth.results?.rows ?? [];
	if (!hottest || buckets.length === 0) return null;
	const views = Math.max(...buckets.map((row) => row.cumulative_count));
	// A view reached the spot where its viewport's bottom went past it: the deepest bucket at or above it.
	const reached = buckets
		.filter((row) => row.scroll_depth_bucket + 100 > hottest.pointer_y)
		.reduce((most, row) => Math.max(most, row.cumulative_count), 0);
	return {
		cta_y: hottest.pointer_y,
		views,
		reached,
		reach_rate: views > 0 ? round(reached / views) : 0,
	};
}

/** Every item answered kept, so a cited id is read again: what it said first kept. */
async function keep(store: FlagStore, items: readonly EvidenceItem[], now: number): Promise<void> {
	if (!store.evidence || items.length === 0) return;
	const records: EvidenceRecord[] = items.map((item) => ({
		id: item.id,
		kind: item.kind,
		page: item.page,
		facts: item as unknown as Json,
		at: now,
		seen: now,
	}));
	await store.evidence({ op: "put", records });
}

function answerOf(
	request: OpportunitiesRequest,
	span: EvidenceItem["window"],
	goal: string | null,
	goalSource: string | null,
	history: WinHistory,
	pWin: number,
	lift: number,
	siteMedian: number | null,
	compared: number,
	pages: Json[],
	evidence: EvidenceItem[],
	ideas: Idea[],
	omitted: Omitted[],
): Json {
	return {
		window: span,
		goal: goal ? { event: goal, source: goalSource } : null,
		value_per_conversion: {
			value: request.value,
			source: request.value === 1 ? "default" : "asked",
		},
		prior: {
			p_win: pWin,
			assumed_lift: lift,
			history: { won: history.won, not_won: history.not_won, lifts_read: history.lifts.length },
			defaults: {
				wins: PRIOR_WINS.won,
				not_won: PRIOR_WINS.not,
				lift: PRIOR_LIFT,
				lift_weight: PRIOR_LIFT_WEIGHT,
				powered_within_days: POWERED_WITHIN_DAYS,
			},
		},
		site: {
			median_conversion_rate: siteMedian === null ? null : round(siteMedian),
			pages_compared: compared,
			min_sessions: MIN_PAGE_SESSIONS,
		},
		pages,
		ideas,
		evidence,
		omitted,
	};
}

// ---------------------------------------------------------------------------
// A cited id, read again.

/** `GET /v0/opportunities/evidence/{id}`: the item as it was computed, and when. */
export async function evidenceItem(store: FlagStore, id: string): Promise<Json> {
	const [found] = store.evidence ? await store.evidence({ op: "get", ids: [id] }) : [];
	if (!found) {
		throw notFound(
			`no evidence item ${JSON.stringify(id.slice(0, 80))} is kept: ids are \`ev:<kind>:<16 hex>\` from \`GET /v0/opportunities\`, kept 90 days after last computed`,
		);
	}
	return {
		...found.facts,
		computed_at: new Date(found.at).toISOString(),
		last_computed_at: new Date(found.seen).toISOString(),
	};
}

/** What of some cited ids is known: those kept, as computed, and those not. */
export async function citedEvidence(
	store: FlagStore,
	ids: readonly string[],
): Promise<{ known: EvidenceItem[]; unknown: string[] }> {
	const kept =
		store.evidence && ids.length > 0 ? await store.evidence({ op: "get", ids: [...ids] }) : [];
	const found = new Map(kept.map((one) => [one.id, one.facts as unknown as EvidenceItem]));
	return {
		known: ids.flatMap((id) => {
			const one = found.get(id);
			return one ? [one] : [];
		}),
		unknown: ids.filter((id) => !found.has(id)),
	};
}

/** A cited item in a sentence of Plovent's own: its kind and numbers, never what the page sent. */
export function citedWords(item: EvidenceItem): string {
	const n = item.numbers;
	const pct = (value: unknown) => (typeof value === "number" ? `${round(value * 100, 1)}%` : "?");
	switch (item.kind) {
		case "conversion_gap":
			return `conversion ${pct(n.conversion_rate)} of ${n.sessions} sessions against the site's median ${pct(n.site_median_rate)}`;
		case "funnel_step":
			return `a saved funnel's step drops ${pct(n.drop_off)} of ${n.entered} against its median step's ${pct(n.funnel_median_drop_off)}`;
		case "rage_clicks":
		case "dead_clicks":
			return `${item.kind === "rage_clicks" ? "rage" : "dead"} clicks on one element: ${n.events} in ${n.sessions} sessions (${pct(n.share_of_sessions)} of the page's)`;
		case "exceptions":
			return `an issue raised ${n.events} times in ${n.sessions} sessions`;
		case "scroll_short_of_cta":
			return `${pct(n.reach_rate)} of ${n.views} views scrolled to the most clicked spot`;
		case "slow_page":
			return `p75 LCP ${n.lcp_p75_ms ?? "?"} ms (${n.lcp_rating ?? "unrated"}) over ${n.page_loads} loads`;
		case "traffic_mix":
			return `${n.sessions} sessions by how they came`;
		case "past_experiment":
			return `experiment ${n.experiment_id}, ${n.status}, ${n.conclusion ?? "no conclusion"}`;
		case "ad_match":
			return `an ad group's words matched ${n.score ?? "?"} of 10 by the page's headline, subhead and call to action (a diagnostic, not a lift)`;
		case "url_expanded":
			return `${n.calls} ad visits landed off the router's pages`;
	}
}

/**
 * A proposal's check of what it cites (B3's `evidence_ids`): each id read
 * again, those Plovent computed said by their numbers in its own words, and
 * any it never computed or no longer keeps a warning. Null where it cites
 * nothing. The ids themselves are the proposer's: under `artifacts`, data.
 */
export async function citesCheck(
	store: FlagStore,
	ids: readonly string[],
): Promise<{
	id: string;
	name: string;
	status: "pass" | "warn";
	detail: string;
	artifacts: Json;
} | null> {
	if (ids.length === 0) return null;
	const { known, unknown } = await citedEvidence(store, ids);
	const said = known.map((item) => `${item.kind}: ${citedWords(item)}`);
	const detail = [
		known.length > 0
			? `Cites ${known.length} evidence item${known.length === 1 ? "" : "s"} Plovent computed: ${said.join("; ")}.`
			: "",
		unknown.length > 0
			? `${unknown.length} of ${ids.length} cited id${ids.length === 1 ? " is" : "s are"} no evidence Plovent computed or still keeps (\`GET /v0/opportunities\` answers ids, kept 90 days): what they say is the proposer's claim.`
			: "",
	]
		.filter((part) => part !== "")
		.join(" ");
	return {
		id: "evidence",
		name: "Cited evidence",
		status: unknown.length > 0 ? "warn" : "pass",
		detail,
		artifacts: {
			known: known.map((item) => ({
				id: item.id,
				kind: item.kind,
				page: item.page,
				window: item.window,
			})),
			unknown,
		},
	};
}
