import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import {
	agentsConnected,
	ask,
	botAudit,
	latestFindings,
	discover,
	eventsToday,
	projectSettings,
	estimateSavedExperiment,
	experimentActivity,
	experimentGuardrails,
	experimentResults,
	flagActivity,
	flagGuardrails,
	getDiagnosis,
	getExperiment,
	getFlag,
	getCohort,
	getPerson,
	listCohorts,
	listExperiments,
	listEvents,
	listFlags,
	listHoldouts,
	listSharedMetrics,
	listChangeRequests,
	changeRequest,
	type RequestStatus,
	listProxySecrets,
	noWayIn,
	projectNotes,
	projectWrites,
	type Question,
	usage as usageOf,
	getDashboard,
	getInsight,
	insightAnswer,
	listDashboards,
	listInsights,
	listProperties,
	runSql,
	type SqlQuestion,
	listFormSubmissions,
	listForms,
	listLinks,
	listAdAccounts,
	listSearchConnections,
	listBingConnections,
	indexNowState,
	aiVisibilityState,
	listAiPrompts,
	getSlotForm,
	listSlotCatalogue,
	listSlotDrafts,
	listSlotRequests,
	getPage,
	listPages,
	listPageSections,
	listPageVersions,
	listAlerts,
	getAlert,
	liveReading as readLive,
	listAlertDestinations,
	listErrorChannels,
	errorThreshold as readErrorThreshold,
	errorSpikes as readErrorSpikes,
} from "./api.ts";
import { localTraffic } from "./local.ts";

/** What the deployment has: read once a session, as it changes with a deploy. */
export const discovery = () =>
	queryOptions({
		queryKey: ["discovery"],
		queryFn: ({ signal }) => discover(signal),
		staleTime: 10 * 60_000,
	});

/**
 * A question's answer. The API caches answers for the roll, five minutes,
 * so asking sooner reads the same answer.
 */
export const answer = <Q extends Question>(project: string, question: Q) =>
	queryOptions({
		queryKey: ["answer", project, question],
		queryFn: ({ signal }) => ask(project, question, signal),
		staleTime: 5 * 60_000,
	});

/** The project's events, as a picker lists them: new ones show up within the roll, five minutes. */
export const eventNames = (project: string) =>
	queryOptions({
		queryKey: ["events", project],
		queryFn: ({ signal }) => listEvents(project, signal),
		staleTime: 5 * 60_000,
	});

/** The project's proxy secrets, or null where the person may not manage them here. */
export const proxySecrets = (project: string) =>
	queryOptions({
		queryKey: ["proxy-secrets", project],
		queryFn: ({ signal }) => listProxySecrets(project, signal),
		staleTime: 60_000,
	});

/** Whether the person can't sign in again yet: asked again on coming back to the page. */
export const waysIn = () =>
	queryOptions({
		queryKey: ["no-way-in"],
		queryFn: ({ signal }) => noWayIn(signal),
		staleTime: 0,
	});

/** How many agents the person has connected: asked again while the first steps wait for one. */
export const agents = () =>
	queryOptions({
		queryKey: ["agents"],
		queryFn: ({ signal }) => agentsConnected(signal),
		staleTime: 0,
	});

/**
 * Whether the project has had an event, ever: of every kind, by week, from
 * its first, local development's too, so a site tried only on `localhost`
 * has had its first event, and the pages say why they count none of it.
 */
export const everSent = (project: string) =>
	queryOptions({
		...answer(project, {
			kind: "trend",
			series: [{ event: null, math: "total" }],
			interval: "week",
			window: { from: "all" },
			filter_test_accounts: false,
		}),
		select: (data) => (data.results?.series[0]?.total ?? 0) > 0,
	});

/** The project's settings: they change by hand, here or by an agent. */
export const settings = (project: string) =>
	queryOptions({
		queryKey: ["settings", project],
		queryFn: ({ signal }) => projectSettings(project, signal),
		staleTime: 60_000,
	});

/** The last week's events from local development, and every other, whatever the project leaves out. */
export const localEvents = (project: string) =>
	queryOptions({
		...answer(project, localTraffic),
		select: (data) => ({
			local: data.results?.series[0]?.total ?? 0,
			others: data.results?.series[1]?.total ?? 0,
		}),
	});

/** The project's events today, as its ingest counts them: asked again while the first steps wait. */
export const today = (project: string) =>
	queryOptions({
		queryKey: ["events-today", project],
		queryFn: ({ signal }) => eventsToday(project, signal),
		staleTime: 0,
	});

/** The project's annotations over a range, as its charts mark them: they change by hand. */
export const notes = (project: string, from: string) =>
	queryOptions({
		queryKey: ["notes", project, from],
		queryFn: ({ signal }) => projectNotes(project, from, signal),
		staleTime: 60_000,
	});

/** The project's limits and spend: counted as events come in, so read afresh after a minute. */
export const usage = (project: string) =>
	queryOptions({
		queryKey: ["usage", project],
		queryFn: ({ signal }) => usageOf(project, signal),
		staleTime: 60_000,
	});

/** The week's findings digest: computed weekly or when asked, so read afresh after five minutes. */
export const findings = (project: string) =>
	queryOptions({
		queryKey: ["findings", project],
		queryFn: ({ signal }) => latestFindings(project, signal),
		staleTime: 300_000,
	});

/** The bot filter's audit from a UTC day: counted as events come in, so read afresh after a minute. */
export const bots = (project: string, from: string) =>
	queryOptions({
		queryKey: ["bots", project, from],
		queryFn: ({ signal }) => botAudit(project, from, signal),
		staleTime: 60_000,
	});

/** Flags and experiments change by hand, an agent's or a person's: read afresh after a minute. */
const OBJECTS_STALE_MS = 60_000;

export const flags = (project: string) =>
	queryOptions({
		queryKey: ["flags", project],
		queryFn: ({ signal }) => listFlags(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const flag = (project: string, key: string) =>
	queryOptions({
		queryKey: ["flags", project, key],
		queryFn: ({ signal }) => getFlag(project, key, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const flagChanges = (project: string, key: string) =>
	queryOptions({
		queryKey: ["flags", project, key, "activity"],
		queryFn: ({ signal }) => flagActivity(project, key, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const experiments = (project: string) =>
	queryOptions({
		queryKey: ["experiments", project],
		queryFn: ({ signal }) => listExperiments(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** Those archived, which the list leaves out unless asked. */
export const archivedExperiments = (project: string) =>
	queryOptions({
		queryKey: ["experiments", project, "archived"],
		queryFn: ({ signal }) => listExperiments(project, signal, true),
		staleTime: OBJECTS_STALE_MS,
	});

/** The shared metrics experiments link. */
export const sharedMetrics = (project: string) =>
	queryOptions({
		queryKey: ["experiment_saved_metrics", project],
		queryFn: ({ signal }) => listSharedMetrics(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** The holdouts experiments' rules name. */
export const holdouts = (project: string) =>
	queryOptions({
		queryKey: ["experiment_holdouts", project],
		queryFn: ({ signal }) => listHoldouts(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const experiment = (project: string, id: number) =>
	queryOptions({
		queryKey: ["experiments", project, id],
		queryFn: ({ signal }) => getExperiment(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** An experiment's results: asked of the events, so cached as answers are. */
export const results = (project: string, id: number) =>
	queryOptions({
		queryKey: ["experiments", project, id, "results"],
		queryFn: ({ signal }) => experimentResults(project, id, signal),
		staleTime: 5 * 60_000,
	});

/** What guards a flag's widening, and how its last check stood: checked every few minutes. */
export const flagGuards = (project: string, key: string) =>
	queryOptions({
		queryKey: ["flags", project, key, "guardrails"],
		queryFn: ({ signal }) => flagGuardrails(project, key, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const experimentChanges = (project: string, id: number) =>
	queryOptions({
		queryKey: ["experiments", project, id, "activity"],
		queryFn: ({ signal }) => experimentActivity(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const experimentGuards = (project: string, id: number) =>
	queryOptions({
		queryKey: ["experiments", project, id, "guardrails"],
		queryFn: ({ signal }) => experimentGuardrails(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** How long a kept experiment needs: asked of the events, so cached as answers are. */
export const savedEstimate = (project: string, id: number) =>
	queryOptions({
		queryKey: ["experiments", project, id, "estimate"],
		queryFn: ({ signal }) => estimateSavedExperiment(project, id, {}, signal),
		staleTime: 5 * 60_000,
	});

/** The change requests waiting on a flag or an experiment: an agent asks at any time. */
export const pendingRequests = (
	project: string,
	scope: "FeatureFlag" | "Experiment",
	item: string,
) =>
	queryOptions({
		queryKey: ["approvals", project, scope, item],
		queryFn: ({ signal }) =>
			listChangeRequests(project, { scope, item_id: item, status: "pending" }, signal),
		staleTime: 30_000,
	});

/** The project's change requests, of one status or all, newest first: the approvals page's list. */
export const changeRequests = (project: string, status: RequestStatus | "all") =>
	queryOptions({
		queryKey: ["approvals", project, "list", status],
		queryFn: ({ signal }) =>
			listChangeRequests(project, status === "all" ? {} : { status }, signal),
		staleTime: 30_000,
	});

/** One change request, its evidence and comments, and whether the person may decide it. */
export const changeRequestOne = (project: string, id: number) =>
	queryOptions({
		queryKey: ["approvals", project, "one", id],
		queryFn: ({ signal }) => changeRequest(project, id, signal),
		staleTime: 15_000,
	});

/** What the project's agent policy holds the person to, where it does: its settings change by hand. */
export const writes = (project: string) =>
	queryOptions({
		queryKey: ["writes", project],
		queryFn: ({ signal }) => projectWrites(project, signal),
		staleTime: 5 * 60_000,
	});

/** How often a diagnosis being written is asked again: a model takes seconds. */
const DIAGNOSIS_POLL_MS = 3_000;

/** An issue's AI diagnosis: asked again while it is being written, else a minute fresh. */
export const diagnosis = (project: string, issue: string) =>
	queryOptions({
		queryKey: ["diagnosis", project, issue],
		queryFn: ({ signal }) => getDiagnosis(project, issue, signal),
		staleTime: 60_000,
		refetchInterval: (query) => (query.state.data?.state === "running" ? DIAGNOSIS_POLL_MS : false),
	});

/** A person, read from their object: current to the second, so a minute fresh. */
export const person = (project: string, id: string) =>
	queryOptions({
		queryKey: ["person", project, id],
		queryFn: ({ signal }) => getPerson(project, id, signal),
		staleTime: 60_000,
	});

/** Cohorts change by hand, as flags do. */
export const cohorts = (project: string) =>
	queryOptions({
		queryKey: ["cohorts", project],
		queryFn: ({ signal }) => listCohorts(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const cohort = (project: string, id: number) =>
	queryOptions({
		queryKey: ["cohorts", project, id],
		queryFn: ({ signal }) => getCohort(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** The project's properties, as a picker lists them: they change as events come in. */
export const properties = (project: string, type: "event" | "person") =>
	queryOptions({
		queryKey: ["properties", project, type],
		queryFn: ({ signal }) => listProperties(project, type, signal),
		staleTime: 5 * 60_000,
	});

/**
 * A query in SQL's rows, and how long they took to come. The API caches none
 * of them, so the same query is asked again only when it is run again, or
 * after the roll, five minutes.
 */
export const sqlAnswer = (project: string, question: SqlQuestion) =>
	queryOptions({
		queryKey: ["sql", project, question],
		queryFn: async ({ signal }) => {
			const from = performance.now();
			const answered = await runSql(project, question, signal);
			return { ...answered, took_ms: performance.now() - from };
		},
		staleTime: 5 * 60_000,
	});

/** Saved insights and dashboards change by hand: read afresh after a minute. */
export const insights = (project: string, search = "") =>
	queryOptions({
		queryKey: ["insights", project, "list", search],
		queryFn: ({ signal }) => listInsights(project, search, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const insight = (project: string, id: number) =>
	queryOptions({
		queryKey: ["insights", project, id],
		queryFn: ({ signal }) => getInsight(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/**
 * A saved insight's answer, on a dashboard where it is a tile, with `over`
 * laid over the dashboard's filters for the view: cached as answers are.
 */
export const insightAnswered = (
	project: string,
	id: number,
	dashboard?: number,
	over?: Record<string, unknown>,
) =>
	queryOptions({
		queryKey: ["insights", project, id, "answer", dashboard ?? null, over ?? null],
		queryFn: ({ signal }) => insightAnswer(project, id, dashboard, signal, over),
		staleTime: 5 * 60_000,
	});

export const dashboards = (project: string) =>
	queryOptions({
		queryKey: ["dashboards", project, "list"],
		queryFn: ({ signal }) => listDashboards(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

export const dashboard = (project: string, id: number) =>
	queryOptions({
		queryKey: ["dashboards", project, id],
		queryFn: ({ signal }) => getDashboard(project, id, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** How often a live alert's minutes are read again while the page is in sight: 15 seconds. */
export const LIVE_EVERY_MS = 15_000;

/** The project's alerts (API.md §5.29), insight and live, or null where the deployment keeps none. */
export const alerts = (project: string) =>
	queryOptions({
		queryKey: ["alerts", project],
		queryFn: ({ signal }) => listAlerts(project, signal),
		staleTime: 30_000,
	});

/** One alert, an insight alert with its newest checks. */
export const alert = (project: string, id: string) =>
	queryOptions({
		queryKey: ["alerts", project, id],
		queryFn: ({ signal }) => getAlert(project, id, signal),
		staleTime: 30_000,
	});

/**
 * A live alert's last two hours and what it told: read again every 15
 * seconds while the page is in sight, never while it's in the background.
 */
export const liveReading = (project: string, id: string) =>
	queryOptions({
		queryKey: ["alerts", project, id, "live"],
		queryFn: ({ signal }) => readLive(project, id, signal),
		refetchInterval: LIVE_EVERY_MS,
		refetchIntervalInBackground: false,
		staleTime: LIVE_EVERY_MS,
	});

/** An alert's own destinations. */
export const alertDestinations = (project: string, id: string) =>
	queryOptions({
		queryKey: ["alerts", project, id, "destinations"],
		queryFn: ({ signal }) => listAlertDestinations(project, id, signal),
		staleTime: 60_000,
	});

/** Where error tracking's notices go (API.md §5.22), or null where the deployment has no destinations. */
export const errorChannels = (project: string) =>
	queryOptions({
		queryKey: ["error-notices", project, "channels"],
		queryFn: ({ signal }) => listErrorChannels(project, signal),
		staleTime: 60_000,
	});

/** When an issue says it's past its threshold. */
export const errorThreshold = (project: string) =>
	queryOptions({
		queryKey: ["error-notices", project, "threshold"],
		queryFn: ({ signal }) => readErrorThreshold(project, signal),
		staleTime: 60_000,
	});

/** When an issue spikes. */
export const errorSpikes = (project: string) =>
	queryOptions({
		queryKey: ["error-notices", project, "spikes"],
		queryFn: ({ signal }) => readErrorSpikes(project, signal),
		staleTime: 60_000,
	});

/** The project's campaign links (API.md §5.71), archived ones among them where asked. */
export const links = (project: string, archived: boolean, search: string) =>
	infiniteQueryOptions({
		queryKey: ["links", project, archived, search],
		queryFn: ({ pageParam, signal }) => listLinks(project, archived, search, pageParam, signal),
		initialPageParam: undefined as string | undefined,
		// None after a page with no cursor, or where the deployment keeps no links.
		getNextPageParam: (last) => last?.next_cursor ?? undefined,
		staleTime: 60_000,
	});

/** The project's forms and their counts (API.md §5.65): read afresh after a minute. */
export const forms = (project: string) =>
	queryOptions({
		queryKey: ["forms", project],
		queryFn: ({ signal }) => listForms(project, signal),
		staleTime: 60_000,
	});

/** What people wrote in them, the inbox or the spam: read afresh after a minute. */
export const formSubmissions = (project: string, view: "inbox" | "spam") =>
	queryOptions({
		queryKey: ["forms", project, "submissions", view],
		queryFn: ({ signal }) => listFormSubmissions(project, view, signal),
		staleTime: 60_000,
	});

/** The slot catalogue's slots and routes (API.md §5.52): what the props editor opens pages by. */
export const slotCatalogue = (project: string) =>
	queryOptions({
		queryKey: ["slots", project, "catalogue"],
		queryFn: ({ signal }) => listSlotCatalogue(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** Each slot's draft, its checks and what waits on it (§5.67). */
export const slotDrafts = (project: string) =>
	queryOptions({
		queryKey: ["slots", project, "drafts"],
		queryFn: ({ signal }) => listSlotDrafts(project, signal),
		staleTime: 15_000,
	});

/** A slot's props as a form, and its draft (§5.67): read again while its checks are pending. */
export const slotForm = (project: string, key: string) =>
	queryOptions({
		queryKey: ["slots", project, "form", key],
		queryFn: ({ signal }) => getSlotForm(project, key, signal),
		staleTime: 5_000,
	});

/** The requests to the developer's agent (§5.67). */
export const slotRequests = (project: string) =>
	queryOptions({
		queryKey: ["slots", project, "requests"],
		queryFn: ({ signal }) => listSlotRequests(project, signal),
		staleTime: 15_000,
	});

/** The project's landing pages and the landing route (§5.68). */
export const pages = (project: string) =>
	queryOptions({
		queryKey: ["pages", project, "list"],
		queryFn: ({ signal }) => listPages(project, signal),
		staleTime: 15_000,
	});

/** The landing route's section slots, each as a form (§5.68). */
export const pageSections = (project: string) =>
	queryOptions({
		queryKey: ["pages", project, "sections"],
		queryFn: ({ signal }) => listPageSections(project, signal),
		staleTime: OBJECTS_STALE_MS,
	});

/** A landing page, at its newest version (§5.68). */
export const page = (project: string, id: string) =>
	queryOptions({
		queryKey: ["pages", project, "page", id],
		queryFn: ({ signal }) => getPage(project, id, signal),
		staleTime: 5_000,
	});

/** A landing page's versions (§5.68). */
export const pageVersions = (project: string, id: string) =>
	queryOptions({
		queryKey: ["pages", project, "versions", id],
		queryFn: ({ signal }) => listPageVersions(project, id, signal),
		staleTime: 5_000,
	});

/** The project's Search Console connections, or null where the deployment keeps none. */
export const searchConnections = (project: string) =>
	queryOptions({
		queryKey: ["search-console", project],
		queryFn: ({ signal }) => listSearchConnections(project, signal),
		staleTime: 60_000,
	});

/** The project's Bing Webmaster Tools keys, or null where the deployment keeps none. */
export const bingConnections = (project: string) =>
	queryOptions({
		queryKey: ["bing-webmaster", project],
		queryFn: ({ signal }) => listBingConnections(project, signal),
		staleTime: 60_000,
	});

/** The project's AI visibility: its engines, settings and runs, or null where the deployment runs none. */
export const aiVisibility = (project: string) =>
	queryOptions({
		queryKey: ["ai-visibility", project],
		queryFn: ({ signal }) => aiVisibilityState(project, signal),
		staleTime: 60_000,
	});

/** AI visibility's prompts, or null where the deployment keeps none. */
export const aiPrompts = (project: string, archived = false) =>
	queryOptions({
		queryKey: ["ai-visibility", project, "prompts", archived],
		queryFn: ({ signal }) => listAiPrompts(project, archived, signal),
		staleTime: 60_000,
	});

/** The project's IndexNow: its key files and last posts, or null where the deployment answers none. */
export const indexNow = (project: string) =>
	queryOptions({
		queryKey: ["indexnow", project],
		queryFn: ({ signal }) => indexNowState(project, signal),
		staleTime: 60_000,
	});

/** The project's ad accounts, listed, or null where the deployment keeps none. */
export const adAccounts = (project: string) =>
	queryOptions({
		queryKey: ["ad-accounts", project],
		queryFn: ({ signal }) => listAdAccounts(project, signal),
		staleTime: 60_000,
	});
