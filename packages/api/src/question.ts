/**
 * `POST /v0/query`: reading a question, pricing it, and answering it. API.md §5.
 *
 * The contract is checked twice: its shape by the schema (`schema.ts`), and
 * here what a shape cannot say — that a math has the property it needs, a
 * breakdown's attribution step exists, a time zone is one. Then the question
 * becomes a plan (`@plovent/query`), the plan is priced from the
 * tables' manifests, refused over its budget, and run.
 *
 * What is not built yet is refused with `not_implemented` and the field at
 * fault, never answered as though it had not been asked: SQL filters, which
 * arrive with SQL; an unordered funnel whose steps both count one event.
 */

import type { WarehouseTableRef } from "@plovent/sql";
import type { FlagDefinition } from "@plovent/flags";
import {
	type ActionStep,
	type Answered,
	type AttributionQuery,
	attributionQuery,
	LOOKBACK_DAYS,
	readAttribution,
	AnswerError,
	type BuildOptions,
	type Chosen,
	type Coverage,
	type DerivedTable,
	allOf,
	type BreakdownPart,
	bracketSpans,
	boxPlotQuery,
	breakdownValues,
	type CohortLine,
	choose,
	DIALECTS,
	type DialectName,
	effectiveMath,
	type Estimate,
	EXPRESSION_ROW,
	estimateScans,
	type FilterNode,
	FilterProblem,
	filterProperties,
	type FunnelAttribution,
	type CorrelationQuery,
	correlationPlan,
	readCorrelation,
	funnelPeriods,
	type FunnelQuery,
	funnelQuery,
	GROUP_KEY_COLUMN,
	heatmapQuery,
	isSessionProperty,
	knownZone,
	type LateIndex,
	MAX_LIMIT,
	type Property,
	type QueryCache,
	type QueryEngine,
	QueryError,
	type QueryPlan,
	type SqlExpression,
	readFunnel,
	readFunnelTimes,
	readFunnelTotalMedian,
	readFunnelTrends,
	type FunnelBins,
	type FunnelLine,
	funnelTimeSpread,
	sharedBins,
	readBoxPlot,
	readHeatmap,
	readRetentionLines,
	readTrend,
	type RetentionQuery,
	retentionQuery,
	LIFECYCLE_STATUSES,
	lifecyclePeriods,
	type LifecycleQuery,
	lifecycleQuery,
	lifecycleWindow,
	type FunnelPaths,
	PATHS_DEFAULTS,
	type PathCleaning,
	type PathsQuery,
	pathsQuery,
	patternOf,
	readLifecycle,
	readPaths,
	readStickiness,
	runChosen,
	stickinessPeriods,
	type StickinessQuery,
	stickinessQuery,
	stickinessWindow,
	type Scan,
	type TableFiles,
	type TimeWindow,
	timestamp,
	type TrendInterval,
	type TrendMath,
	trendPeriods,
	type TrendQuery,
	trendQuery,
	type TrendSeriesSpec,
	UTC,
	readWebOverview,
	readWebStats,
	comparedTo,
	type Formula,
	FormulaError,
	formulaLines,
	isCompareTo,
	parseFormula,
	previousPeriod,
	SESSION_MATHS,
	type WebGoal,
	type WebOverviewQuery,
	webOverviewQuery,
	type WebStatsQuery,
	webStatsQuery,
	type WeekStart,
	Zone,
	type ZoneUnit,
	type SqlView,
	isVirtualRevenue,
	type RevenueReads,
} from "@plovent/query";
import * as v from "valibot";
import { ApiError, invalid, notConfigured, notImplemented } from "./errors.ts";
import { type Actions, type Named, namedOf, withAction } from "./actions.ts";
import type { Cohorts } from "./cohorts.ts";
import {
	askable,
	cohortPlanOf,
	expressionOf,
	type FilterContext,
	readFilters,
	readOwnFilters,
} from "./filters.ts";
import { countsGroups, groupTypeAt, type GroupTypes } from "./groups.ts";
import { problemOf } from "./issues.ts";
import {
	type Breakdown,
	type FunnelQuestion,
	type FunnelCorrelationQuestion,
	Question,
	type QuestionInput,
	type LifecycleQuestion,
	type PathsV1Question,
	type RetentionQuestion,
	type StickinessQuestion,
	type TrendQuestion,
	type WebOverviewQuestion,
	type AttributionQuestion,
	type WebStatsQuestion,
} from "./schema.ts";
import type { People } from "./people.ts";
import {
	askErrorIssueBreakdowns,
	askErrorIssueCorrelation,
	askErrorIssueReleases,
} from "./issuepanels.ts";
import { askErrorIssues, type IssueState } from "./errorissues.ts";
import { askExperiment, askExperimentExposures } from "./experiments.ts";
import { askExperimentHeatmap, askExperimentReplays } from "./variantviews.ts";
import { askJourneys } from "./journeys.ts";
import { askHeatmapEvents, askPageHeatmap, askScrollDepth } from "./heatmaps.ts";
import type { CrawlerReader } from "./crawlers.ts";
import type { CrawlsReader, ServedReader, VitalsReader } from "./account-analytics.ts";
import type { AiVisibilityReader } from "./aivisibility.ts";
import type { BingReader } from "./bingwebmaster.ts";
import type { SearchReader } from "./searchperformance.ts";
import type { AuditReader } from "./siteaudit.ts";
import type { Scope } from "./scopes.ts";
import { refuseRemovedRevenueKind, seriesCurrency, type TrendRates } from "./revenue.ts";
import type { ProjectSettings } from "./settings.ts";
import { type Clock, instantOf, type WindowInput, windowOf } from "./time.ts";

export interface Answering {
	engine: QueryEngine;
	/** The project a question is about: SQL's tables keep to it. */
	project: string;
	cache?: QueryCache;
	verify_fraction?: number;
	random?: () => number;
	waitUntil?: (promise: Promise<unknown>) => void;
	now: () => number;
	rollup_covers?: (window: TimeWindow, table?: DerivedTable) => Promise<Coverage>;
	/** Where windows' events arrived after their lag: the late index. */
	late_index?: LateIndex;
	weekStart: WeekStart;
	/** The project's time zone: a question's, unless it names one. */
	zone: string;
	/** The most one question may read, in bytes: `QUERY_MAX_BYTES`. */
	maxBytes: number;
	/** A table's live files, from its manifests: what an estimate is made of. A synced one's too. */
	tableFiles?: (table: Scan["table"]) => Promise<TableFiles>;
	/** What the asking token has read this hour, and may. */
	meter?: Meter;
	/** The person objects, where a list asks whose events are whose. */
	people?: People;
	/** The cohorts the question's filters name, fetched before it is read (`cohorts.ts`). */
	cohorts?: Cohorts;
	/** The actions it names, fetched before it is read (`actions.ts`). */
	actions?: Actions;
	/** The project's group types, fetched before a question naming one is read (`groups.ts`). */
	groupTypes?: GroupTypes;
	/** The project's settings, fetched before a question reading one is read (`settings.ts`). */
	settings?: ProjectSettings;
	/** The project's synced tables, which SQL may read too (§5.27); fetched for SQL alone. */
	warehouse?: readonly WarehouseTableRef[];
	/** The views over them, `exchange_rate` and the revenue views, which SQL may read too (§5.35); fetched for SQL alone. */
	views?: readonly SqlView[];
	/**
	 * What SQL reads a person's and a group's revenue now with, `persons.revenue`
	 * and the like (§5.35), or why it cannot; fetched for SQL naming one.
	 */
	revenue?: RevenueReads | { refused: string };
	/** The exchange rates, fetched before a question that converts amounts is read (§5.35). */
	rates?: TrendRates;
	/**
	 * The flag an experiment question names, fetched before it is read: null
	 * where there is none; absent where the deployment keeps no flags.
	 */
	flag?: FlagDefinition | null;
	/**
	 * How the saved experiment whose rule the question reads treats cookieless
	 * visitors, its `cookieless`: what the question takes where it says none.
	 */
	experimentCookieless?: "control" | "visit_days" | "visits";
	/**
	 * The variants that saved experiment's guardrails cut, its `cut_variants`
	 * (§5.45): what the question takes where it says none.
	 */
	experimentCut?: ReadonlyArray<{ key: string; at: number; restored_at: number | null }>;
	/**
	 * That saved experiment's bandit's versions (§5.59), each from when it
	 * applies, epoch ms, null for the first, and its weights by variant key:
	 * what the question takes where it says no `bandit_epochs`.
	 */
	experimentBandit?: ReadonlyArray<{
		from: number | null;
		weights: Record<string, number>;
		/** An optimizer's arm graduated with the version. */
		graduated?: readonly string[];
	}>;
	/**
	 * The project's global holdout's rounds (§5.55): what an experiment
	 * question takes where it says no `held_out`, each from and to epoch ms,
	 * `to` null while it runs.
	 */
	heldOut?: ReadonlyArray<{ salt: string; size: number; from: number; to: number | null }>;
	/** The issues an issue list joins, fetched before it is read: absent where the deployment keeps none. */
	issueState?: IssueState;
	/**
	 * An exception event's properties with the frames stored while their maps
	 * were still loading resolved, where they can be now (§5.22): the same
	 * object where nothing changed. Absent, events are served as stored.
	 */
	translatePending?: (properties: Record<string, unknown>) => Promise<Record<string, unknown>>;
	/**
	 * The catalog and dialect lists are built for, R2 SQL's unless a test
	 * says, and the project's own channel types.
	 */
	build?: Pick<BuildOptions, "catalog" | "dialect" | "channel_rules" | "revenue">;
	/**
	 * When the first event happened, epoch ms, or null before there is one:
	 * what `all` means as a window's start. Of these names, where a trend
	 * gives them; of any event, where not.
	 */
	firstEvent?: (events?: ReadonlyArray<string | null>) => Promise<number | null>;
	/**
	 * The project's AI evaluations, fetched before a question about their
	 * results is read: their names and their current rules (§5.43).
	 */
	evaluations?: readonly Record<string, unknown>[];
	/** Where a person watches a session's recording, where the deployment has a player (§5.8). */
	player?: (session: string) => string;
	/**
	 * The requests AI bots made of the project's zones, as Cloudflare counts
	 * them, for `web_ai_bots` (§5.49): absent where the deployment reads none.
	 */
	crawlers?: CrawlerReader;
	/**
	 * Core Web Vitals by path, as Cloudflare Web Analytics measured them of
	 * the project's hosts, for `web_vitals` (§5.50): absent where the
	 * deployment reads none.
	 */
	vitals?: VitalsReader;
	/**
	 * The pages the project's site served, counted for everyone, for
	 * `web_served` (§5.46): absent where the deployment counts none.
	 */
	served?: ServedReader;
	/**
	 * What search crawlers were answered and the pages not found people
	 * asked for, as the site's Worker counted them, for `crawls` (§5.49):
	 * absent where the deployment counts none.
	 */
	crawls?: CrawlsReader;
	/**
	 * The project's Search Console connections and the tables their reads
	 * made, for `search_performance` (§5.72): absent where the deployment
	 * keeps none.
	 */
	search?: SearchReader;
	/**
	 * The project's daily site audit, its hosts, runs and tables, for
	 * `site_audit` and `site_audit_page` (§5.72): absent where the
	 * deployment runs none.
	 */
	audit?: AuditReader;
	/**
	 * The project's Bing Webmaster Tools connections and the tables their
	 * reads made, for `bing_performance` and the site audit's Bing findings
	 * (§5.72): absent where the deployment keeps none.
	 */
	bing?: BingReader;
	/**
	 * The project's AI visibility and the table its runs write, for
	 * `ai_visibility` (§5.72): absent where the deployment runs none.
	 */
	aiVisibility?: AiVisibilityReader;
}

/**
 * What a question's plans are built with: the project's rows, which every
 * table it reads keeps to, in the catalog and dialect it is answered from.
 */
export function buildOf(answering: Pick<Answering, "project" | "build">): BuildOptions {
	return { ...answering.build, project: answering.project };
}

/**
 * A token's hourly budget: API.md §3.9. PostHog meters its personal API keys
 * the same way, by the bytes their queries read in an hour; a budget per
 * question alone would let a runaway agent ask a thousand affordable ones.
 */
export interface Meter {
	/** The most the token may read in an hour, in bytes. */
	budget: number;
	/** When this hour ends, epoch ms. */
	resets: number;
	used(): Promise<number>;
	/** Adds what a question read. Not waited for. */
	charge(bytes: number): void;
}

const KINDS = new Set([
	"trend",
	"funnel",
	"funnel_correlation",
	"retention",
	"stickiness",
	"lifecycle",
	"paths",
	"paths_v1",
	"web_overview",
	"web_stats",
	"web_ai_bots",
	"web_vitals",
	"web_served",
	"crawls",
	"search_performance",
	"search_opportunities",
	"site_audit",
	"site_audit_page",
	"bing_performance",
	"ai_visibility",
	"attribution",
	"heatmap",
	"scroll_depth",
	"heatmap_events",
	"experiment",
	"experiment_exposures",
	"experiment_replays",
	"experiment_heatmap",
	"error_issues",
	"error_issue_breakdowns",
	"error_issue_releases",
	"error_issue_correlation",
	"events",
	"persons",
	"recordings",
	"actors",
	"ai_traces",
	"ai_trace",
	"ai_sessions",
	"ai_users",
	"ai_evaluation_runs",
	"ai_evaluation_summary",
]);

/** A question from a request body, or the error saying which field is wrong. */
export function readQuestion(body: unknown): QuestionInput {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw invalid(
			"invalid_value",
			'the body must be a JSON object: a question, such as `{"kind": "trend", ...}`',
		);
	}
	// PostHog's revenue dashboard's kinds, gone with it: refused by name (§5.35).
	refuseRemovedRevenueKind((body as { kind?: unknown }).kind);
	const result = v.safeParse(Question, body);
	if (result.success) return result.output;
	const kind =
		typeof body === "object" && body !== null ? (body as { kind?: unknown }).kind : undefined;
	throw problemOf(
		result.issues,
		typeof kind === "string" && KINDS.has(kind) ? `a ${kind}` : "a question",
	);
}

/**
 * The scope a question needs, as `/v0/query` chooses it: counts need
 * `query:read`; rows are data, and need their own. A saved insight's answer
 * needs the same, beside the insight's own read scope (§5.28).
 */
export function questionScope(question: QuestionInput): Scope {
	switch (question.kind) {
		case "events":
			return "event:read";
		case "persons":
			return "person:read";
		case "recordings":
		case "experiment_replays":
			return "session_recording:read";
		case "experiment_heatmap":
		case "heatmap":
		case "scroll_depth":
		case "heatmap_events":
			return "heatmap:read";
		case "error_issues":
		case "error_issue_breakdowns":
		case "error_issue_releases":
		case "error_issue_correlation":
			// An issue's name and description are an exception's message, and
			// its breakdowns are its events' properties: data.
			return "error_tracking:read";
		case "actors":
			// Who is behind a number is data: people, or groups.
			return countsGroups(question) ? "group:read" : "person:read";
		case "ai_traces":
		case "ai_trace":
		case "ai_sessions":
		case "ai_users":
		// An evaluation's reasoning quotes the conversation it judged (§5.43).
		case "ai_evaluation_runs":
		case "ai_evaluation_summary":
			// Prompts, outputs and who asked them: PostHog's scope for them (§5.34).
			return "llm_analytics:read";
		default:
			return "query:read";
	}
}

/**
 * The questions answered whole: the lists answer a page at a time
 * (`lists.ts`), and AI observability's, `web_ai_bots` and `web_vitals` are
 * answered by `aitraces.ts`, `aibots.ts` and `webvitals.ts`, which the router
 * asks.
 */
export type WholeQuestion = Exclude<
	QuestionInput,
	{
		kind:
			| "events"
			| "persons"
			| "recordings"
			| "actors"
			| "ai_traces"
			| "ai_trace"
			| "ai_sessions"
			| "ai_users"
			| "ai_evaluation_runs"
			| "ai_evaluation_summary"
			| "web_ai_bots"
			| "web_vitals"
			| "web_served"
			| "crawls"
			| "search_performance"
			| "search_opportunities"
			| "site_audit"
			| "site_audit_page"
			| "bing_performance"
			| "ai_visibility";
	}
>;

export async function ask(question: WholeQuestion, answering: Answering): Promise<unknown> {
	switch (question.kind) {
		case "trend":
			return askTrend(question, answering);
		case "funnel":
			return askFunnel(question, answering);
		case "funnel_correlation":
			return askFunnelCorrelation(question, answering);
		case "retention":
			return askRetention(question, answering);
		case "stickiness":
			return askStickiness(question, answering);
		case "lifecycle":
			return askLifecycle(question, answering);
		case "paths":
			return askJourneys(question, answering);
		case "paths_v1":
			return askPathsV1(question, answering);
		case "web_overview":
			return askWebOverview(question, answering);
		case "web_stats":
			return askWebStats(question, answering);
		case "attribution":
			return askAttribution(question, answering);
		case "heatmap":
			return askPageHeatmap(question, answering);
		case "scroll_depth":
			return askScrollDepth(question, answering);
		case "heatmap_events":
			return askHeatmapEvents(question, answering);
		case "experiment":
			return askExperiment(question, answering);
		case "experiment_exposures":
			return askExperimentExposures(question, answering);
		case "experiment_replays":
			return askExperimentReplays(question, answering);
		case "experiment_heatmap":
			return askExperimentHeatmap(question, answering);
		case "error_issues":
			return askErrorIssues(question, answering);
		case "error_issue_breakdowns":
			return askErrorIssueBreakdowns(question, answering);
		case "error_issue_releases":
			return askErrorIssueReleases(question, answering);
		case "error_issue_correlation":
			return askErrorIssueCorrelation(question, answering);
	}
}

// ---------------------------------------------------------------------------
// What every question shares.

export interface Setting {
	zone: Zone;
	clock: Clock;
	filters: FilterNode | undefined;
	/** The cohorts the question's filters name. */
	cohorts?: Cohorts;
	/** The actions it names. */
	actions?: Actions;
	/** The project's group types, where it names one. */
	groupTypes?: GroupTypes;
	/** What its filters, and its series' and steps', are read with. */
	context: FilterContext;
	person_properties: "at_event" | "current";
	/** The budget this question runs under. */
	max_bytes: number;
}

export function settingOf(
	question: Pick<TrendQuestion, "timezone" | "max_bytes"> & {
		filters?: TrendQuestion["filters"];
		person_properties?: "at_event" | "current" | undefined;
		filter_test_accounts?: boolean | undefined;
	},
	answering: Answering,
	/** Whether its filters may read session properties: trends, funnels and web analytics questions. */
	sessions = false,
	/** The types of the project's test account filters it reads: all, unless said. */
	testTypes?: readonly string[],
): Setting {
	const name = question.timezone ?? answering.zone;
	if (!knownZone(name)) {
		throw invalid(
			"invalid_value",
			`\`timezone\` must be an IANA time zone, such as \`Europe/Berlin\` or \`UTC\`; \`${name}\` is not one`,
			"timezone",
		);
	}
	const zone = Zone.of(name);
	const clock: Clock = { now: answering.now(), weekStart: answering.weekStart, zone };
	if (question.max_bytes !== undefined && question.max_bytes > answering.maxBytes) {
		throw invalid(
			"invalid_value",
			`\`max_bytes\` can lower this deployment's limit, ${answering.maxBytes} bytes, not raise it`,
			"max_bytes",
		);
	}
	const context: FilterContext = {
		cohorts: answering.cohorts,
		sessions,
		groupTypes: answering.groupTypes,
		actions: answering.actions,
		pathCleaning: answering.settings?.path_cleaning_filters,
	};
	const own = readFilters(question.filters, "filters", clock, context);
	const tests = question.filter_test_accounts
		? testAccountsOf(answering, clock, context, testTypes)
		: undefined;
	return {
		zone,
		clock,
		filters: own && tests ? { all: [own, tests] } : (own ?? tests),
		...(answering.cohorts ? { cohorts: answering.cohorts } : {}),
		...(answering.actions ? { actions: answering.actions } : {}),
		...(answering.groupTypes ? { groupTypes: answering.groupTypes } : {}),
		context,
		person_properties: question.person_properties ?? "at_event",
		max_bytes: question.max_bytes ?? answering.maxBytes,
	};
}

/**
 * The project's test account filters, as PostHog's `filterTestAccounts`
 * adds them to a question's own; those of `types` alone, where said. One
 * that cannot be read now, such as a cohort since deleted, says so.
 */
function testAccountsOf(
	answering: Answering,
	clock: Clock,
	context: FilterContext,
	types: readonly string[] | undefined,
): FilterNode | undefined {
	const given = (answering.settings?.test_account_filters ?? []).filter(
		(filter) => !types || types.includes((filter as { type?: string }).type ?? ""),
	);
	if (given.length === 0) return undefined;
	try {
		return readFilters(given as TrendQuestion["filters"], "test_account_filters", clock, context);
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
		throw new ApiError(error.status, {
			...error.body,
			detail: `the project's test account filters cannot be read with this question: ${error.body.detail}`,
			attr: "filter_test_accounts",
		});
	}
}

/**
 * A window whose start is `all`, from when the first event happened, as
 * PostHog's `all` is — the first of a trend's events, the first of any for
 * the rest; or, before there is one, from the question's default start.
 *
 * From the start of the period it happened in, which changes no answer —
 * nothing happened before it — and starts the window where the rollup and
 * the count table can answer it: the first event's own instant, rounded to
 * five minutes, starts on no quarter hour.
 */
export async function fromTheStart(
	window: WindowInput | undefined,
	answering: Answering,
	clock: Clock,
	unit: ZoneUnit,
	events?: ReadonlyArray<string | null>,
): Promise<WindowInput | undefined> {
	if (window?.from !== "all") return window;
	if (!answering.firstEvent) {
		throw notConfigured("`all` needs the time of the first event, and nothing here can ask it");
	}
	const first = await answering.firstEvent(events);
	if (first === null) return { ...window, from: undefined };
	return { ...window, from: (clock.zone ?? UTC).startOf(first, unit, clock.weekStart) };
}

/**
 * The most cells — periods × series × breakdown values — one answer holds.
 * A question's rows are held in the Worker, a hundred bytes or so each, and
 * PostHog allows retention as many (`MAX_SELECT_RETENTION_LIMIT`). It was
 * R2 SQL's 10,000 rows until R2 SQL stopped capping them.
 */
export const MAX_CELLS = 100_000;

/** Too many cells for one answer: say so before asking. */
function cellsWithin(cells: number, what: string): void {
	if (cells > MAX_CELLS) {
		throw invalid(
			"invalid_value",
			`this ${what} would answer about ${cells} cells, and one answer holds at most ${MAX_CELLS}: ask for a shorter window, a longer interval, fewer series, or fewer breakdown values`,
		);
	}
}

export type Outcome =
	| { dry: true; chosen: Chosen; estimate: Estimate | null }
	| {
			dry: false;
			answered: Answered;
			estimate: Estimate | null;
			/** When the events table it read last took a commit, epoch ms, where its manifests say. */
			committed_at?: number;
	  };

/**
 * When the events table last took a commit, where `plan` reads it and the
 * manifests can be read: from the files pricing read, kept a minute. What
 * an answer says it holds the events of (`committed_through`).
 */
async function committedOf(plan: QueryPlan, answering: Answering): Promise<number | undefined> {
	if (!answering.tableFiles || !plan.scans?.some((scan) => scan.table === "events"))
		return undefined;
	try {
		return (await answering.tableFiles("events")).committed_at;
	} catch {
		return undefined;
	}
}

/**
 * Chooses the plan, prices it, and runs it unless it is a dry run or over its
 * budget. Engine failures become API errors: R2 SQL refusing the SQL is the
 * one the asker can act on, and says what it said.
 */
async function answerQuestion(
	build: (given: BuildOptions) => QueryPlan,
	window: TimeWindow,
	question: WholeQuestion,
	setting: Setting,
	answering: Answering,
): Promise<Outcome> {
	const [outcome] = await answerAll([{ build, window }], question, setting, answering);
	return outcome as Outcome;
}

/**
 * Plans asked together — a window and the period before it — chosen,
 * priced together, so the budget and the hour bound both, and run at once.
 */
export async function answerAll(
	asks: ReadonlyArray<{ build: (given: BuildOptions) => QueryPlan; window: TimeWindow }>,
	question: Pick<WholeQuestion, "dry_run" | "refresh" | "max_bytes"> & {
		raw?: boolean | undefined;
	},
	setting: Setting,
	answering: Answering,
): Promise<Outcome[]> {
	const chosen = await Promise.all(
		asks.map(({ build, window }) =>
			choose(
				build,
				window,
				"raw" in question && question.raw === true,
				answering,
				buildOf(answering),
			),
		),
	);
	const estimates = await pricedAll(
		chosen.map((one) => one.plan),
		question,
		setting,
		answering,
	);
	if (question.dry_run) {
		return chosen.map((one, i) => ({ dry: true, chosen: one, estimate: estimates[i] ?? null }));
	}
	const [answered, committed] = await Promise.all([
		Promise.all(chosen.map((one) => runOne(one, question.refresh === true, answering))),
		Promise.all(chosen.map((one) => committedOf(one.plan, answering))),
	]);
	return answered.map((one, i) => {
		// A cached answer read nothing.
		const read = one.result.cached ? 0 : (one.result.scanned_bytes ?? 0);
		if (answering.meter && read > 0) answering.meter.charge(read);
		const at = committed[i];
		return {
			dry: false,
			answered: one,
			estimate: estimates[i] ?? null,
			...(at === undefined ? {} : { committed_at: at }),
		};
	});
}

/**
 * A plan's price, from the manifests, and the refusals it can earn: over its
 * token's hour, or over its own budget. Not refused for a dry run, which
 * reads nothing.
 */
export async function priced(
	plan: QueryPlan,
	question: { dry_run?: boolean | undefined; max_bytes?: number | undefined },
	setting: Pick<Setting, "max_bytes">,
	answering: Answering,
): Promise<Estimate | null> {
	const [estimate] = await pricedAll([plan], question, setting, answering);
	return estimate ?? null;
}

/**
 * Plans priced together: refused as one, by what they would read between
 * them. A question that cannot be priced is never let through on trust:
 * - **its manifests unread**, where the deployment prices questions (the
 *   catalog unreachable, its token refused): refused, 503, and not run, as
 *   nothing says how much it would read;
 * - **unpriced by design** — the deployment has no `TABLES` and
 *   `R2_CATALOG_TOKEN` to price with, or its builder says nothing of what it
 *   scans — capped: taken to read its whole budget, its `max_bytes`, against
 *   its token's hour, so it runs only where the hour has that much left, and
 *   charged what Basin reports it read after, as every question is.
 */
async function pricedAll(
	plans: readonly QueryPlan[],
	question: { dry_run?: boolean | undefined; max_bytes?: number | undefined },
	setting: Pick<Setting, "max_bytes">,
	answering: Answering,
): Promise<Array<Estimate | null>> {
	const prices = await Promise.all(plans.map((plan) => priceOf(plan, answering)));
	if (prices.some((price) => price === "failed")) {
		throw new ApiError(
			503,
			{
				type: "server_error",
				code: "pricing_unavailable",
				detail:
					"this question was not run: the tables' manifests could not be read to price it, and a question is not run unpriced where the deployment prices them. Try again in a minute",
			},
			{ "retry-after": "60" },
		);
	}
	const estimates = prices.map((price) => (typeof price === "string" ? null : price));
	if (
		estimates.some((estimate) => !estimate) &&
		(question.dry_run || question.max_bytes !== undefined)
	) {
		throw notConfigured(
			"pricing a question needs the tables' manifests: the TABLES bucket binding and the R2_CATALOG_TOKEN secret",
		);
	}
	if (question.dry_run) return estimates;
	const together = sumOf(estimates);
	if (answering.meter) {
		await withinHour(answering.meter, together ?? setting.max_bytes, answering.now());
	}
	if (together && together.bytes > setting.max_bytes) {
		throw new ApiError(422, {
			type: "invalid_request",
			code: "over_budget",
			detail: `this question would read about ${together.bytes} bytes, over its budget of ${setting.max_bytes}: ask for a shorter window, or fewer properties`,
			attr: question.max_bytes === undefined ? undefined : "max_bytes",
			extra: { estimate: together, max_bytes: setting.max_bytes },
		});
	}
	return estimates;
}

/** Estimates added up; null where none could be made. */
function sumOf(estimates: ReadonlyArray<Estimate | null>): Estimate | null {
	if (estimates.length === 1) return estimates[0] ?? null;
	if (estimates.some((estimate) => !estimate)) return null;
	return (estimates as Estimate[]).reduce((a, b) => ({
		...a,
		bytes: a.bytes + b.bytes,
		billed_bytes: a.billed_bytes + b.billed_bytes,
		cost_usd: a.cost_usd + b.cost_usd,
		files: a.files + b.files,
	}));
}

/**
 * Refuses a question that would take its token past its hourly budget: by
 * its estimate, or, unpriced, by its whole budget, the bytes given.
 */
async function withinHour(meter: Meter, estimate: Estimate | number, now: number): Promise<void> {
	const used = await meter.used();
	const priced = typeof estimate !== "number";
	const after = used + (priced ? estimate.bytes : estimate);
	if (used < meter.budget && after <= meter.budget) return;
	const would = priced
		? `this question would take it to about ${after}`
		: `this question, unpriced, is taken to read its whole budget, ${estimate} bytes, which would take it to ${after}`;
	throw new ApiError(
		429,
		{
			type: "throttled_error",
			code: "hourly_budget",
			detail: `this token has read ${used} bytes this hour, and ${would}: its budget is ${meter.budget} bytes an hour, and resets at ${new Date(meter.resets).toISOString()}`,
			extra: {
				used,
				budget: meter.budget,
				...(priced ? { estimate } : { unpriced: true, max_bytes: estimate }),
			},
		},
		{ "retry-after": String(Math.max(1, Math.ceil((meter.resets - now) / 1000))) },
	);
}

/**
 * What a plan costs to read, from the manifests: its estimate; unpriced,
 * where its builder says nothing of what it scans or the deployment cannot
 * price; or failed, where the manifests could not be read.
 */
async function priceOf(
	plan: QueryPlan,
	answering: Answering,
): Promise<Estimate | "unpriced" | "failed"> {
	if (!plan.scans || !answering.tableFiles) return "unpriced";
	const read = answering.tableFiles;
	try {
		const tables = [...new Set(plan.scans.map((scan) => scan.table))];
		const files = await Promise.all(
			tables.map(async (table) => [table, await read(table)] as const),
		);
		return estimateScans(plan.scans, Object.fromEntries(files)) ?? "unpriced";
	} catch (error) {
		console.error("could not price a plan", error instanceof Error ? error.message : "error");
		return "failed";
	}
}

/** Runs a chosen plan, with the engine's failures as API errors. */
async function runOne(chosen: Chosen, refresh: boolean, answering: Answering): Promise<Answered> {
	try {
		return await runChosen(chosen, {
			engine: answering.engine,
			refresh,
			now: answering.now,
			...(answering.cache ? { cache: answering.cache } : {}),
			...(answering.verify_fraction === undefined
				? {}
				: { verify_fraction: answering.verify_fraction }),
			...(answering.random ? { random: answering.random } : {}),
			...(answering.waitUntil ? { waitUntil: answering.waitUntil } : {}),
		});
	} catch (error) {
		throw engineError(error);
	}
}

/** What an engine failure is, as the API says it. */
export function engineError(error: unknown): unknown {
	// A question's failure carries its plan; a streamed answer's is the engine's own.
	const cause = error instanceof AnswerError ? error.cause : error;
	// Refused before the engine was asked, as SQL holding a NUL is (`nul.ts`): the API's own, as it is.
	if (cause instanceof ApiError) return cause;
	if (!(error instanceof AnswerError) && !(cause instanceof QueryError)) return error;
	const sql = error instanceof AnswerError ? error.plan.sql : (cause as QueryError).sql;
	if (cause instanceof QueryError && cause.status === 400) {
		return new ApiError(422, {
			type: "invalid_request",
			code: "engine_refused",
			detail: cause.message,
			extra: { sql },
		});
	}
	if (cause instanceof QueryError && cause.status === 429) {
		return new ApiError(
			429,
			{ type: "throttled_error", code: "throttled", detail: cause.message },
			{ "retry-after": "5" },
		);
	}
	const message = error instanceof Error ? error.message : String(error);
	console.error("query failed", message);
	return new ApiError(502, { type: "server_error", code: "engine_failed", detail: message });
}

/**
 * Runs a plan the way discovery's are run: no question, no budget, the
 * engine's failures as API errors.
 */
export async function run(
	build: (given: BuildOptions) => QueryPlan,
	window: TimeWindow,
	flags: { raw?: boolean | undefined; refresh?: boolean | undefined },
	answering: Answering,
): Promise<Answered> {
	const chosen = await choose(build, window, flags.raw === true, answering, buildOf(answering));
	return runOne(chosen, flags.refresh === true, answering);
}

/** An answer's `meta`, in UTC: discovery's. */
export function metaOf(answered: Answered): Record<string, unknown> {
	return outcomeMeta({ dry: false, answered, estimate: null }, UTC);
}

/** A question's `meta`, in its zone, with what it was priced at. */
export function outcomeMeta(outcome: Outcome, zone: Zone): Record<string, unknown> {
	const chosen = outcome.dry ? outcome.chosen : outcome.answered;
	const { plan, window, declined, until } = chosen;
	const estimate = outcome.estimate
		? {
				bytes: outcome.estimate.bytes,
				billed_bytes: outcome.estimate.billed_bytes,
				cost_usd: outcome.estimate.cost_usd,
				files: outcome.estimate.files,
			}
		: undefined;
	const result = outcome.dry ? null : outcome.answered.result;
	// What the answer holds: the table's commits up to when it was computed, a cached one's then.
	const committed =
		outcome.dry || outcome.committed_at === undefined
			? undefined
			: Math.min(outcome.committed_at, result?.computed_at ?? outcome.committed_at);
	return {
		window: { from: zone.iso(window.from.getTime()), to: zone.iso(window.to.getTime()) },
		timezone: zone.name,
		source: plan.source === "rollup" ? (until ? "mixed" : "rollup") : "raw",
		...(until ? { rollup_until: zone.iso(until.getTime()) } : {}),
		...(declined ? { rollup_declined: declined } : {}),
		cached: result?.cached === true,
		...(result?.computed_at === undefined
			? {}
			: { computed_at: new Date(result.computed_at).toISOString().replace(".000Z", "Z") }),
		...(committed === undefined ? {} : { committed_through: zone.iso(committed) }),
		...(result?.scanned_bytes === undefined ? {} : { scanned_bytes: result.scanned_bytes }),
		...(result?.files_scanned === undefined ? {} : { files_scanned: result.files_scanned }),
		...(estimate ? { estimate } : {}),
		...(result && result.rows.length >= MAX_LIMIT ? { truncated: true } : {}),
		sql: plan.sql,
	};
}

// ---------------------------------------------------------------------------
// Trends.

/**
 * PostHog's maths of groups, as the query counts them: a group's `dau` is
 * its `unique_group`, and its first time a person's, with the group in the
 * person's place.
 */
const GROUP_MATHS = {
	unique_group: "dau",
	first_time_for_group: "first_time_for_user",
	first_matching_event_for_group: "first_matching_event_for_user",
} as const satisfies Record<string, TrendMath>;

/**
 * The maths `math_group_type_index` has count groups in place of people:
 * PostHog's `is_groups_math`, and the per-actor maths, whose counts per
 * group PostHog's own tests spell out
 * (`test_trends_count_per_group_average_daily`, skipped there as not built).
 */
const GROUPABLE = new Set<TrendMath>([
	"dau",
	"weekly_active",
	"monthly_active",
	"avg_count_per_actor",
	"min_count_per_actor",
	"max_count_per_actor",
	"median_count_per_actor",
	"p75_count_per_actor",
	"p90_count_per_actor",
	"p95_count_per_actor",
	"p99_count_per_actor",
]);

/** A trend series' math, and the group type it counts in place of people, if one. */
function mathOf(
	given: TrendQuestion["series"][number],
	at: string,
	setting: Setting,
): { math: TrendMath; group?: string } {
	const named = given.math ?? "total";
	const groups = Object.hasOwn(GROUP_MATHS, named)
		? GROUP_MATHS[named as keyof typeof GROUP_MATHS]
		: undefined;
	const math = groups ?? (named as TrendMath);
	const index = given.math_group_type_index;
	if (index === undefined) {
		if (groups) {
			throw invalid(
				"missing_field",
				`\`${named}\` counts groups: \`${at}.math_group_type_index\` names their type`,
				`${at}.math_group_type_index`,
			);
		}
		return { math };
	}
	if (!groups && !GROUPABLE.has(math)) {
		throw invalid(
			"invalid_value",
			"`math_group_type_index` is for `unique_group`, `first_time_for_group`, `first_matching_event_for_group`, `dau`, `weekly_active`, `monthly_active` and the per-actor maths",
			`${at}.math_group_type_index`,
		);
	}
	return { math, group: groupTypeAt(index, `${at}.math_group_type_index`, setting.groupTypes) };
}

/**
 * What a breakdown reads: an event's property, a person's, a session's, the
 * event's own field, or a group's, of the type its index names; a URL
 * normalized where asked.
 */
function breakdownOf(
	breakdown: Exclude<v.InferOutput<typeof Breakdown>, { type: "cohort" }>,
	attr: string,
	setting: Setting,
	/** The project's path cleaning filters, where `breakdown_path_cleaning` asks. */
	cleaning?: readonly PathCleaning[],
): BreakdownPart {
	const bins =
		"histogram_bin_count" in breakdown && breakdown.histogram_bin_count !== undefined
			? breakdown.histogram_bin_count
			: undefined;
	// PostHog's: a property's value alone, not an expression's, an event's own field's, or a bin.
	const cleaned =
		cleaning?.length &&
		bins === undefined &&
		breakdown.type !== "sql" &&
		breakdown.type !== "event_metadata";
	const normalized = {
		...(cleaned ? { cleaning } : {}),
		...(breakdown.normalize_url ? { normalize_url: true } : {}),
		...(bins === undefined ? {} : { bins }),
	};
	if (breakdown.type === "group") {
		const group_type = groupTypeAt(
			breakdown.group_type_index,
			`${attr}.group_type_index`,
			setting.groupTypes,
		);
		return { property: { type: "group", key: breakdown.property, group_type }, ...normalized };
	}
	if (breakdown.type === "sql") {
		return { sql: expressionOf(breakdown.property, "value", `${attr}.property`), ...normalized };
	}
	if (breakdown.type === "event_metadata") {
		// PostHog's `$group_N`: the event's key in the group type at index N.
		const index = GROUP_KEY_COLUMN.exec(breakdown.property)?.[1];
		const group_type =
			index === undefined
				? undefined
				: groupTypeAt(Number(index), `${attr}.property`, setting.groupTypes);
		return {
			property: {
				type: "event_metadata",
				key: breakdown.property,
				...(group_type === undefined ? {} : { group_type }),
			},
			...normalized,
		};
	}
	if (breakdown.type === "session" && !isSessionProperty(breakdown.property)) {
		throw invalid(
			"invalid_value",
			`\`${breakdown.property}\` is not one of PostHog's session properties, such as \`$channel_type\` or \`$entry_pathname\``,
			`${attr}.property`,
		);
	}
	const property: Property = { type: breakdown.type, key: breakdown.property };
	askable(property, `${attr}.property`);
	return { property, ...normalized };
}

type PropertyBreakdown = Exclude<v.InferOutput<typeof Breakdown>, { type: "cohort" }>;

/** Whether a breakdown reads a person's revenue now, `$virt_revenue` or `$virt_mrr` (§5.35). */
const personRevenuePart = (part: BreakdownPart) =>
	part.property?.type === "person" && isVirtualRevenue(part.property.key);

/** The project's path cleaning filters, where a question asks for them by `breakdown_path_cleaning`. */
function pathCleaningOf(
	asked: boolean | undefined,
	answering: Answering,
): readonly PathCleaning[] | undefined {
	return asked ? answering.settings?.path_cleaning_filters : undefined;
}

/**
 * A breakdown by cohort's lines, each cohort's people read as a cohort
 * filter's are: none where it breaks down by properties. Alone, as PostHog's.
 */
function cohortsOf(
	breakdowns: ReadonlyArray<v.InferOutput<typeof Breakdown>> | undefined,
	setting: Setting,
): CohortLine[] | undefined {
	const at = (breakdowns ?? []).findIndex((given) => given.type === "cohort");
	if (at < 0) return undefined;
	if ((breakdowns ?? []).length > 1) {
		throw invalid(
			"invalid_value",
			"a breakdown by cohort is the only one, as PostHog's: its lines are the cohorts",
			"breakdowns",
		);
	}
	const given = (breakdowns as ReadonlyArray<v.InferOutput<typeof Breakdown>>)[at] as {
		type: "cohort";
		cohorts: Array<number | "all">;
	};
	const seen = new Set<string>();
	return given.cohorts.flatMap((cohort, i) => {
		const key = String(cohort);
		if (seen.has(key)) return [];
		seen.add(key);
		return [
			{
				key,
				plan:
					cohort === "all"
						? null
						: cohortPlanOf(
								cohort,
								`breakdowns[${at}].cohorts[${i}]`,
								setting.clock,
								setting.context,
							),
			},
		];
	});
}

/** The group type a question counts in place of people: its `aggregation_group_type_index`. */
function aggregationOf(
	question: { aggregation_group_type_index?: number | undefined },
	setting: Setting,
): { aggregation?: string } {
	const index = question.aggregation_group_type_index;
	if (index === undefined) return {};
	return {
		aggregation: groupTypeAt(index, "aggregation_group_type_index", setting.groupTypes),
	};
}

const PROPERTY_MATHS = new Set<TrendMath>([
	"sum",
	"avg",
	"min",
	"max",
	"median",
	"p75",
	"p90",
	"p95",
	"p99",
]);

/** A trend question, read: its query, and the period before's where it compares. */
export async function trendOf(question: TrendQuestion, answering: Answering) {
	// Its events may be filtered by the session each is in, as PostHog's trends may.
	const setting = settingOf(question, answering, true);
	const interval: TrendInterval = question.interval ?? "day";
	const nameds = question.series.map((given, index) => namedIn(given, `series[${index}]`, setting));
	const events = firstOf(nameds);
	const window = windowOf(
		await fromTheStart(
			question.window,
			answering,
			setting.clock,
			interval === "total" ? "day" : interval,
			events,
		),
		"-7d",
		setting.clock,
	);
	const series = question.series.map((given, index): TrendSeriesSpec => {
		const at = `series[${index}]`;
		const { math, group } = mathOf(given, at, setting);
		const named = nameds[index] as Named;
		const spec: TrendSeriesSpec = { event: named.event, math, ...(group ? { group } : {}) };
		if (PROPERTY_MATHS.has(math)) {
			if (!given.math_property) {
				throw invalid(
					"missing_field",
					`\`${math}\` is of a property: \`${at}.math_property\` names it`,
					`${at}.math_property`,
				);
			}
			// PostHog reads `$session_duration` as a session's without being told.
			const sessionMath =
				given.math_property_type === "session_properties" ||
				(given.math_property_type === undefined && given.math_property === "$session_duration");
			if (sessionMath && !SESSION_MATHS.has(given.math_property)) {
				throw invalid(
					"invalid_value",
					`a session's math is of \`${[...SESSION_MATHS].join("`, `")}\`, as PostHog's is`,
					`${at}.math_property`,
				);
			}
			spec.property = {
				type: sessionMath
					? "session"
					: given.math_property_type === "person_properties"
						? "person"
						: "event",
				key: given.math_property,
			};
			askable(spec.property, `${at}.math_property`);
		} else {
			for (const field of ["math_property", "math_property_type"] as const) {
				if (given[field] !== undefined) {
					throw invalid(
						"invalid_value",
						`\`${field}\` needs a property math, such as \`sum\``,
						`${at}.${field}`,
					);
				}
			}
		}
		// PostHog's `math_property_revenue_currency`: the amounts converted to the base currency (§5.35).
		if (given.math_property_revenue_currency !== undefined) {
			spec.currency = seriesCurrency(
				given.math_property_revenue_currency,
				math,
				spec.property,
				question.display,
				at,
			);
		}
		// PostHog's `math_hogql`, in this API's SQL.
		if (math === "sql") {
			if (!given.math_sql) {
				throw invalid(
					"missing_field",
					`\`sql\` is an aggregate in SQL: \`${at}.math_sql\` is it`,
					`${at}.math_sql`,
				);
			}
			spec.expression = expressionOf(given.math_sql, "aggregate", `${at}.math_sql`);
		} else if (given.math_sql !== undefined) {
			throw invalid("invalid_value", '`math_sql` is `math: "sql"`\'s', `${at}.math_sql`);
		}
		const { filters } = withAction(
			named,
			readOwnFilters(given, at, setting.clock, setting.context),
		);
		if (filters) spec.filters = filters;
		return spec;
	});
	const cohorts = cohortsOf(question.breakdowns, setting);
	const cleaning = pathCleaningOf(question.breakdown_path_cleaning, answering);
	const parts = cohorts
		? []
		: (question.breakdowns ?? []).map((given, i) =>
				breakdownOf(given as PropertyBreakdown, `breakdowns[${i}]`, setting, cleaning),
			);
	// A person's revenue now is joined to the rows a series counts; a first time's are its own.
	const firstTime = series.some(
		(spec) => spec.math === "first_time_for_user" || spec.math === "first_matching_event_for_user",
	);
	if (firstTime && parts.some(personRevenuePart)) {
		throw invalid(
			"invalid_value",
			"a first-time math is not broken down by a person's revenue: break down another math, or filter by it",
			"breakdowns",
		);
	}
	const breakdown = parts.length > 0 || cohorts ? (cohorts ?? parts) : undefined;
	const limit = question.breakdown_limit ?? 25;
	const query: TrendQuery = {
		window,
		interval,
		zone: setting.zone.name,
		week_start: answering.weekStart,
		series,
		...(setting.filters ? { filters: setting.filters } : {}),
		...(breakdown
			? {
					breakdown: {
						parts,
						...(cohorts ? { cohorts } : {}),
						limit,
						hide_other: question.breakdown_hide_other === true,
					},
				}
			: {}),
		person_properties: setting.person_properties,
		...(question.dedupe ? { dedupe: true } : {}),
		...(question.cumulative ? { cumulative: true } : {}),
		...(series.some((spec) => spec.currency)
			? {
					revenue: {
						base: answering.settings?.base_currency ?? "USD",
						zone: answering.zone,
						rates: answering.rates ?? null,
					},
				}
			: {}),
	};
	if (question.cumulative && interval === "total") {
		throw invalid(
			"invalid_value",
			'`cumulative` adds periods up: it needs an `interval` other than `"total"`',
			"cumulative",
		);
	}
	// PostHog's `daysOfWeek`: the events of those days, in the question's zone.
	const days = daysOf(question.days_of_week);
	const smoothing = question.smoothing_intervals ?? 1;
	if (days && smoothing > 1) {
		// PostHog's `days_of_week_unsupported_with_smoothing`.
		throw invalid(
			"invalid_value",
			"Smoothing is not supported together with a days-of-week restriction: the rolling average would count the excluded days as zeros and understate every value. Remove smoothing or the daysOfWeek filter.",
			"smoothing_intervals",
		);
	}
	if (smoothing > 1 && (interval === "total" || question.cumulative)) {
		throw invalid(
			"invalid_value",
			'`smoothing_intervals` averages periods: it needs an `interval` other than `"total"`, and no `cumulative`',
			"smoothing_intervals",
		);
	}
	if (days) query.filters = allOf(query.filters, weekdays(days, setting.zone.name));
	if (question.by_session_start !== undefined && question.display !== "calendar_heatmap") {
		throw invalid(
			"invalid_value",
			'`by_session_start` is for a `display: "calendar_heatmap"`',
			"by_session_start",
		);
	}
	if (question.display === "slope") {
		refusedBy(question, "slope", [
			"compare",
			"compare_to",
			"cumulative",
			"smoothing_intervals",
			"days_of_week",
		]);
		if (interval === "total") {
			throw invalid(
				"invalid_value",
				'a slope joins two periods: it needs an `interval` other than `"total"`',
				"interval",
			);
		}
		// PostHog's: only the first period's events and the last's are read, but
		// where an active math looks back over the periods between them.
		const looksBack = series.some((spec) => {
			const math = effectiveMath(spec.math, interval);
			return math === "weekly_active" || math === "monthly_active";
		});
		if (!looksBack) query.filters = allOf(query.filters, endsOnly(query));
	}
	const formulas = (question.formulas ?? []).map((given, i) =>
		formulaOf(given.formula, series.length, `formulas[${i}].formula`),
	);
	// The period before, as PostHog's trends compare: whole, a chart's.
	const previous = comparedOf(
		question,
		window,
		interval === "total" ? "day" : interval,
		setting,
		true,
	);
	return {
		setting,
		nameds,
		series,
		breakdown,
		limit,
		query,
		formulas,
		previous: previous ? { ...query, window: previous } : undefined,
		days: interval === "day" ? days : null,
		smoothing,
	};
}

/** The fields a display does not take, each refused by name where given. */
function refusedBy(
	question: TrendQuestion,
	display: string,
	fields: ReadonlyArray<keyof TrendQuestion>,
): void {
	for (const field of fields) {
		const value = question[field];
		const given =
			field === "smoothing_intervals"
				? ((value as number | undefined) ?? 1) > 1
				: value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0);
		if (given) {
			throw invalid("invalid_value", `\`${field}\` is not for a \`${display}\` trend`, field);
		}
	}
}

/**
 * PostHog's slope's scan (`_end_buckets_filter`): the first period's events
 * and the last's, the periods cut in the question's zone.
 */
function endsOnly(query: TrendQuery): FilterNode {
	const periods = trendPeriods(query);
	const first = periods[0] ?? query.window.from.getTime();
	const end = periods[1] ?? query.window.to.getTime();
	const last = periods[periods.length - 1] ?? first;
	const at = (ms: number) => timestamp(new Date(ms));
	const column = `${EXPRESSION_ROW}timestamp`;
	const sql = `((${column} >= ${at(first)} AND ${column} < ${at(end)}) OR ${column} >= ${at(last)})`;
	return { type: "sql", expression: { sql: { r2sql: sql, duckdb: sql }, columns: ["timestamp"] } };
}

/** A stickiness question's filters, its days of the week among them. */
function stickinessFilters(
	question: StickinessQuestion,
	setting: Setting,
): { filters: FilterNode } | undefined {
	const days = daysOf(question.days_of_week);
	const filters = days
		? allOf(setting.filters, weekdays(days, setting.zone.name))
		: setting.filters;
	return filters ? { filters } : undefined;
}

/** The days of the week asked, ISO's, Monday 1: none for none, or every one. */
function daysOf(given: readonly number[] | undefined): number[] | null {
	if (!given || given.length === 0) return null;
	const days = [...new Set(given)].sort((a, b) => a - b);
	return days.length === 7 ? null : days;
}

/** An event on one of the days, in the zone: PostHog's `toDayOfWeek(timestamp, 0) IN (…)`. */
function weekdays(days: readonly number[], zone: string): FilterNode {
	// `dow` counts from Sunday, 0; ISO's Sunday is 7.
	const list = days.map((day) => day % 7).join(", ");
	const of = (dialect: DialectName) =>
		`date_part('dow', ${DIALECTS[dialect].local(`${EXPRESSION_ROW}timestamp`, zone)}) IN (${list})`;
	return {
		type: "sql",
		expression: { sql: { r2sql: of("r2sql"), duckdb: of("duckdb") }, columns: ["timestamp"] },
	};
}

/**
 * An answer's lines as PostHog's trends shape them last: each value the
 * average of it and the `smoothing - 1` before it, rounded down
 * (`smoothingIntervals`); then, by the day, only the days of `days`.
 */
function shaped<T extends { values: number[] }>(
	periods: number[],
	lines: T[],
	days: readonly number[] | null,
	smoothing: number,
	zone: Zone,
): { periods: number[]; lines: T[] } {
	let out = lines;
	if (smoothing > 1) {
		out = out.map((line) => ({
			...line,
			values: line.values.map((_, i) => {
				const from = Math.max(0, i - smoothing + 1);
				const run = line.values.slice(from, i + 1);
				return Math.floor(run.reduce((a, b) => a + b, 0) / run.length);
			}),
		}));
	}
	if (!days) return { periods, lines: out };
	const kept = periods.flatMap((at, i) => {
		const wall = zone.wall(at);
		const iso = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay() || 7;
		return days.includes(iso) ? [i] : [];
	});
	return {
		periods: kept.map((i) => periods[i] as number),
		lines: out.map((line) => ({ ...line, values: kept.map((i) => line.values[i] ?? 0) })),
	};
}

async function askTrend(question: TrendQuestion, answering: Answering): Promise<unknown> {
	if (question.display === "box_plot") return askBoxPlot(question, answering);
	if (question.display === "calendar_heatmap") return askHeatmap(question, answering);
	const { setting, nameds, series, breakdown, limit, query, formulas, previous, days, smoothing } =
		await trendOf(question, answering);
	const slope = question.display === "slope";
	const queries = previous ? [query, previous] : [query];
	const cells = queries.reduce((n, one) => n + trendPeriods(one).length, 0);
	cellsWithin(
		series.length * (cells * 2 + 60 * queries.length) * (breakdown ? limit + 2 : 1),
		"trend",
	);

	const outcomes = await answerAll(
		queries.map((one) => ({
			build: (given: BuildOptions) => trendQuery(one, given),
			window: one.window,
		})),
		question,
		setting,
		answering,
	);
	const [outcome, before] = outcomes as [Outcome, Outcome | undefined];
	const meta = {
		...outcomeMeta(outcome, setting.zone),
		...(before ? { previous: outcomeMeta(before, setting.zone) } : {}),
	};
	if (outcome.dry || before?.dry) return { kind: "trend", results: null, meta };
	const resultsOf = (one: TrendQuery, rows: Array<Record<string, unknown>>) => {
		const read = readTrend(one, rows);
		const answer = shaped(read.periods, read.lines, days, smoothing, setting.zone);
		// A slope's two points: the first period and the last.
		if (slope && answer.periods.length > 2) {
			const ends = (values: number[]) => [values[0] ?? 0, values[values.length - 1] ?? 0];
			answer.periods = ends(answer.periods);
			answer.lines = answer.lines.map((line) => ({ ...line, values: ends(line.values) }));
		}
		// A cohort's line is its id, `all` for everyone; a property's, its values.
		const width = one.breakdown?.cohorts ? 1 : (one.breakdown?.parts.length ?? 0);
		const lineJson = (line: { kind: 0 | 1 | 2; bucket: string | null }) =>
			breakdown
				? line.kind === 2
					? { breakdown: null, other: true }
					: {
							breakdown:
								line.kind === 1 || line.bucket === null
									? Array.from({ length: width }, () => null)
									: breakdownValues(line.bucket, width),
						}
				: {};
		return {
			periods: answer.periods.map((at) => setting.zone.iso(at)),
			series: answer.lines.map((line) => {
				const given = question.series[line.series] as TrendQuestion["series"][number];
				const named = nameds[line.series] as Named;
				return {
					series: line.series,
					label: given.label ?? named.label ?? named.event ?? "All events",
					event: named.event,
					...actionIn(given),
					math: given.math ?? "total",
					// The currency its amounts are in, converted: the project's base currency.
					...(given.math_property_revenue_currency && one.revenue
						? { currency: one.revenue.base }
						: {}),
					...lineJson(line),
					values: line.values,
					total: line.total,
				};
			}),
			...(formulas.length
				? {
						formulas: formulaLines(
							answer.lines,
							formulas,
							series.length,
							answer.periods.length,
						).map((line) => {
							const given = question.formulas?.[line.formula];
							return {
								formula: line.formula,
								label: given?.label ?? `Formula (${given?.formula.trim() ?? ""})`,
								...lineJson(line),
								values: line.values,
								total: line.total,
							};
						}),
					}
				: {}),
		};
	};
	const results = resultsOf(query, outcome.answered.result.rows);
	return {
		kind: "trend",
		results: {
			...results,
			...(slope
				? { display: "slope", incomplete_end: incompleteEnd(query, setting.clock.now) }
				: {}),
			...(before && queries[1]
				? { previous: resultsOf(queries[1], before.answered.result.rows) }
				: {}),
		},
		meta,
	};
}

/** Whether a trend's last period is still under way: PostHog's slope's `incomplete_end`. */
function incompleteEnd(query: TrendQuery, now: number): boolean {
	const periods = trendPeriods(query);
	const last = periods[periods.length - 1];
	if (last === undefined || query.interval === "total") return false;
	const next = Zone.of(query.zone).add(last, query.interval, 1);
	return last <= now && now < next;
}

/**
 * A box plot, as PostHog's: each period, the spread of each series'
 * property over its events, or its sessions once a period.
 */
async function askBoxPlot(question: TrendQuestion, answering: Answering): Promise<unknown> {
	const display = "box_plot";
	refusedBy(question, display, [
		"compare",
		"compare_to",
		"cumulative",
		"smoothing_intervals",
		"formulas",
		"breakdowns",
		"breakdown_limit",
		"breakdown_hide_other",
		"dedupe",
	]);
	const { setting, nameds, series, query } = await trendOf(question, answering);
	if (query.interval === "total") {
		throw invalid(
			"invalid_value",
			'a box plot is of periods: it needs an `interval` other than `"total"`',
			"interval",
		);
	}
	const interval = query.interval;
	const boxes = series.map((spec, index) => {
		if (!spec.property) {
			throw invalid(
				"missing_field",
				`a box plot is of a property's values: \`series[${index}].math_property\` names it, with a property math such as \`sum\``,
				`series[${index}].math_property`,
			);
		}
		return {
			event: spec.event,
			property: spec.property,
			...(spec.filters ? { filters: spec.filters } : {}),
		};
	});
	const plot = {
		window: query.window,
		interval,
		zone: query.zone,
		week_start: query.week_start,
		series: boxes,
		...(query.filters ? { filters: query.filters } : {}),
		...(query.person_properties ? { person_properties: query.person_properties } : {}),
	};
	const outcome = await answerQuestion(
		(given) => boxPlotQuery(plot, given),
		query.window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "trend", results: null, meta };
	const periods = trendPeriods(query);
	const read = readBoxPlot(plot, periods, outcome.answered.result.rows);
	return {
		kind: "trend",
		results: {
			display,
			periods: periods.map((at) => setting.zone.iso(at)),
			series: question.series.map((given, index) => {
				const named = nameds[index] as Named;
				return {
					series: index,
					label: given.label ?? named.label ?? named.event ?? "All events",
					event: named.event,
					...actionIn(given),
					math_property: given.math_property,
					boxes: read[index],
				};
			}),
		},
		meta,
	};
}

/**
 * A calendar heatmap, as PostHog's: the one series' events, or people, by
 * the day of the week and the hour, in the question's zone.
 */
async function askHeatmap(question: TrendQuestion, answering: Answering): Promise<unknown> {
	const display = "calendar_heatmap";
	refusedBy(question, display, [
		"compare",
		"compare_to",
		"cumulative",
		"smoothing_intervals",
		"days_of_week",
		"formulas",
		"breakdowns",
		"breakdown_limit",
		"breakdown_hide_other",
		"dedupe",
	]);
	if (question.series.length !== 1) {
		throw invalid("invalid_value", "a calendar heatmap is of one series", "series");
	}
	const given = question.series[0] as TrendQuestion["series"][number];
	const math = given.math ?? "total";
	if (math !== "total" && math !== "dau") {
		throw invalid(
			"invalid_value",
			"a calendar heatmap counts events, `total`, or people, `dau`, as PostHog's",
			"series[0].math",
		);
	}
	if (question.by_session_start && math !== "dau") {
		throw invalid(
			"invalid_value",
			'`by_session_start` places each session\'s person: it needs `math: "dau"`',
			"by_session_start",
		);
	}
	const { setting, nameds, series, query } = await trendOf(question, answering);
	const spec = series[0] as TrendSeriesSpec;
	const filters = allOf(query.filters, spec.filters);
	const heatmap = {
		window: query.window,
		zone: query.zone,
		event: spec.event,
		math,
		...(question.by_session_start ? { by_session_start: true } : {}),
		...(filters ? { filters } : {}),
		...(query.person_properties ? { person_properties: query.person_properties } : {}),
	} as const;
	const outcome = await answerQuestion(
		(built) => heatmapQuery(heatmap, built),
		query.window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "trend", results: null, meta };
	const named = nameds[0] as Named;
	return {
		kind: "trend",
		results: {
			display,
			label: given.label ?? named.label ?? named.event ?? "All events",
			event: named.event,
			...actionIn(given),
			math,
			...readHeatmap(outcome.answered.result.rows),
		},
		meta,
	};
}

/** A formula over `series` series, read; refused, naming the field, where PostHog's would fail. */
function formulaOf(text: string, series: number, attr: string): Formula {
	try {
		return parseFormula(text, series);
	} catch (error) {
		if (error instanceof FormulaError) throw invalid("invalid_value", error.message, attr);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Funnels.

const WINDOW_SECONDS = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
	week: 604_800,
	// PostHog's month here is 31 days (`DATERANGE_MAP`).
	month: 31 * 86_400,
} as const;

/**
 * Whether every event `inner` counts is one `outer` counts too: the same
 * event, and `outer`'s filters among `inner`'s — PostHog's `is_superset`.
 * Filters are compared whole, so it finds only what is plain to see.
 */
function covers(
	outer: FunnelQuestion["steps"][number],
	inner: { event?: string | null; action?: number; filters?: unknown[]; any?: unknown[] },
): boolean {
	const canon = (value: unknown): string =>
		JSON.stringify(value, (_, v) =>
			v && typeof v === "object" && !Array.isArray(v)
				? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
				: v,
		);
	// An OR step is another's only with the same children, in any order, as PostHog's `is_equal`.
	if (outer.any || inner.any) {
		const children = (any: unknown[] | undefined) => (any ?? []).map(canon).sort().join("\u0000");
		return Boolean(outer.any && inner.any) && children(outer.any) === children(inner.any);
	}
	// An action is another than an event, and than another action, as PostHog's `is_equal` has it.
	if (outer.event !== inner.event || outer.action !== inner.action) return false;
	const theirs = new Set((inner.filters ?? []).map(canon));
	return (outer.filters ?? []).every((filter) => theirs.has(canon(filter)));
}

/** A session's id, written any way the API's SQL reads it. */
const SESSION_ID = /^(?:properties\.)?\$?session_id$|^properties\[\s*'\$session_id'\s*\]$/;

/**
 * PostHog's `funnelAggregateByHogQL`: an expression's values through the
 * funnel in place of people; `person_id`, people. A group type's index is
 * the other way, and a cohort breakdown holds people.
 */
function aggregationSqlOf(
	question: FunnelQuestion,
	byCohorts: boolean,
): { aggregation_sql?: { expression: SqlExpression; session: boolean } } {
	const text = question.aggregation_sql?.trim();
	if (!text || text === "person_id") return {};
	if (question.aggregation_group_type_index !== undefined) {
		throw invalid(
			"invalid_value",
			"a funnel counts groups of a type, `aggregation_group_type_index`, or an expression's values, `aggregation_sql`: not both",
			"aggregation_sql",
		);
	}
	if (byCohorts) {
		throw invalid(
			"invalid_value",
			"a cohort holds people: a funnel of an expression's values is not broken down by one",
			"breakdowns[0]",
		);
	}
	return {
		aggregation_sql: {
			expression: expressionOf(text, "value", "aggregation_sql"),
			session: SESSION_ID.test(text.replaceAll(" ", "")),
		},
	};
}

/**
 * What a funnel step names: its event or action, or, for PostHog's
 * `GroupNode`, any of its children, as an action whose steps are theirs: an
 * event's with its filters, an action's each with the child's filters too.
 */
function namedStep(step: FunnelQuestion["steps"][number], at: string, setting: Setting): Named {
	if (!step.any) return namedIn(step, at, setting);
	if (step.event !== undefined || step.action !== undefined) {
		throw invalid(
			"invalid_value",
			`\`${at}\` is \`any\` of its children, or an event or an action`,
			`${at}.any`,
		);
	}
	const children = step.any.map((child, j) => {
		const where = `${at}.any[${j}]`;
		const named = namedIn(child, where, setting);
		const own = readOwnFilters(child, where, setting.clock, setting.context);
		const steps: ActionStep[] = named.action
			? named.action.steps.map((s) => {
					const properties = allOf(s.properties, own);
					return { ...s, ...(properties ? { properties } : {}) };
				})
			: [{ event: named.event, ...(own ? { properties: own } : {}) }];
		return { named, steps, label: child.label ?? named.label ?? named.event ?? "All events" };
	});
	const names = children.map((child) => child.named.names);
	return {
		event: null,
		action: { id: 0, steps: children.flatMap((child) => child.steps) },
		label: children.map((child) => child.label).join(", "),
		names: names.some((list) => list === null) ? null : [...new Set(names.flat() as string[])],
	};
}

/** A funnel question, read: its query, and the period before's where it compares. */
export async function funnelOf(question: FunnelQuestion, answering: Answering) {
	// Its events may be filtered by the session each is in, as PostHog's funnels may.
	const setting = settingOf(question, answering, true);
	const order = question.order ?? "ordered";
	const n = question.steps.length;
	if (order === "unordered") {
		// An event that two steps both count, PostHog gives to whichever has
		// gone longer without one: that turns on every event before it.
		question.steps.forEach((inner, j) =>
			question.steps.forEach((outer, i) => {
				if (i !== j && covers(outer, inner) && (i < j || !covers(inner, outer))) {
					throw notImplemented(
						`In an unordered funnel, every event of step ${j + 1} is also step ${i + 1}'s, and PostHog gives such an event to whichever step has gone longer without one, which a query cannot follow; use \`ordered\``,
						"steps",
					);
				}
			}),
		);
	}
	const exclusions = (question.exclusions ?? []).map((exclusion, index) => {
		const at = `exclusions[${index}]`;
		const from = exclusion.from_step ?? 1;
		const to = exclusion.to_step ?? n;
		if (from >= to || to > n) {
			throw invalid(
				"invalid_value",
				`\`from_step\` must come before \`to_step\`, and \`to_step\` be a step, 2 to ${n}`,
				at,
			);
		}
		if (order === "unordered" && (from !== 1 || to !== n)) {
			throw invalid("invalid_value", "An unordered funnel's exclusions span every step", at);
		}
		if (question.steps.slice(from - 1, to).some((step) => covers(step, exclusion))) {
			throw invalid(
				"invalid_value",
				"An exclusion cannot be an event that a step it spans counts, as PostHog's cannot",
				at,
			);
		}
		const named = namedIn(exclusion, at, setting);
		const own = readOwnFilters(exclusion, at, setting.clock, setting.context);
		return { event: named.event, ...withAction(named, own), from, to };
	});
	// The view: its steps apply to time to convert and trends only, its bins
	// to time to convert, its periods to trends.
	const viewKind = question.view ?? "steps";
	const misplaced: Array<[keyof FunnelQuestion, boolean]> = [
		["from_step", viewKind === "steps"],
		["to_step", viewKind === "steps"],
		["bin_count", viewKind !== "time_to_convert"],
		["interval", viewKind !== "trends"],
		["hide_incomplete_periods", viewKind !== "trends"],
	];
	for (const [field, wrong] of misplaced) {
		if (wrong && question[field] !== undefined) {
			throw invalid("invalid_value", `\`${field}\` is not for a \`${viewKind}\` funnel`, field);
		}
	}
	const fromStep = question.from_step ?? 1;
	const toStep = question.to_step ?? n;
	if (viewKind !== "steps" && (fromStep >= toStep || toStep > n)) {
		throw invalid(
			"invalid_value",
			`\`from_step\` must come before \`to_step\`, and \`to_step\` be a step, 2 to ${n}`,
			question.to_step === undefined ? "from_step" : "to_step",
		);
	}
	if (viewKind === "time_to_convert" && question.breakdowns?.length) {
		throw invalid(
			"invalid_value",
			"A funnel's time to convert takes no breakdown, as PostHog's offers none",
			"breakdowns",
		);
	}
	const interval = question.interval ?? "day";
	const given = windowOf(
		await fromTheStart(
			question.window,
			answering,
			setting.clock,
			viewKind === "trends" ? interval : "day",
		),
		"-7d",
		setting.clock,
	);
	// Trends' periods are whole: from the start of the one `from` falls in.
	const window =
		viewKind === "trends"
			? {
					...given,
					from: new Date(setting.zone.startOf(given.from.getTime(), interval, answering.weekStart)),
				}
			: given;
	const nameds = question.steps.map((step, index) => namedStep(step, `steps[${index}]`, setting));
	const steps = question.steps.map((step, index) => {
		const named = nameds[index] as Named;
		const own = readOwnFilters(step, `steps[${index}]`, setting.clock, setting.context);
		const math = step.math === undefined || step.math === "total" ? undefined : step.math;
		// A first is read from every event there is, where no session is joined.
		if (math && filterProperties(own).some((property) => property.type === "session")) {
			throw invalid(
				"invalid_value",
				"a first-time step's filters are read over every event there is, where a session's properties are not: filter on the event's",
				`steps[${index}].filters`,
			);
		}
		return {
			event: named.event,
			...withAction(named, own),
			...(math ? { math } : {}),
			...(step.optional ? { optional: true } : {}),
		};
	});
	// PostHog's `ValidateOptionalFunnelSteps`, in its words.
	if (question.steps.some((step) => step.optional)) {
		if (order === "unordered" || viewKind !== "steps") {
			throw invalid(
				"invalid_value",
				'Optional funnel steps are only supported in funnels with step order Sequential or Strict and the graph type "Conversion Steps".',
				"steps",
			);
		}
		if (question.steps[0]?.optional) {
			throw invalid(
				"invalid_value",
				"The first step of a funnel cannot be optional.",
				"steps[0].optional",
			);
		}
		question.steps.forEach((step, i) => {
			const next = question.steps[i + 1];
			if (step.optional && next && !next.optional && covers(next, step)) {
				throw invalid(
					"invalid_value",
					"An optional step cannot be the same as the following required step.",
					`steps[${i}].optional`,
				);
			}
		});
		if (exclusions.length) {
			throw notImplemented("Not yet: a funnel's exclusions with optional steps", "exclusions");
		}
	}
	const breakdown = question.breakdowns?.[0];
	// By cohort: a person's funnel in each, as PostHog's; one alone, in it and not.
	const cohorts = cohortsOf(question.breakdowns, setting);
	if (cohorts && question.aggregation_group_type_index !== undefined) {
		throw invalid(
			"invalid_value",
			"a cohort holds people: a funnel of groups is not broken down by one",
			"breakdowns[0]",
		);
	}
	// Several at once, as PostHog's `breakdown` list: a line for each combination.
	const cleaning = pathCleaningOf(question.breakdown_path_cleaning, answering);
	const parts =
		breakdown && !cohorts
			? (question.breakdowns ?? []).map((given, i) =>
					breakdownOf(given as PropertyBreakdown, `breakdowns[${i}]`, setting, cleaning),
				)
			: [];
	for (const [i, one] of parts.entries()) {
		if (one.bins !== undefined) {
			throw invalid(
				"invalid_value",
				"`histogram_bin_count` bins a trend's breakdown: a funnel's breaks down by values",
				`breakdowns[${i}].histogram_bin_count`,
			);
		}
	}
	const part = parts[0];
	const attributionType = question.breakdown_attribution ?? "first_touch";
	if (question.breakdown_attribution_step !== undefined && attributionType !== "step") {
		throw invalid(
			"invalid_value",
			'`breakdown_attribution_step` needs `breakdown_attribution: "step"`',
			"breakdown_attribution_step",
		);
	}
	let attribution: FunnelAttribution = {
		type:
			attributionType === "last_touch"
				? "last_touch"
				: attributionType === "all_events"
					? "all_events"
					: "first_touch",
	};
	if (attributionType === "step") {
		const step = question.breakdown_attribution_step;
		if (step !== undefined && question.steps[step - 1]?.optional) {
			throw invalid(
				"invalid_value",
				"An optional step is not one to attribute a breakdown to: those who skip it have no value there",
				"breakdown_attribution_step",
			);
		}
		if (step === undefined || step > steps.length) {
			throw invalid(
				"invalid_value",
				`\`breakdown_attribution_step\` must name a step, 1 to ${steps.length}`,
				"breakdown_attribution_step",
			);
		}
		if (order === "unordered" && step !== 1) {
			throw invalid(
				"invalid_value",
				"An unordered funnel attributes only its first step, as PostHog's does",
				"breakdown_attribution_step",
			);
		}
		attribution = { type: "step", step };
	}
	const conversion = question.conversion_window ?? { value: 14, unit: "day" as const };
	const limit = question.breakdown_limit ?? 25;
	// PostHog's `daysOfWeek`: events on other days do not exist for the funnel,
	// in every view, its strict stream and exclusions included; a funnel's
	// trends keep every period.
	const days = daysOf(question.days_of_week);
	const filters = days
		? allOf(setting.filters, weekdays(days, setting.zone.name))
		: setting.filters;
	const query: FunnelQuery = {
		window,
		steps,
		conversion_window_s: conversion.value * WINDOW_SECONDS[conversion.unit],
		order,
		...(exclusions.length ? { exclusions } : {}),
		...(filters ? { filters } : {}),
		...(part
			? {
					breakdown: {
						...(part.property ? { property: part.property } : {}),
						...(part.sql ? { sql: part.sql } : {}),
						...(part.normalize_url ? { normalize_url: true } : {}),
						...(part.cleaning ? { cleaning: part.cleaning } : {}),
						...(parts.length > 1 ? { parts } : {}),
						limit,
						attribution,
					},
				}
			: cohorts
				? {
						// Every cohort's line is kept, and with one alone, the rest's.
						breakdown: { cohorts, limit: Math.max(limit, cohorts.length + 1), attribution },
					}
				: {}),
		person_properties: setting.person_properties,
		...aggregationOf(question, setting),
		...aggregationSqlOf(question, Boolean(cohorts)),
		...(viewKind === "time_to_convert"
			? {
					view: {
						kind: "time_to_convert" as const,
						from: fromStep,
						to: toStep,
						...(question.bin_count === undefined ? {} : { bins: question.bin_count }),
					},
				}
			: viewKind === "trends"
				? {
						view: {
							kind: "trends" as const,
							from: fromStep,
							to: toStep,
							interval,
							zone: setting.zone.name,
							week_start: answering.weekStart,
						},
					}
				: {}),
	};
	// The period before, as PostHog's funnels compare it: steps, trends and time to convert alike.
	const before = comparedOf(
		question,
		given,
		viewKind === "trends" ? interval : "day",
		setting,
		false,
	);
	const previousWindow =
		before && viewKind === "trends"
			? {
					...before,
					from: new Date(
						setting.zone.startOf(before.from.getTime(), interval, answering.weekStart),
					),
				}
			: before;
	return {
		setting,
		query,
		nameds,
		order,
		viewKind,
		interval,
		breakdown,
		limit,
		previous: previousWindow ? { ...query, window: previousWindow } : undefined,
	};
}

async function askFunnel(question: FunnelQuestion, answering: Answering): Promise<unknown> {
	const { setting, query, nameds, order, viewKind, interval, breakdown, limit, previous } =
		await funnelOf(question, answering);
	const previousWindow = previous?.window;
	// A line's values, one a part: null for those without; several parts' as a trend's are.
	const width = query.breakdown?.parts?.length ?? 1;
	const valuesOf = (line: { kind: number; bucket: string | null }) =>
		line.kind === 1 || line.bucket === null
			? Array.from({ length: width }, () => null)
			: breakdownValues(line.bucket, width);
	let queries: FunnelQuery[] = previous ? [query, previous] : [query];
	if (viewKind === "trends") {
		cellsWithin(
			queries.reduce((n, one) => n + funnelPeriods(one).length, 0) * (breakdown ? limit + 1 : 1),
			"funnel",
		);
	}
	const ask = (list: FunnelQuery[]) =>
		answerAll(
			list.map((one) => ({
				build: (built: BuildOptions) => funnelQuery(one, built),
				window: one.window,
			})),
			question,
			setting,
			answering,
		);
	let outcomes = await ask(queries);
	// Compared, the two periods' times go into bins they share, as PostHog's: the spread of
	// each first, then each into the bins over both.
	let fixed: FunnelBins | null = null;
	if (viewKind === "time_to_convert" && previousWindow && outcomes.every((one) => !one.dry)) {
		fixed = sharedBins(
			outcomes.map((one) => funnelTimeSpread(one.dry ? [] : one.answered.result.rows)),
			question.bin_count,
		);
		if (fixed) {
			const bins = fixed;
			queries = queries.map((one) => ({
				...one,
				...(one.view?.kind === "time_to_convert" ? { view: { ...one.view, fixed: bins } } : {}),
			}));
			outcomes = await ask(queries);
		}
	}
	const [outcome, prior] = outcomes as [Outcome, Outcome | undefined];
	const meta = {
		...outcomeMeta(outcome, setting.zone),
		...(prior ? { previous: outcomeMeta(prior, setting.zone) } : {}),
	};
	if (outcome.dry || prior?.dry) return { kind: "funnel", results: null, meta };
	const rowsOf = (one: Outcome) => (one.dry ? [] : one.answered.result.rows);
	const compared = previousWindow !== undefined;

	if (viewKind === "time_to_convert") {
		const timesOf = (one: Outcome) => {
			// Neither period converted: no bins to share, as PostHog's empty pair.
			if (compared && !fixed) return { bins: [], average_seconds: null, median_seconds: null };
			const times = readFunnelTimes(rowsOf(one), fixed ?? undefined);
			return {
				bins: times.bins.map(([seconds, persons]) => ({ seconds, persons })),
				average_seconds: times.average_seconds,
				median_seconds: times.median_seconds,
			};
		};
		return {
			kind: "funnel",
			results: { ...timesOf(outcome), ...(prior ? { previous: timesOf(prior) } : {}) },
			meta,
		};
	}
	if (viewKind === "trends") {
		// PostHog's `hideIncompleteConversionWindowPeriods`: a period stays once
		// its end is a whole conversion window past.
		const cutoff = setting.clock.now - query.conversion_window_s * 1000;
		const trendsOf = (one: FunnelQuery, rows: Array<Record<string, unknown>>) => {
			const periods = funnelPeriods(one);
			const kept = periods
				.map((at, i) => ({ at, i }))
				.filter(
					({ at }) =>
						!question.hide_incomplete_periods ||
						setting.zone.endOf(at, interval, answering.weekStart) <= cutoff,
				);
			const lines = readFunnelTrends(one, rows, periods.length);
			return {
				periods: kept.map(({ at }) => setting.zone.iso(at)),
				series: lines.map((line) => {
					const entered = kept.map(({ i }) => line.entered[i] ?? 0);
					const converted = kept.map(({ i }) => line.converted[i] ?? 0);
					return {
						...(breakdown ? { breakdown: valuesOf(line) } : {}),
						entered,
						converted,
						conversion_rate: entered.map((e, i) =>
							e > 0 ? Math.round(((converted[i] ?? 0) / e) * 10_000) / 100 : 0,
						),
					};
				}),
			};
		};
		return {
			kind: "funnel",
			results: {
				...trendsOf(queries[0] as FunnelQuery, rowsOf(outcome)),
				...(prior ? { previous: trendsOf(queries[1] as FunnelQuery, rowsOf(prior)) } : {}),
			},
			meta,
		};
	}
	const stepsOf = (lines: FunnelLine[]) =>
		lines.flatMap((line) =>
			question.steps.map((step, i) => {
				const persons = line.persons[i] ?? 0;
				const first = line.persons[0] ?? 0;
				// Of the last required step before it, as PostHog's rates are with optional steps.
				let before = i - 1;
				while (before > 0 && question.steps[before]?.optional) before--;
				const previous = i === 0 ? persons : (line.persons[before] ?? 0);
				// An unordered funnel's step k is any k of the steps, as PostHog names them.
				const any = order === "unordered";
				const named = nameds[i] as Named;
				return {
					step: i + 1,
					event: any ? null : named.event,
					label: any
						? `Completed ${i + 1} step${i === 0 ? "" : "s"}`
						: (step.label ?? named.label ?? named.event ?? ""),
					...(any ? {} : actionIn(step)),
					...(breakdown
						? line.kind === 2
							? { breakdown: null, other: true }
							: { breakdown: valuesOf(line) }
						: {}),
					persons,
					conversion_rate: first === 0 ? 0 : persons / first,
					step_conversion_rate: previous === 0 ? 0 : persons / previous,
					average_seconds: i === 0 ? null : (line.average_seconds[i - 1] ?? null),
					median_seconds: i === 0 ? null : (line.median_seconds[i - 1] ?? null),
				};
			}),
		);
	const current = readFunnel(query, rowsOf(outcome));
	// PostHog's `total_median_conversion_time`: each completer's whole time.
	const totalOf = (one: FunnelQuery, rows: Array<Record<string, unknown>>) => ({
		total_median_seconds: readFunnelTotalMedian(one, rows),
	});
	if (!prior) {
		return {
			kind: "funnel",
			results: { steps: stepsOf(current), ...totalOf(query, rowsOf(outcome)) },
			meta,
		};
	}
	// Each breakdown value either period has, in both, zeroed where it has none, as PostHog
	// aligns a compared breakdown's funnels: the current's values in order, then the rest.
	const earlier = readFunnel(queries[1] as FunnelQuery, rowsOf(prior));
	const keyOf = (line: FunnelLine) => `${line.kind}\u0000${line.bucket ?? ""}`;
	const keys = [...new Set([...current.map(keyOf), ...earlier.map(keyOf)])];
	const zeroed = (line: FunnelLine): FunnelLine => ({
		...line,
		persons: line.persons.map(() => 0),
		average_seconds: line.average_seconds.map(() => null),
		median_seconds: line.median_seconds.map(() => null),
	});
	const aligned = (mine: FunnelLine[], theirs: FunnelLine[]) =>
		keys.map((key) => {
			const own = mine.find((line) => keyOf(line) === key);
			return own ?? zeroed(theirs.find((line) => keyOf(line) === key) as FunnelLine);
		});
	return {
		kind: "funnel",
		results: {
			steps: stepsOf(aligned(current, earlier)),
			...totalOf(query, rowsOf(outcome)),
			previous: {
				steps: stepsOf(aligned(earlier, current)),
				...totalOf(queries[1] as FunnelQuery, rowsOf(prior)),
			},
		},
		meta,
	};
}

// ---------------------------------------------------------------------------
// Funnel correlation (§5.33).

/**
 * What a correlation sets aside of its funnel: its view and its view's
 * fields, its breakdowns and their fields, its comparison. Everyone who
 * entered counts once, as under PostHog's default attribution.
 */
const SET_ASIDE: ReadonlySet<string> = new Set([
	"view",
	"from_step",
	"to_step",
	"bin_count",
	"interval",
	"hide_incomplete_periods",
	"breakdowns",
	"breakdown_attribution",
	"breakdown_attribution_step",
	"breakdown_limit",
	"breakdown_path_cleaning",
	"compare",
	"compare_to",
]);

/**
 * A funnel correlation, read: its query, and the setting it is answered in,
 * the funnel's own under the correlation's budget. PostHog's runner refuses
 * a type without its names in these words.
 */
export async function funnelCorrelationOf(
	question: FunnelCorrelationQuestion,
	answering: Answering,
): Promise<{ setting: Setting; query: CorrelationQuery }> {
	for (const field of ["dry_run", "max_bytes", "refresh"] as const) {
		if (question.funnel[field] !== undefined) {
			throw invalid(
				"invalid_value",
				`\`${field}\` is the correlation's: give it beside \`funnel\`, not in it`,
				`funnel.${field}`,
			);
		}
	}
	const correlate = question.correlate ?? "events";
	if (question.events !== undefined && correlate !== "event_properties") {
		throw invalid(
			"invalid_value",
			'`events` lists the events whose properties `correlate: "event_properties"` reads',
			"events",
		);
	}
	if (question.properties !== undefined && correlate !== "properties") {
		throw invalid(
			"invalid_value",
			'`properties` names what `correlate: "properties"` reads',
			"properties",
		);
	}
	if (correlate === "event_properties" && question.events === undefined) {
		throw invalid(
			"missing_field",
			"Event Property Correlation expects atleast one event name to run correlation on: `events`",
			"events",
		);
	}
	if (correlate === "properties") {
		if (question.properties === undefined) {
			throw invalid(
				"missing_field",
				"Property Correlation expects atleast one Property to run correlation on: `properties`",
				"properties",
			);
		}
		const by = question.funnel.aggregation_sql?.trim();
		if (by && by !== "person_id" && question.funnel.aggregation_group_type_index === undefined) {
			throw invalid(
				"invalid_value",
				"a funnel of an expression's values (`funnel.aggregation_sql`) has no profiles: correlate `events` or `event_properties`",
				"correlate",
			);
		}
	}
	if (question.max_bytes !== undefined && question.max_bytes > answering.maxBytes) {
		throw invalid(
			"invalid_value",
			`\`max_bytes\` can lower this deployment's limit, ${answering.maxBytes} bytes, not raise it`,
			"max_bytes",
		);
	}
	const funnel = Object.fromEntries(
		Object.entries(question.funnel).filter(([field]) => !SET_ASIDE.has(field)),
	) as FunnelQuestion;
	const { setting, query } = await within("funnel", () => funnelOf(funnel, answering));
	return {
		setting: { ...setting, max_bytes: question.max_bytes ?? answering.maxBytes },
		query: {
			funnel: query,
			correlate,
			...(question.events ? { events: question.events } : {}),
			...(question.properties ? { properties: question.properties } : {}),
			...(question.exclude?.length ? { exclude: question.exclude } : {}),
		},
	};
}

async function askFunnelCorrelation(
	question: FunnelCorrelationQuestion,
	answering: Answering,
): Promise<unknown> {
	const { setting, query } = await funnelCorrelationOf(question, answering);
	const [outcome] = (await answerAll(
		[{ build: (built) => correlationPlan(query, built), window: query.funnel.window }],
		{
			dry_run: question.dry_run,
			refresh: question.refresh,
			max_bytes: question.max_bytes,
			raw: question.funnel.raw,
		},
		setting,
		answering,
	)) as [Outcome];
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "funnel_correlation", results: null, meta };
	return {
		kind: "funnel_correlation",
		results: readCorrelation(query, outcome.answered.result.rows),
		meta,
	};
}

// ---------------------------------------------------------------------------
// Retention.

/** A retention question, read: its query. */
export async function retentionOf(question: RetentionQuestion, answering: Answering) {
	const setting = settingOf(question, answering);
	const type = question.retention_type ?? "retention_recurring";
	const interval = question.interval ?? "day";
	const total = question.total_intervals ?? 8;
	const { zone, clock } = setting;
	const unit: ZoneUnit = interval;
	// Whole periods: from the start of `from`'s to the end of the one `to`
	// falls in. By default the last `total_intervals` of them, this one
	// included.
	const given = await fromTheStart(question.window, answering, clock, unit);
	const end = given?.to === undefined ? clock.now : instantOf(given.to, "to", clock, "window.to");
	// Counted back from the last period, as PostHog counts back from `date_to`.
	const last = given?.to === undefined ? clock.now : end - 1;
	const start =
		given?.from === undefined
			? zone.add(zone.startOf(last, unit, answering.weekStart), unit, -(total - 1))
			: instantOf(given.from, "from", clock, "window.from");
	if (start >= end)
		throw invalid("invalid_value", "`window.from` must be before `window.to`", "window");
	const window = {
		from: new Date(zone.startOf(start, unit, answering.weekStart)),
		to: new Date(zone.endOf(end - 1, unit, answering.weekStart)),
	};
	const rolling = question.time_window_mode === "24_hour_windows";
	const brackets = question.custom_brackets;
	// PostHog's sum or average: only with a property; `count`, or none, counts people.
	const aggregated =
		question.aggregation_type !== undefined &&
		question.aggregation_type !== "count" &&
		question.aggregation_property !== undefined;
	if (question.aggregation_property !== undefined && !aggregated) {
		throw invalid(
			"invalid_value",
			'`aggregation_property` is summed or averaged: it needs `aggregation_type` `"sum"` or `"avg"`',
			"aggregation_property",
		);
	}
	if (
		question.aggregation_type !== undefined &&
		question.aggregation_type !== "count" &&
		!aggregated
	) {
		throw invalid(
			"missing_field",
			`\`${question.aggregation_type}\` is of a property: \`aggregation_property\` names it`,
			"aggregation_property",
		);
	}
	// PostHog's validators, in its words: `retention_validation_rules.py`.
	if (rolling && question.cumulative) {
		throw invalid(
			"invalid_value",
			"Cumulative retention is not supported for 24 hour windows.",
			"cumulative",
		);
	}
	if (rolling && aggregated) {
		throw invalid(
			"invalid_value",
			"Sum and average aggregation are not supported for 24 hour windows.",
			"aggregation_type",
		);
	}
	// What PostHog's query fails on, or quietly ignores, refused instead.
	if (aggregated && question.cumulative) {
		throw invalid(
			"invalid_value",
			"Cumulative retention counts people: it is not for a sum or an average",
			"cumulative",
		);
	}
	if (brackets && (aggregated || rolling)) {
		throw invalid(
			"invalid_value",
			aggregated
				? "Custom brackets count people: they are not for a sum or an average"
				: "Custom brackets group calendar periods: they are not for 24 hour windows",
			"custom_brackets",
		);
	}
	const columns = brackets ? brackets.length + 1 : total;
	const requested = Math.max(
		total,
		brackets?.length ?? 0,
		(brackets ?? []).reduce((sum, size) => sum + size, 0),
	);
	if (requested > 100) {
		throw invalid(
			"invalid_value",
			"Retention supports up to 100 intervals. Ask for fewer intervals, or use a longer period.",
			brackets ? "custom_brackets" : "total_intervals",
		);
	}
	const breakdowns = question.breakdowns ?? [];
	const cohorts = cohortsOf(breakdowns, setting);
	if (cohorts && question.aggregation_group_type_index !== undefined) {
		throw invalid(
			"invalid_value",
			"a cohort holds people: a retention of groups is not broken down by one",
			"breakdowns[0]",
		);
	}
	const given0 = breakdowns[0];
	let part: BreakdownPart | undefined;
	if (given0 && !cohorts) {
		if (given0.type === "session") {
			throw invalid(
				"invalid_value",
				"retention breaks down by an event's or a person's property, a group's, or an expression: not a session's",
				"breakdowns[0].type",
			);
		}
		for (const field of ["normalize_url", "histogram_bin_count"] as const) {
			if (field in given0 && given0[field as keyof typeof given0] !== undefined) {
				throw invalid(
					"invalid_value",
					`\`${field}\` is not for retention, which PostHog's does not read`,
					`breakdowns[0].${field}`,
				);
			}
		}
		part = breakdownOf(given0 as PropertyBreakdown, "breakdowns[0]", setting);
		if (personRevenuePart(part)) {
			throw invalid(
				"invalid_value",
				"retention is not broken down by a person's revenue: a trend or a funnel is, and retention filters by it",
				"breakdowns[0].property",
			);
		}
	}
	if (question.breakdown_limit !== undefined && !part && !cohorts) {
		throw invalid("invalid_value", "`breakdown_limit` needs `breakdowns`", "breakdown_limit");
	}
	const limit = question.breakdown_limit ?? 25;
	const query: RetentionQuery = {
		window,
		interval,
		zone: zone.name,
		week_start: answering.weekStart,
		total_intervals: total,
		target: entityOf(question.target, "target", setting),
		returning: entityOf(question.returning, "returning", setting),
		...(setting.filters ? { filters: setting.filters } : {}),
		person_properties: setting.person_properties,
		type,
		...aggregationOf(question, setting),
		...(question.cumulative ? { cumulative: true } : {}),
		...(question.minimum_occurrences && question.minimum_occurrences > 1
			? { minimum_occurrences: question.minimum_occurrences }
			: {}),
		...(brackets ? { brackets } : {}),
		...(aggregated
			? {
					aggregate: {
						math: question.aggregation_type as "sum" | "avg",
						property: {
							type: question.aggregation_property_type === "person" ? "person" : "event",
							key: question.aggregation_property as string,
						},
					},
				}
			: {}),
		...(rolling ? { windows: "rolling" as const } : {}),
		...(part ? { breakdown: { part, limit } } : {}),
		// Every cohort's line is kept, as a trend's and a funnel's are.
		...(cohorts ? { breakdown: { cohorts, limit: Math.max(limit, cohorts.length) } } : {}),
	};
	if (query.aggregate) askable(query.aggregate.property, "aggregation_property");
	// PostHog's `DisallowExcessiveIntervals`, past the intervals: the periods
	// counted, not listed, as a window may hold more than can be.
	const span = window.to.getTime() - window.from.getTime();
	const rows =
		interval === "month"
			? (() => {
					const [a, b] = [zone.wall(window.from.getTime()), zone.wall(window.to.getTime() - 1)];
					return (b.year - a.year) * 12 + (b.month - a.month) + 1;
				})()
			: Math.round(span / { hour: 3_600_000, day: 86_400_000, week: 604_800_000 }[interval]);
	if (rows > 10_000) {
		throw invalid(
			"invalid_value",
			"Retention supports up to 10,000 cohorts. Shorten the date range, or use a longer period.",
			"window",
		);
	}
	const cells = rows * columns;
	if (cells > 100_000) {
		throw invalid(
			"invalid_value",
			`Retention supports up to 100,000 cells, and this query asks for ${cells.toLocaleString("en-US")}. Shorten the date range, or ask for fewer intervals.`,
			"window",
		);
	}
	if (query.breakdown) {
		const across = cells * (query.breakdown.limit + 1);
		if (across > 1_000_000) {
			throw invalid(
				"invalid_value",
				`Retention supports up to 1,000,000 cells across a breakdown, and this query asks for ${across.toLocaleString("en-US")}. Break down by fewer values, shorten the date range, or ask for fewer intervals.`,
				"breakdown_limit",
			);
		}
	}
	return { setting, query, total };
}

async function askRetention(question: RetentionQuestion, answering: Answering): Promise<unknown> {
	const { setting, query } = await retentionOf(question, answering);
	const { zone } = setting;
	const window = query.window;
	const outcome = await answerQuestion(
		(given) => retentionQuery(query, given),
		window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, zone);
	if (outcome.dry) return { kind: "retention", results: null, meta };
	const lines = readRetentionLines(query, outcome.answered.result.rows);
	return {
		kind: "retention",
		results: {
			cohorts: lines.flatMap((line) =>
				line.cohorts.map((cohort) => ({
					period: zone.iso(cohort.period),
					persons: cohort.retained[0] ?? 0,
					retained: cohort.retained,
					...(cohort.values ? { values: cohort.values } : {}),
					...(query.breakdown
						? line.kind === 2
							? { breakdown: null, other: true }
							: { breakdown: [line.bucket] }
						: {}),
				})),
			),
			...(query.brackets
				? { brackets: bracketSpans(query.brackets).map(([from, to]) => ({ from, to })) }
				: {}),
		},
		meta,
	};
}

/**
 * Stickiness (API.md §5.9): how many people were active in 1 of the window's
 * periods, in 2, and so on, as PostHog's stickiness counts them.
 */
/** A stickiness question, read: its query, and the period before's where it compares. */
export async function stickinessOf(question: StickinessQuestion, answering: Answering) {
	const setting = settingOf(question, answering);
	const interval = question.interval ?? "day";
	const nameds = question.series.map((given, index) => namedIn(given, `series[${index}]`, setting));
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, interval, firstOf(nameds)),
		"-7d",
		setting.clock,
	);
	const query: StickinessQuery = {
		window,
		interval,
		...(question.interval_count === undefined ? {} : { interval_count: question.interval_count }),
		zone: setting.zone.name,
		week_start: answering.weekStart,
		series: question.series.map((given, index) => ({
			...entityOf(given, `series[${index}]`, setting, nameds[index]),
			...stickyGroupOf(given, `series[${index}]`, setting),
		})),
		// PostHog's `daysOfWeek`: only events on these days count, in the zone.
		...stickinessFilters(question, setting),
		person_properties: setting.person_properties,
		...(question.stickiness_criteria ? { criteria: question.stickiness_criteria } : {}),
	};
	// The period before, as PostHog's stickiness compares: as far into it as the window is into its own.
	const previous = comparedOf(question, window, interval, setting, false);
	return {
		setting,
		query,
		nameds,
		previous: previous ? { ...query, window: previous } : undefined,
	};
}

async function askStickiness(question: StickinessQuestion, answering: Answering): Promise<unknown> {
	const { setting, query, nameds, previous } = await stickinessOf(question, answering);
	const queries = previous ? [query, previous] : [query];
	cellsWithin(
		query.series.length * queries.reduce((n, one) => n + stickinessPeriods(one), 0),
		"stickiness question",
	);
	const outcomes = await answerAll(
		queries.map((one) => ({
			build: (given: BuildOptions) => stickinessQuery(one, given),
			window: stickinessWindow(one),
		})),
		question,
		setting,
		answering,
	);
	const [outcome, before] = outcomes as [Outcome, Outcome | undefined];
	const meta = {
		...outcomeMeta(outcome, setting.zone),
		...(before ? { previous: outcomeMeta(before, setting.zone) } : {}),
	};
	if (outcome.dry || before?.dry) return { kind: "stickiness", results: null, meta };
	const resultsOf = (one: StickinessQuery, rows: Array<Record<string, unknown>>) => {
		const answer = readStickiness(one, rows, question.computed_as === "cumulative");
		return {
			intervals: answer.intervals,
			series: answer.lines.map((line) => {
				const given = question.series[line.series] as StickinessQuestion["series"][number];
				const named = nameds[line.series] as Named;
				return {
					series: line.series,
					label: given.label ?? named.label ?? named.event ?? "All events",
					event: named.event,
					...actionIn(given),
					values: line.values,
					total: line.total,
				};
			}),
		};
	};
	return {
		kind: "stickiness",
		results: {
			...resultsOf(query, outcome.answered.result.rows),
			...(before && queries[1]
				? { previous: resultsOf(queries[1], before.answered.result.rows) }
				: {}),
		},
		meta,
	};
}

/** Whom a stickiness series counts: people, or with `unique_group` the groups of a type. */
function stickyGroupOf(
	given: StickinessQuestion["series"][number],
	at: string,
	setting: Setting,
): { group?: string; sql?: SqlExpression } {
	if (given.math === "sql") {
		if (given.math_sql === undefined) {
			throw invalid(
				"missing_field",
				`\`math: "sql"\` counts an expression's values: \`${at}.math_sql\` is the expression`,
				`${at}.math_sql`,
			);
		}
		if (given.math_group_type_index !== undefined) {
			throw invalid(
				"invalid_value",
				"`math_group_type_index` is for `unique_group`",
				`${at}.math_group_type_index`,
			);
		}
		// PostHog's own aggregation, by its name: people.
		if (given.math_sql.trim() === "person_id") return {};
		return { sql: expressionOf(given.math_sql, "value", `${at}.math_sql`) };
	}
	if (given.math_sql !== undefined) {
		throw invalid("invalid_value", '`math_sql` is `math: "sql"`\'s', `${at}.math_sql`);
	}
	const index = given.math_group_type_index;
	if (given.math === "unique_group") {
		if (index === undefined) {
			throw invalid(
				"missing_field",
				`\`unique_group\` counts groups: \`${at}.math_group_type_index\` names their type`,
				`${at}.math_group_type_index`,
			);
		}
		return { group: groupTypeAt(index, `${at}.math_group_type_index`, setting.groupTypes) };
	}
	if (index !== undefined) {
		throw invalid(
			"invalid_value",
			"`math_group_type_index` is for `unique_group`",
			`${at}.math_group_type_index`,
		);
	}
	return {};
}

/**
 * Lifecycle (API.md §5.10): in each period, who was new, returning or
 * resurrecting, and who went dormant, as PostHog's lifecycle classifies them.
 */
/** A lifecycle question, read: its query, and its series' name. */
export async function lifecycleOf(question: LifecycleQuestion, answering: Answering) {
	const setting = settingOf(question, answering);
	const interval = question.interval ?? "day";
	const series = question.series[0] as LifecycleQuestion["series"][number];
	const named = namedIn(series, "series[0]", setting);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, interval, firstOf([named])),
		"-7d",
		setting.clock,
	);
	const { filters: own } = withAction(
		named,
		readOwnFilters(series, "series[0]", setting.clock, setting.context),
	);
	const filters =
		setting.filters && own ? { all: [setting.filters, own] } : (setting.filters ?? own);
	const query: LifecycleQuery = {
		window,
		interval,
		zone: setting.zone.name,
		week_start: answering.weekStart,
		event: named.event,
		...(filters ? { filters } : {}),
		person_properties: setting.person_properties,
		...aggregationOf(question, setting),
	};
	return { setting, query, series, named, interval };
}

async function askLifecycle(question: LifecycleQuestion, answering: Answering): Promise<unknown> {
	const { setting, query, series, named } = await lifecycleOf(question, answering);
	cellsWithin(LIFECYCLE_STATUSES.length * lifecyclePeriods(query).length, "lifecycle question");
	const outcome = await answerQuestion(
		(given) => lifecycleQuery(query, given),
		lifecycleWindow(query),
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "lifecycle", results: null, meta };
	const answer = readLifecycle(query, outcome.answered.result.rows);
	const name = series.label ?? named.label ?? named.event ?? "All events";
	return {
		kind: "lifecycle",
		results: {
			periods: answer.periods.map((at) => setting.zone.iso(at)),
			series: LIFECYCLE_STATUSES.map((status) => {
				const values = answer.statuses[status];
				return {
					status,
					label: `${name} - ${status}`,
					values,
					total: values.reduce((sum, value) => sum + value, 0),
				};
			}),
		},
		meta,
	};
}

/**
 * Paths (API.md §5.11): the steps people take, a session at a time, and how
 * often each follows another, as PostHog's paths count them.
 */
/** A paths question, read: its query. */
export async function pathsOf(question: PathsV1Question, answering: Answering) {
	const setting = settingOf(question, answering);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	for (const [i, cleaning] of (question.path_cleaning_filters ?? []).entries()) {
		try {
			patternOf(cleaning.regex, `path_cleaning_filters[${i}].regex`);
		} catch (error) {
			if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
			throw error;
		}
	}
	// PostHog's: the project's first, then the question's own.
	const cleaning = [
		...(question.path_replacements ? (answering.settings?.path_cleaning_filters ?? []) : []),
		...(question.path_cleaning_filters ?? []),
	];
	const query: PathsQuery = {
		window,
		step_limit: question.step_limit ?? PATHS_DEFAULTS.step_limit,
		edge_limit: question.edge_limit ?? PATHS_DEFAULTS.edge_limit,
		...(question.include_event_types ? { include_event_types: question.include_event_types } : {}),
		...(question.exclude_events ? { exclude_events: question.exclude_events } : {}),
		...(question.start_point ? { start_point: question.start_point } : {}),
		...(question.end_point ? { end_point: question.end_point } : {}),
		...(question.strip_query_string ? { strip_query_string: true } : {}),
		...(cleaning.length > 0 ? { cleaning } : {}),
		...(question.path_groupings ? { groupings: question.path_groupings } : {}),
		...(question.min_edge_weight ? { min_edge_weight: question.min_edge_weight } : {}),
		...(question.max_edge_weight ? { max_edge_weight: question.max_edge_weight } : {}),
		...(setting.filters ? { filters: setting.filters } : {}),
		person_properties: setting.person_properties,
		...(question.paths_sql ? { sql: expressionOf(question.paths_sql, "value", "paths_sql") } : {}),
		...(question.funnel_paths
			? { funnel: await funnelPathsOf(question.funnel_paths, answering) }
			: {}),
	};
	return { setting, query };
}

/**
 * Paths around a funnel's step, as PostHog's `funnelPathsFilter`: the step's
 * people as `actors` opens it (§5.15), the funnel's own errors named where
 * it stands.
 */
async function funnelPathsOf(
	given: NonNullable<PathsV1Question["funnel_paths"]>,
	answering: Answering,
): Promise<FunnelPaths> {
	const at = "funnel_paths";
	const { query } = await within(`${at}.funnel`, () => funnelOf(given.funnel, answering));
	const n = query.steps.length;
	if (given.step > n) {
		throw invalid(
			"invalid_value",
			`\`step\` names one of the funnel's ${n} steps, from 1`,
			`${at}.step`,
		);
	}
	if (given.dropped && given.step === 1) {
		throw invalid("invalid_value", "no one drops before the first step", `${at}.dropped`);
	}
	if (given.type === "between_steps" && (given.dropped ? given.step - 1 : given.step) === 1) {
		throw invalid(
			"invalid_value",
			"the first step has no step before it to be between",
			`${at}.step`,
		);
	}
	return {
		funnel: query,
		step: given.step,
		...(given.dropped ? { dropped: true } : {}),
		type:
			given.type === "after_step" ? "after" : given.type === "before_step" ? "before" : "between",
		conversion: given.funnel.conversion_window ?? { value: 14, unit: "day" },
	};
}

/** A question within the one asked: its errors named where it stands, `at`. */
async function within<T>(at: string, read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof ApiError) {
			const attr = error.body.attr === undefined ? at : `${at}.${error.body.attr}`;
			throw new ApiError(error.status, { ...error.body, attr }, error.headers);
		}
		throw error;
	}
}

async function askPathsV1(question: PathsV1Question, answering: Answering): Promise<unknown> {
	const { setting, query } = await pathsOf(question, answering);
	const window = query.window;
	const outcome = await answerQuestion(
		(given) => pathsQuery(query, given),
		window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "paths_v1", results: null, meta };
	return { kind: "paths_v1", results: { edges: readPaths(outcome.answered.result.rows) }, meta };
}

/** What a series, step, exclusion, entity or goal names, read: its event or action. */
function namedIn(
	given: { event?: string | null; action?: number },
	at: string,
	setting: Setting,
): Named {
	return namedOf(given, at, setting.clock, setting.actions, setting.context);
}

/** A retention entity or stickiness series, read: its event or action, and its filters. */
function entityOf(
	given: {
		event?: string | null;
		action?: number;
		filters?: TrendQuestion["filters"];
		properties?: TrendQuestion["filters"];
	},
	at: string,
	setting: Setting,
	named = namedIn(given, at, setting),
): { event: string | null; filters?: FilterNode } {
	const own = readOwnFilters(given, at, setting.clock, setting.context);
	return { event: named.event, ...withAction(named, own) };
}

/** The events whose first starts an `all` window: each one's names, null for any. */
const firstOf = (nameds: readonly Named[]) => nameds.flatMap((named) => named.names ?? [null]);

/** The action an answer's series or step names, where it names one. */
const actionIn = (given: { action?: number }) =>
	given.action === undefined ? {} : { action: given.action };

// ---------------------------------------------------------------------------
// Web analytics.

/**
 * The period a question compares with, as PostHog resolves it
 * (`@plovent/query`'s `compare.ts`): the period before, or the one
 * `compare_to` names, which compares whether or not `compare` says so.
 * `full`: a chart's period before runs whole, as PostHog's trends and
 * funnels ask; web analytics' and stickiness' as far into it as the window
 * is into its own.
 */
function comparedOf(
	question: {
		window?: WindowInput | undefined;
		compare?: boolean | undefined;
		compare_to?: string | undefined;
	},
	window: TimeWindow,
	interval: "hour" | "day" | "week" | "month",
	setting: Setting,
	full: boolean,
): TimeWindow | undefined {
	if (question.compare_to === undefined && !question.compare) return undefined;
	const spec = {
		asked: question.window,
		window,
		interval,
		zone: setting.zone,
		weekStart: setting.clock.weekStart,
		now: setting.clock.now,
		fallback: "-7d",
		full,
	};
	if (question.compare_to === undefined) return previousPeriod(spec);
	if (!isCompareTo(question.compare_to)) {
		throw invalid(
			"invalid_value",
			"`compare_to` is how far before the window's start the period compared with starts: `-1w`, `-30d`, `-1y`",
			"compare_to",
		);
	}
	return comparedTo(question.compare_to, spec);
}

export function goalOf(
	goal: { event?: string; action?: number; filters?: TrendQuestion["filters"] } | undefined,
	setting: Setting,
): WebGoal | undefined {
	if (!goal) return undefined;
	const named = namedIn(goal, "conversion_goal", setting);
	const own = readFilters(goal.filters, "conversion_goal.filters", setting.clock, setting.context);
	return { event: named.event, ...withAction(named, own) };
}

/** The property a conversion's value is read from where an `attribution` question names none. */
export const ATTRIBUTION_VALUE_PROPERTY = "revenue";

/**
 * Conversions credited across sessions, `attribution` (API.md §5.70): what a
 * question that says nothing reads, the project's lookback and model (§5.16)
 * before the defaults. The rules are `attributionQuery`'s.
 */
async function askAttribution(
	question: AttributionQuestion,
	answering: Answering,
): Promise<unknown> {
	// No session filters: a filter holds for a conversion as for a view, and a
	// conversion a server sent has no session to read one from.
	const setting = settingOf(question, answering);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-30d",
		setting.clock,
	);
	const goal = goalOf(question.conversion_goal, setting);
	if (!goal) throw invalid("required", "`conversion_goal` is required", "conversion_goal");
	if (question.link_keys && question.breakdown !== "link")
		throw invalid("invalid_value", "Only a link breakdown takes link_keys.", "link_keys");
	const kept = answering.settings?.attribution;
	const query: AttributionQuery = {
		...(question.link_keys ? { link_keys: question.link_keys } : {}),
		window,
		goal,
		...(setting.filters ? { filters: setting.filters } : {}),
		person_properties: setting.person_properties,
		breakdown: question.breakdown ?? "channel_type",
		lookback_days: question.lookback_days ?? kept?.window_days ?? LOOKBACK_DAYS.default,
		conversions: question.conversions ?? "all",
		value_property:
			question.value_property === undefined ? ATTRIBUTION_VALUE_PROPERTY : question.value_property,
		...(question.exclude_direct ? { exclude_direct: true } : {}),
		...(question.exclude_unattributed ? { exclude_unattributed: true } : {}),
		order_by: {
			model: question.order_by?.model ?? kept?.model ?? "last_touch",
			field: question.order_by?.field ?? "conversions",
		},
		limit: question.limit ?? 100,
		offset: question.offset ?? 0,
	};
	const outcome = await answerQuestion(
		(given) => attributionQuery(query, given),
		window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "attribution", results: null, meta };
	return {
		kind: "attribution",
		results: readAttribution(query, outcome.answered.result.rows),
		meta,
	};
}

async function askWebOverview(
	question: WebOverviewQuestion,
	answering: Answering,
): Promise<unknown> {
	const setting = settingOf(question, answering, true);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const previous = comparedOf(question, window, "day", setting, false);
	const goal = goalOf(question.conversion_goal, setting);
	const query: WebOverviewQuery = {
		window,
		...(previous ? { previous } : {}),
		...(setting.filters ? { filters: setting.filters } : {}),
		...(goal ? { goal } : {}),
		person_properties: setting.person_properties,
	};
	const outcome = await answerQuestion(
		(given) => webOverviewQuery(query, given),
		window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "web_overview", results: null, meta };
	return {
		kind: "web_overview",
		results: readWebOverview(query, outcome.answered.result.rows),
		meta,
	};
}

/** The frustration metrics count their own events: they take none of the visitors' fields. */
const FRUSTRATION_FIELDS = new Set(["rage_clicks", "dead_clicks", "errors"]);

/**
 * PostHog's frustration metrics take no conversion goal, nor any of the
 * figures the other breakdowns add, and are ordered by their own three:
 * each of which no other breakdown has. PostHog ignores what it does not
 * take; here it is refused, naming it.
 */
function frustrationsOf(question: WebStatsQuestion): void {
	const frustrations = question.breakdown === "frustration_metrics";
	const field = question.order_by?.field;
	if (!frustrations) {
		if (field && FRUSTRATION_FIELDS.has(field)) {
			throw invalid(
				"invalid_value",
				`\`${field}\` is a frustration metric: it orders \`breakdown: "frustration_metrics"\` alone`,
				"order_by.field",
			);
		}
		return;
	}
	for (const name of [
		"conversion_goal",
		"include_bounce_rate",
		"include_avg_time_on_page",
		"include_host",
		"include_traffic_metrics",
	] as const) {
		if (question[name] !== undefined && question[name] !== false) {
			throw invalid(
				"invalid_value",
				`the frustration metrics count rage clicks, dead clicks and errors by page alone: \`${name}\` is not theirs`,
				name,
			);
		}
	}
	if (field && !FRUSTRATION_FIELDS.has(field)) {
		throw invalid(
			"invalid_value",
			"the frustration metrics are ordered by `rage_clicks`, `dead_clicks` or `errors`",
			"order_by.field",
		);
	}
}

async function askWebStats(question: WebStatsQuestion, answering: Answering): Promise<unknown> {
	const setting = settingOf(question, answering, true);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const previous = comparedOf(question, window, "day", setting, false);
	const goal = goalOf(question.conversion_goal, setting);
	if (question.include_avg_time_on_page && question.breakdown !== "page") {
		throw invalid(
			"invalid_value",
			'`include_avg_time_on_page` times pages: it needs `breakdown: "page"`',
			"include_avg_time_on_page",
		);
	}
	frustrationsOf(question);
	const query: WebStatsQuery = {
		window,
		...(previous ? { previous } : {}),
		breakdown: question.breakdown,
		...(setting.filters ? { filters: setting.filters } : {}),
		...(goal ? { goal } : {}),
		...(question.include_bounce_rate ? { include_bounce_rate: true } : {}),
		...(question.include_avg_time_on_page ? { include_avg_time_on_page: true } : {}),
		...(question.include_host ? { include_host: true } : {}),
		...(question.include_traffic_metrics ? { include_traffic_metrics: true } : {}),
		...(question.do_path_cleaning && answering.settings?.path_cleaning_filters.length
			? { path_cleaning: answering.settings.path_cleaning_filters }
			: {}),
		...(question.order_by
			? {
					order_by: {
						field: question.order_by.field,
						direction: question.order_by.direction === "asc" ? "ASC" : "DESC",
					},
				}
			: {}),
		limit: question.limit ?? 100,
		offset: question.offset ?? 0,
		person_properties: setting.person_properties,
	};
	const outcome = await answerQuestion(
		(given) => webStatsQuery(query, given),
		window,
		question,
		setting,
		answering,
	);
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "web_stats", results: null, meta };
	const read = readWebStats(query, outcome.answered.result.rows);
	return {
		kind: "web_stats",
		results: {
			rows: read.rows.map(({ fill, ...row }) => ({ ...row, fill_fraction: fill })),
			has_more: read.has_more,
		},
		meta,
	};
}
