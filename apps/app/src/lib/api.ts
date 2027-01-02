/**
 * The one client of a deployment's API. Every request goes to the API the
 * host names in the page, else this origin's `/v0`: a deployment's auth
 * Worker asks the API there as the person signed in, and plovent.com names a
 * path it forwards to one. The
 * page never holds a token: the host signs its requests (the auth Worker,
 * plovent.com's Worker, or the dev server's proxy).
 *
 * Types come from the API's own schema (`@plovent/api/schema`), so a change
 * to the contract fails this app's typecheck rather than its screens.
 */

import type { FormLayout } from "@plovent/schema/forms";
import type {
	ExperimentChange,
	ExperimentEndRequest,
	ExperimentEstimate,
	ExperimentEstimateAnswer,
	ExperimentEstimateRequest,
	ExperimentMetricDoc,
	ExperimentRequest,
	ExperimentShipRequest,
	HoldoutAnswer,
	HoldoutList,
	HoldoutRequest,
	SavedExperiment,
	SavedExperimentEstimateRequest,
	SavedExperimentList,
	SavedExperimentResults,
	SavedMetricAnswer,
	SavedMetricList,
	SavedMetricRequest,
} from "@plovent/api/experiments";
import type {
	Actors,
	ActorsAnswer,
	ActivityList,
	ApprovalAnswer,
	ApprovalCommentAnswer,
	Bots,
	ChangeRequest,
	ChangeRequestList,
	Cohort,
	CohortChange,
	CohortList,
	CohortPersons,
	CohortPersonsChange,
	CohortRequest,
	Erasure,
	ErrorBody,
	ErrorIssueBreakdowns,
	ErrorIssueBreakdownsAnswer,
	ErrorIssueReleases,
	ErrorIssueReleasesAnswer,
	ErrorIssues,
	ErrorIssuesAnswer,
	EventList,
	Events,
	EventsAnswer,
	Flag,
	FlagChange,
	FlagList,
	FlagRequest,
	FlagWriteAnswer,
	Funnel,
	FunnelAnswer,
	GuardrailsAnswer,
	GuardrailsRequest,
	IssueDiagnosisAnswer,
	IssuedToken,
	Person,
	Persons,
	PersonsAnswer,
	Recordings,
	RecordingsAnswer,
	RevertAnswer,
	Root,
	Token,
	TokenList,
	Trend,
	TrendAnswer,
	Dashboard,
	DashboardList,
	Insight,
	InsightAnswer,
	InsightList,
	Link,
	LinkChange,
	LinkRequest,
	Paths,
	PathsAnswer,
	PrincipalList,
	ProjectSettings,
	ProjectSettingsRequest,
	PropertyList,
	Retention,
	RetentionAnswer,
	Sql,
	SqlAnswer,
	WebAiBots,
	WebAiBotsAnswer,
	Attribution,
	AttributionAnswer,
	BingPerformance,
	BingPerformanceAnswer,
	AiVisibility,
	AiVisibilityAnswer,
	WebServed,
	Crawls,
	CrawlsAnswer,
	WebServedAnswer,
	WebVitals,
	WebVitalsAnswer,
	WebOverview,
	WebOverviewAnswer,
	WebStats,
	WebStatsAnswer,
	SearchPerformance,
	SearchPerformanceAnswer,
	SearchOpportunities,
	SearchOpportunitiesAnswer,
	SiteAudit,
	SiteAuditAnswer,
	SiteAuditPage,
	SiteAuditPageAnswer,
	SpikeDetectionConfig as SpikeDetectionConfigSchema,
	ThresholdConfig as ThresholdConfigSchema,
} from "@plovent/api/schema";
import type { AdAccount } from "@plovent/api/ad-accounts";
import type {
	Alert,
	AlertDestinationList,
	AlertDestinationRequest,
	AlertTestDelivery,
	LiveAlertChange,
	LiveAlertReading,
	LiveAlertRequest,
} from "@plovent/api/alerts";
import type {
	ErrorDestination,
	ErrorDestinationChange,
	ErrorDestinationRequest,
	ErrorDestinationTest,
} from "@plovent/api/error-destinations";
import type { COMPONENTS as AiVisibilitySchemas } from "@plovent/api/ai-visibility";
import type { COMPONENTS as BingSchemas } from "@plovent/api/bing-webmaster";
import type { COMPONENTS as IndexNowSchemas } from "@plovent/api/indexnow";
import type { COMPONENTS as SearchConsoleSchemas } from "@plovent/api/search-console";
import type * as v from "valibot";

import { asShown } from "./local.ts";

const meta = (name: string) =>
	document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content || undefined;

/** Where the API is, as the host named it; this origin's own `/v0` otherwise. */
export const API = meta("plovent-api") ?? "/v0";
/** The deployment's address, which its SDKs send to. */
export const DEPLOYMENT = meta("plovent-deployment") ?? location.origin;
/** Where a person signs in again, where the host signs them in. */
const SIGN_IN = meta("plovent-sign-in");
/** The person's account page, where the host signs them in. */
export const SLACK_INSTALL = meta("plovent-slack");
export const ACCOUNT = meta("plovent-account");
/**
 * What the person may change from the app, as the host says: `none`, or
 * the write scopes they hold. Where the host says nothing (the dev server,
 * plovent.com), the app offers its changes and the API says whether they may.
 */
const CHANGES = meta("plovent-changes");

/**
 * Whether the app offers a change that needs `scope`: `full_access` is
 * deciding change requests (as `change_request:write` is, an approver's), and changing flags and experiments past the
 * project's agent policy, which holds anyone without it (API.md §5.45).
 */
export const mayChange = (
	scope:
		| "error_tracking:write"
		| "feature_flag:write"
		| "experiment:write"
		| "cohort:write"
		| "person:write"
		| "insight:write"
		| "dashboard:write"
		| "change_request:write"
		| "project:write"
		| "link:write"
		| "alert:write"
		| "hog_function:write"
		| "form:write"
		| "survey:write"
		| "early_access_feature:write"
		| "notebook:write"
		| "llm_prompt:write"
		| "evaluation:write"
		| "warehouse_view:write"
		| "endpoint:write"
		| "subscription:write"
		| "batch_export:write"
		| "full_access",
) => CHANGES === undefined || CHANGES.split(" ").includes(scope);

export type Discovery = v.InferOutput<typeof Root>;

/** Each question the app asks, and what it answers. */
interface Questions {
	error_issues: [v.InferInput<typeof ErrorIssues>, v.InferOutput<typeof ErrorIssuesAnswer>];
	error_issue_breakdowns: [
		v.InferInput<typeof ErrorIssueBreakdowns>,
		v.InferOutput<typeof ErrorIssueBreakdownsAnswer>,
	];
	error_issue_releases: [
		v.InferInput<typeof ErrorIssueReleases>,
		v.InferOutput<typeof ErrorIssueReleasesAnswer>,
	];
	trend: [v.InferInput<typeof Trend>, v.InferOutput<typeof TrendAnswer>];
	funnel: [v.InferInput<typeof Funnel>, v.InferOutput<typeof FunnelAnswer>];
	actors: [v.InferInput<typeof Actors>, v.InferOutput<typeof ActorsAnswer>];
	recordings: [v.InferInput<typeof Recordings>, v.InferOutput<typeof RecordingsAnswer>];
	web_overview: [v.InferInput<typeof WebOverview>, v.InferOutput<typeof WebOverviewAnswer>];
	web_stats: [v.InferInput<typeof WebStats>, v.InferOutput<typeof WebStatsAnswer>];
	web_ai_bots: [v.InferInput<typeof WebAiBots>, v.InferOutput<typeof WebAiBotsAnswer>];
	web_vitals: [v.InferInput<typeof WebVitals>, v.InferOutput<typeof WebVitalsAnswer>];
	web_served: [v.InferInput<typeof WebServed>, v.InferOutput<typeof WebServedAnswer>];
	crawls: [v.InferInput<typeof Crawls>, v.InferOutput<typeof CrawlsAnswer>];
	search_performance: [
		v.InferInput<typeof SearchPerformance>,
		v.InferOutput<typeof SearchPerformanceAnswer>,
	];
	search_opportunities: [
		v.InferInput<typeof SearchOpportunities>,
		v.InferOutput<typeof SearchOpportunitiesAnswer>,
	];
	site_audit: [v.InferInput<typeof SiteAudit>, v.InferOutput<typeof SiteAuditAnswer>];
	site_audit_page: [v.InferInput<typeof SiteAuditPage>, v.InferOutput<typeof SiteAuditPageAnswer>];
	bing_performance: [
		v.InferInput<typeof BingPerformance>,
		v.InferOutput<typeof BingPerformanceAnswer>,
	];
	ai_visibility: [v.InferInput<typeof AiVisibility>, v.InferOutput<typeof AiVisibilityAnswer>];
	attribution: [v.InferInput<typeof Attribution>, v.InferOutput<typeof AttributionAnswer>];
	events: [v.InferInput<typeof Events>, v.InferOutput<typeof EventsAnswer>];
	persons: [v.InferInput<typeof Persons>, v.InferOutput<typeof PersonsAnswer>];
	retention: [v.InferInput<typeof Retention>, v.InferOutput<typeof RetentionAnswer>];
	paths: [v.InferInput<typeof Paths>, v.InferOutput<typeof PathsAnswer>];
}
export type Kind = keyof Questions;
export type Question<K extends Kind = Kind> = Questions[K][0];
/** What a question answers, by its kind. */
export type AnswerTo<Q extends Question> = Questions[Q["kind"] & Kind][1];

/** A refusal, as the API lays it out (API.md §3.6). */
export class ApiError extends Error {
	readonly status: number;
	readonly body: v.InferOutput<typeof ErrorBody> | null;

	constructor(status: number, body: v.InferOutput<typeof ErrorBody> | null) {
		super(body?.detail ?? `The API answered ${status}`);
		this.status = status;
		this.body = body;
	}

	/** Busy, throttled or the engine failing: worth asking again. */
	get passing() {
		return this.status === 429 || this.status === 502 || this.status === 503;
	}
}

async function call<T>(
	path: string,
	{
		project,
		body,
		signal,
		method,
	}: { project?: string; body?: unknown; signal?: AbortSignal; method?: "DELETE" | "PATCH" },
): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		method: method ?? (body === undefined ? "GET" : "POST"),
		headers: {
			...(project ? { "x-plovent-project": project } : {}),
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		credentials: "same-origin",
		signal,
	});
	if (!response.ok) {
		const error = (await response.json().catch(() => null)) as v.InferOutput<
			typeof ErrorBody
		> | null;
		// A sign-in that lapsed, as the auth Worker says one did: signed in again, and back here.
		// Any other 401 is a call the deployment takes no session for, an error on this page,
		// never a sign-out: one such read sent every visit to the Funnels page back to sign in.
		if (response.status === 401 && SIGN_IN && error?.code === "not_signed_in") {
			location.assign(
				`${SIGN_IN}?${new URLSearchParams({ next: `${location.pathname}${location.search}` })}`,
			);
		}
		throw new ApiError(response.status, error);
	}
	if (response.status === 204) return undefined as T;
	return (await response.json()) as T;
}

/** What the deployment has, and the projects the credential reads. */
export const discover = (signal?: AbortSignal) => call<Discovery>("", { signal });

/** A question about one project (API.md §5). */
export const ask = <Q extends Question>(project: string, question: Q, signal?: AbortSignal) =>
	call<AnswerTo<Q>>("/query", { project, body: asShown(project, question), signal });

export type Settings = v.InferOutput<typeof ProjectSettings>;
/** What the app changes of the settings: the test account filters alone (`@plovent/api/app-calls`). */
export type TestAccountsChange = Pick<
	v.InferInput<typeof ProjectSettingsRequest>,
	"test_account_filters" | "test_account_filters_default_checked"
>;

/** The project's settings (API.md §5.16). */
export const projectSettings = (project: string, signal?: AbortSignal) =>
	call<Settings>("/project/settings", { project, signal });

/** The project's test account filters changed, the rest of its settings kept. */
export const changeTestAccounts = (project: string, change: TestAccountsChange) =>
	call<Settings>("/project/settings", { project, body: change, method: "PATCH" });

/** What the campaign links' settings are changed by: each sent replaces its own (API.md §5.16). */
export type LinksSettingsChange = NonNullable<v.InferInput<typeof ProjectSettingsRequest>["links"]>;

/** Where campaign links answer on the site and where agents may link, changed: full access's. */
export const changeLinksSettings = (project: string, links: LinksSettingsChange) =>
	call<Settings>("/project/settings", { project, body: { links }, method: "PATCH" });

export type LinkObject = v.InferOutput<typeof Link>;
export type LinkInput = v.InferInput<typeof LinkRequest>;
export type LinkEdit = v.InferInput<typeof LinkChange>;

/** The most links a page of the list holds: the API's. */
export const LINKS_AT_ONCE = 1000;

/**
 * The project's campaign links, newest first, archived ones among them where
 * asked (API.md §5.71): the first thousand, `more` saying there are others.
 * Null where the deployment keeps none (no library object).
 */
export async function listLinks(
	project: string,
	archived: boolean,
	search: string,
	cursor: string | undefined,
	signal?: AbortSignal,
) {
	const asked = new URLSearchParams({ limit: String(LINKS_AT_ONCE) });
	if (archived) asked.set("archived", "true");
	if (search !== "") asked.set("search", search);
	if (cursor !== undefined) asked.set("cursor", cursor);
	try {
		return await call<{ links: LinkObject[]; next_cursor: string | null }>(`/links?${asked}`, {
			project,
			signal,
		});
	} catch (error) {
		if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return null;
		throw error;
	}
}

/** Makes a campaign link: the project's policy may ask a person first, for an agent's. */
export const createLink = (project: string, made: LinkInput) =>
	call<Changed<LinkObject>>("/links", { project, body: made });

/** Changes a link's destination, tags or note, or archives it or brings it back. */
export const changeLink = (project: string, link: string, change: LinkEdit) =>
	call<Changed<LinkObject>>(`/links/${encodeURIComponent(link)}`, {
		project,
		body: change,
		method: "PATCH",
	});

export type AlertObject = v.InferOutput<typeof Alert>;
export type LiveReadingObject = v.InferOutput<typeof LiveAlertReading>;
export type AlertDestination = v.InferOutput<typeof AlertDestinationList>["destinations"][number];
export type LiveAlertInput = v.InferInput<typeof LiveAlertRequest>;
export type LiveAlertEdit = v.InferInput<typeof LiveAlertChange>;
export type AlertDestinationInput = Pick<
	v.InferInput<typeof AlertDestinationRequest>,
	"type" | "webhook_url" | "email_addresses"
>;
/** What the app changes of any alert, an insight alert's too: on or off, and its snooze. */
export type AlertEdit = LiveAlertEdit | { enabled?: boolean; snoozed_until?: string | null };

/**
 * The project's alerts, insight and live, newest first (API.md §5.29): those
 * the person may see, with the kinds of their destinations where the person
 * reads destinations. Null where the deployment keeps none (no library object).
 */
export async function listAlerts(project: string, signal?: AbortSignal) {
	try {
		// Each with its destinations' kinds, where the person reads destinations; without, where not.
		try {
			return (
				await call<{ alerts: AlertObject[] }>("/alerts?destinations=true", { project, signal })
			).alerts;
		} catch (error) {
			if (!(error instanceof ApiError && error.body?.code === "missing_scope")) throw error;
			return (await call<{ alerts: AlertObject[] }>("/alerts", { project, signal })).alerts;
		}
	} catch (error) {
		if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return null;
		throw error;
	}
}

/** One alert, an insight alert with its newest checks (20). */
export const getAlert = (project: string, alert: string, signal?: AbortSignal) =>
	call<AlertObject>(`/alerts/${encodeURIComponent(alert)}?checks_limit=20`, { project, signal });

/** A live alert's last 120 minutes, a minute at a time, and what it told. */
export const liveReading = (project: string, alert: string, signal?: AbortSignal) =>
	call<LiveReadingObject>(`/alerts/${encodeURIComponent(alert)}/live`, { project, signal });

/** An alert's own destinations, by group, each cut to where it sends. */
export const listAlertDestinations = async (project: string, alert: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof AlertDestinationList>>(
			`/alerts/${encodeURIComponent(alert)}/destinations`,
			{ project, signal },
		)
	).destinations;

/** Makes a live alert: the project's policy holds a limited person's to agents' limits. */
export const createLiveAlert = (project: string, made: LiveAlertInput) =>
	call<Changed<AlertObject>>("/alerts", { project, body: made });

/** Changes an alert: renamed, on or off, snoozed or woken; a live one's `live` sent whole. */
export const changeAlert = (project: string, alert: string, change: AlertEdit) =>
	call<Changed<AlertObject>>(`/alerts/${encodeURIComponent(alert)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Deletes an alert and its own destinations. */
export const deleteAlert = (project: string, alert: string) =>
	call<Changed<undefined>>(`/alerts/${encodeURIComponent(alert)}`, {
		project,
		body: {},
		method: "DELETE",
	});

/** Sends the alert's firing to its destinations, marked a test. */
export const testAlert = (project: string, alert: string) =>
	call<v.InferOutput<typeof AlertTestDelivery>>(
		`/alerts/${encodeURIComponent(alert)}/test-delivery`,
		{ project, body: {} },
	);

/** Gives an alert a destination of its own: a limited person's is asked of a person first. */
export const addAlertDestination = (project: string, alert: string, made: AlertDestinationInput) =>
	call<Changed<{ hog_function_ids: string[] }>>(
		`/alerts/${encodeURIComponent(alert)}/destinations`,
		{ project, body: made },
	);

/** Takes one of an alert's destinations off, its whole group. */
export const removeAlertDestination = (project: string, alert: string, ids: readonly string[]) =>
	call<undefined>(`/alerts/${encodeURIComponent(alert)}/destinations/delete`, {
		project,
		body: { hog_function_ids: ids },
	});

export type ErrorChannel = v.InferOutput<typeof ErrorDestination>;
export type ErrorChannelInput = v.InferInput<typeof ErrorDestinationRequest>;
export type ErrorChannelEdit = v.InferInput<typeof ErrorDestinationChange>;
export type ThresholdConfig = v.InferOutput<typeof ThresholdConfigSchema>;
export type SpikeConfig = v.InferOutput<typeof SpikeDetectionConfigSchema>;

/**
 * Where error tracking's notices go (API.md §5.22): the project's channels,
 * each cut to where it sends. Null where the deployment has no destinations
 * (no flags or destinations object).
 */
export async function listErrorChannels(project: string, signal?: AbortSignal) {
	try {
		return (
			await call<{ destinations: ErrorChannel[] }>("/error_tracking/destinations", {
				project,
				signal,
			})
		).destinations;
	} catch (error) {
		if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return null;
		throw error;
	}
}

/** Makes a channel for error tracking's notices: a limited person's is asked of a person first. */
export const addErrorChannel = (project: string, made: ErrorChannelInput) =>
	call<Changed<ErrorChannel>>("/error_tracking/destinations", { project, body: made });

/** Changes a channel, named by any of its functions: renamed, on or off, its events, where it sends. */
export const changeErrorChannel = (project: string, channel: string, change: ErrorChannelEdit) =>
	call<Changed<ErrorChannel>>(`/error_tracking/destinations/${encodeURIComponent(channel)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Deletes a channel, every function of its own. */
export const deleteErrorChannel = (project: string, channel: string) =>
	call<undefined>(`/error_tracking/destinations/${encodeURIComponent(channel)}`, {
		project,
		body: {},
		method: "DELETE",
	});

/** Sends one made-up notice, marked a test, through a channel as kept. */
export const testErrorChannel = (project: string, channel: string) =>
	call<v.InferOutput<typeof ErrorDestinationTest>>(
		`/error_tracking/destinations/${encodeURIComponent(channel)}/test`,
		{ project, body: {} },
	);

/** When an issue says it's past its threshold: occurrences, visitors and minutes. */
export const errorThreshold = (project: string, signal?: AbortSignal) =>
	call<ThresholdConfig>("/error_tracking/threshold_config", { project, signal });

/** The threshold changed: any of its numbers, or turned off (a limited person's off, asked first). */
export const changeErrorThreshold = (project: string, change: Partial<ThresholdConfig>) =>
	call<Changed<ThresholdConfig>>("/error_tracking/threshold_config", {
		project,
		body: change,
		method: "PATCH",
	});

/** When an issue spikes: its five minutes' count, against its baseline, and how long it then says nothing. */
export const errorSpikes = (project: string, signal?: AbortSignal) =>
	call<SpikeConfig>("/error_tracking/spike_detection_config", { project, signal });

/** Spike detection changed: any of its three numbers. */
export const changeErrorSpikes = (project: string, change: Partial<SpikeConfig>) =>
	call<SpikeConfig>("/error_tracking/spike_detection_config", {
		project,
		body: change,
		method: "PATCH",
	});

/** The project's events, busiest in the last 30 days first, as pickers list them (API.md §4.2). */
export const listEvents = async (project: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof EventList>>("/events?exclude_hidden=true&limit=500", {
			project,
			signal,
		})
	).events;

export type FlagObject = v.InferOutput<typeof Flag>;
export type Activity = v.InferOutput<typeof ActivityList>;
export type Experiment = v.InferOutput<typeof SavedExperiment>;
export type ExperimentResults = v.InferOutput<typeof SavedExperimentResults>;

/** The project's flags (FLAGS.md), newest first. */
export const listFlags = async (project: string, signal?: AbortSignal) =>
	(await call<v.InferOutput<typeof FlagList>>("/flags", { project, signal })).flags;

/** One flag, by its key. */
export const getFlag = (project: string, key: string, signal?: AbortSignal) =>
	call<FlagObject>(`/flags/${encodeURIComponent(key)}`, { project, signal });

/** Every change to a flag, newest first: who, how and why (API.md §5.45). */
export const flagActivity = (project: string, key: string, signal?: AbortSignal) =>
	call<Activity>(`/flags/${encodeURIComponent(key)}/activity`, { project, signal });

/** A list is read a page at a time until it says there are no more: never more pages than this. */
const MOST_PAGES = 100;

/** The experiments from `offset` on: this page, and the pages after it while there are more. */
async function experimentsFrom(
	project: string,
	archived: boolean,
	offset: number,
	pages: number,
	signal?: AbortSignal,
): Promise<Experiment[]> {
	const asked = new URLSearchParams({
		...(archived ? { archived: "true" } : {}),
		...(offset > 0 ? { offset: String(offset) } : {}),
	}).toString();
	const page = await (asked
		? call<v.InferOutput<typeof SavedExperimentList>>(`/experiments?${asked}`, { project, signal })
		: call<v.InferOutput<typeof SavedExperimentList>>("/experiments", { project, signal }));
	const listed = page.experiments as Experiment[];
	if (!page.has_more || listed.length === 0 || pages <= 1) return listed;
	const rest = await experimentsFrom(project, archived, offset + listed.length, pages - 1, signal);
	return [...listed, ...rest];
}

/**
 * The project's experiments (API.md §5.39), or those archived: every one,
 * read a page at a time while the API says there are more (`has_more`), so
 * none past its first hundred is missing. Their objects are as the API keeps
 * them.
 */
export const listExperiments = (project: string, signal?: AbortSignal, archived = false) =>
	experimentsFrom(project, archived, 0, MOST_PAGES, signal);

/** One experiment, by its id. */
export const getExperiment = (project: string, id: number, signal?: AbortSignal) =>
	call<Experiment>(`/experiments/${id}`, { project, signal });

/** An experiment's metrics' results now, and what they say to do. */
export const experimentResults = (project: string, id: number, signal?: AbortSignal) =>
	call<ExperimentResults>(`/experiments/${id}/results`, { project, signal });

export type IssueDiagnosis = NonNullable<v.InferOutput<typeof IssueDiagnosisAnswer>["diagnosis"]>;

/** An issue's latest AI diagnosis (API.md §5.22): null where none was written. */
export const getDiagnosis = async (project: string, issue: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof IssueDiagnosisAnswer>>(
			`/error_tracking/issues/${encodeURIComponent(issue)}/diagnosis`,
			{ project, signal },
		)
	).diagnosis;

/** Asks for the issue to be diagnosed again, now: the diagnosis as it stands, being written. */
export const askDiagnosis = async (project: string, issue: string) =>
	(
		await call<v.InferOutput<typeof IssueDiagnosisAnswer>>(
			`/error_tracking/issues/${encodeURIComponent(issue)}/diagnosis`,
			{ project, body: {} },
		)
	).diagnosis;

/**
 * A change the project's agent policy held for a person to approve
 * (API.md §5.45): nothing changed yet, and where to approve it.
 */
export interface ApprovalAsked {
	approval_required: true;
	detail: string;
	request: { id: number | string; approve_url?: string; expires_at?: string };
}

/** What a change answers: the object as it now is, or a change request waiting for a person. */
export type Changed<T> = T | ApprovalAsked;

export const isApprovalAsked = (answer: unknown): answer is ApprovalAsked =>
	typeof answer === "object" &&
	answer !== null &&
	(answer as { approval_required?: unknown }).approval_required === true;

export type IssueChange = {
	status?: "active" | "resolved" | "suppressed";
	severity?: "low" | "medium" | "high" | "critical" | null;
};

/** Changes an issue's status or severity (API.md §5.22). */
export const changeIssue = (project: string, issue: string, change: IssueChange) =>
	call<Changed<{ id: string; status: string; severity?: string | null }>>(
		`/error_tracking/issues/${encodeURIComponent(issue)}`,
		{ project, body: change, method: "PATCH" },
	);

/** Turns a flag on or off, as it was at `expected_version` (API.md §5.45). */
export const toggleFlag = (project: string, key: string, on: boolean, expected_version?: number) =>
	call<Changed<unknown>>(`/flags/${encodeURIComponent(key)}/${on ? "enable" : "disable"}`, {
		project,
		body: expected_version === undefined ? {} : { expected_version },
	});

// ---------------------------------------------------------------------------
// Flags and experiments changed, as an agent changes them (API.md §5.39, §5.45,
// the `running-measured-changes` skill): each held to the project's agent
// policy where the person has no full access, so a change may come back as a
// change request (202) or a refusal naming every blocker.

export type FlagInput = v.InferInput<typeof FlagRequest>;
export type FlagEdit = v.InferInput<typeof FlagChange>;
export type FlagWritten = v.InferOutput<typeof FlagWriteAnswer>;
export type Reverted = v.InferOutput<typeof RevertAnswer>;
export type Guardrails = v.InferOutput<typeof GuardrailsAnswer>;
export type GuardrailsSet = v.InferInput<typeof GuardrailsRequest>;
export type ChangeRequestObject = v.InferOutput<typeof ChangeRequest>;
export type Decided = v.InferOutput<typeof ApprovalAnswer>;
export type CommentAdded = v.InferOutput<typeof ApprovalCommentAnswer>;
export type RequestStatus = ChangeRequestObject["status"];
/** A metric as an experiment writes it: the question's (its schema's type leaves its naming out). */
export type MetricInput = v.InferInput<typeof ExperimentMetricDoc> & {
	name?: string;
	goal?: "increase" | "decrease";
};
export type ExperimentInput = v.InferInput<typeof ExperimentRequest>;
export type EstimateInput = v.InferInput<typeof ExperimentEstimateRequest>;
export type Estimate = v.InferOutput<typeof ExperimentEstimate>;
export type EstimateAnswer = v.InferOutput<typeof ExperimentEstimateAnswer>;
export type EndInput = v.InferInput<typeof ExperimentEndRequest>;
export type ShipInput = v.InferInput<typeof ExperimentShipRequest>;
/** What a write says of itself besides: why, and whether only to see what it would do. */
export interface WriteNote {
	reason?: string;
	dry_run?: boolean;
}
export type Writes = NonNullable<Discovery["writes"]>;

/** Makes a flag (FLAGS.md §5): 201, or a change request. */
export const createFlag = (project: string, flag: FlagInput) =>
	call<Changed<FlagObject>>("/flags", { project, body: flag });

/** Changes a flag whole, as it was at `expected_version`: a limited person's is asked of another. */
export const updateFlag = (project: string, key: string, change: FlagEdit) =>
	call<Changed<FlagObject>>(`/flags/${encodeURIComponent(key)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Deletes a flag, which frees its key: refused while others depend on it, or an experiment runs on it. */
export const deleteFlag = (project: string, key: string) =>
	call<Changed<undefined>>(`/flags/${encodeURIComponent(key)}`, {
		project,
		body: {},
		method: "DELETE",
	});

/** Sets one rule's rollout, and nothing else of the flag; `dry_run` says what it would do. */
export const rolloutFlag = (
	project: string,
	key: string,
	rollout: { rollout_percentage: number; rule_id?: string; expected_version?: number } & WriteNote,
) =>
	call<Changed<FlagWritten>>(`/flags/${encodeURIComponent(key)}/rollout`, {
		project,
		body: rollout,
	});

/** A preview link made (API.md §5.46): the page with its token, and until when. */
export interface FlagPreview {
	url: string;
	token: string;
	flag: string;
	variant: string;
	expires_at: string;
	activity_id: number | null;
}

/** A link that shows one of a flag's variants on the site's page, to whoever opens it (§5.46). */
export const previewFlag = (
	project: string,
	key: string,
	preview: { variant: string; url: string; expires_in?: number },
) => call<FlagPreview>(`/flags/${encodeURIComponent(key)}/preview`, { project, body: preview });

/** What guards a flag's widening, and its watch (API.md §5.45). */
export const flagGuardrails = (project: string, key: string, signal?: AbortSignal) =>
	call<Guardrails>(`/flags/${encodeURIComponent(key)}/guardrails`, { project, signal });

/** Sets a flag's own guardrails, each field sent replacing its own. */
export const setFlagGuardrails = (project: string, key: string, set: GuardrailsSet) =>
	call<Changed<Guardrails>>(`/flags/${encodeURIComponent(key)}/guardrails`, {
		project,
		body: set,
	});

/** Puts a change back, as its entry says it was before; `dry_run` says what it would do. */
export const revertChange = (project: string, id: number, note: WriteNote & { force?: boolean }) =>
	call<Changed<Reverted>>(`/activity/${id}/revert`, { project, body: note });

/**
 * The project's change requests, newest first (API.md §5.45): on one flag
 * or experiment where named, of one status where named.
 */
export const listChangeRequests = async (
	project: string,
	of: { scope?: "FeatureFlag" | "Experiment"; item_id?: string; status?: RequestStatus },
	signal?: AbortSignal,
) =>
	(
		await call<v.InferOutput<typeof ChangeRequestList>>(
			`/approvals?${new URLSearchParams({ ...of, limit: of.item_id ? "50" : "200" })}`,
			{ project, signal },
		)
	).requests;

/**
 * One change request with its evidence and comments, and whether the person
 * may decide it now, and if not, why (`may_decide`).
 */
export const changeRequest = (project: string, id: number, signal?: AbortSignal) =>
	call<ChangeRequestObject>(`/approvals/${id}`, { project, signal });

/** A comment on a change request, under the person's name. */
export const commentChange = (project: string, id: number, text: string) =>
	call<CommentAdded>(`/approvals/${id}/comments`, { project, body: { text } });

/** Approves a change request: its call made again, as the person, through every check. */
export const approveChange = (project: string, id: number, note?: string) =>
	call<Decided>(`/approvals/${id}/approve`, { project, body: note ? { note } : {} });

/** Denies a change request. */
export const denyChange = (project: string, id: number, note?: string) =>
	call<Decided>(`/approvals/${id}/deny`, { project, body: note ? { note } : {} });

/**
 * What the project's agent policy holds the person to, where it holds them:
 * the ladder's rungs, the ceiling and the dwell (API.md §5.45), and its
 * guardrails' settings. Its discovery, as the project's.
 */
export const projectWrites = async (project: string, signal?: AbortSignal) =>
	(await call<Discovery>("", { project, signal })).writes ?? null;

/** How long an experiment needs, and whether to run one or a guarded rollout (API.md §5.39). */
export const estimateExperiment = (project: string, asked: EstimateInput) =>
	call<EstimateAnswer>("/experiments/estimate", { project, body: asked });

/** How long one kept needs: its own metric, split and rollout unless said. */
export const estimateSavedExperiment = (
	project: string,
	id: number,
	asked: v.InferInput<typeof SavedExperimentEstimateRequest>,
	signal?: AbortSignal,
) => call<EstimateAnswer>(`/experiments/${id}/estimate`, { project, body: asked, signal });

/** Makes an experiment, a draft: 201 with its estimate, or a change request. */
export const createExperiment = (project: string, experiment: ExperimentInput) =>
	call<Changed<Experiment>>("/experiments", { project, body: experiment });

/**
 * Launches a draft; `dry_run` answers it as launched, whom its flag would reach and its estimate;
 * `acknowledge_unrendered` launches a slot variant whose page was not rendered, knowing so (§5.52).
 */
export const launchExperiment = (
	project: string,
	id: number,
	asked: { expected_version?: number; dry_run?: boolean; acknowledge_unrendered?: boolean },
) => call<Changed<Experiment>>(`/experiments/${id}/launch`, { project, body: asked });

/** Pauses a running experiment: those its rule targets get the flag's default. */
export const pauseExperiment = (project: string, id: number, expected_version?: number) =>
	call<Changed<Experiment>>(`/experiments/${id}/pause`, {
		project,
		body: { expected_version },
	});

/** Resumes a paused one, at the share it had. */
export const resumeExperiment = (project: string, id: number, expected_version?: number) =>
	call<Changed<Experiment>>(`/experiments/${id}/resume`, {
		project,
		body: { expected_version },
	});

/** Ends it now, its flag as it is, with a conclusion. */
export const endExperiment = (project: string, id: number, asked: EndInput) =>
	call<Changed<Experiment>>(`/experiments/${id}/end`, { project, body: asked });

/** Gives one variant the whole split; `dry_run` says whom it would reach. */
export const shipVariant = (project: string, id: number, asked: ShipInput) =>
	call<Changed<Experiment>>(`/experiments/${id}/ship_variant`, { project, body: asked });

/** Sets the share its rule enrolls, its split unchanged; `dry_run` says what it would do. */
export const rolloutExperiment = (
	project: string,
	id: number,
	rollout: {
		rollout_percentage: number;
		expected_version?: number;
		expected_flag_version?: number;
	} & WriteNote,
) => call<Changed<FlagWritten>>(`/experiments/${id}/rollout`, { project, body: rollout });

/** Every change to an experiment, its flag's made through it among them, newest first. */
export const experimentActivity = (project: string, id: number, signal?: AbortSignal) =>
	call<Activity>(`/experiments/${id}/activity`, { project, signal });

/** What guards an experiment's widening, and its watch. */
export const experimentGuardrails = (project: string, id: number, signal?: AbortSignal) =>
	call<Guardrails>(`/experiments/${id}/guardrails`, { project, signal });

/** Sets an experiment's own guardrails, each field sent replacing its own. */
export const setExperimentGuardrails = (project: string, id: number, set: GuardrailsSet) =>
	call<Changed<Guardrails>>(`/experiments/${id}/guardrails`, { project, body: set });

export type ExperimentEdit = Pick<
	v.InferInput<typeof ExperimentChange>,
	| "name"
	| "description"
	| "metrics"
	| "metrics_secondary"
	| "variants"
	| "rollout_percentage"
	| "cookieless"
	| "max_duration_days"
	| "running_time_calculation"
	| "saved_metrics"
	| "holdout_id"
	| "stats"
	| "baseline"
	| "version"
	| "deleted"
>;

/**
 * Changes an experiment, as it was at `version` (§5.39): its name, metrics
 * and settings at any stage, its split only while a draft; `deleted` deletes it.
 */
export const changeExperiment = (project: string, id: number, change: ExperimentEdit) =>
	call<Changed<Experiment>>(`/experiments/${id}`, { project, body: change, method: "PATCH" });

/** A launched experiment made a draft again: its dates, conclusion and split kept at launch gone. */
export const resetExperiment = (project: string, id: number) =>
	call<Changed<Experiment>>(`/experiments/${id}/reset`, { project, body: {} });

/** A draft copy of an experiment, on its flag or the one named: 201. */
export const duplicateExperiment = (
	project: string,
	id: number,
	copy: { name?: string; feature_flag_key?: string },
) => call<Changed<Experiment>>(`/experiments/${id}/duplicate`, { project, body: copy });

/** An ended experiment archived, out of the list; its flag turned off too where asked. */
export const archiveExperiment = (
	project: string,
	id: number,
	asked: { disable_feature_flag?: boolean },
) => call<Changed<Experiment>>(`/experiments/${id}/archive`, { project, body: asked });

/** An archived experiment brought back to the list. */
export const unarchiveExperiment = (project: string, id: number) =>
	call<Changed<Experiment>>(`/experiments/${id}/unarchive`, { project, body: {} });

export type SharedMetric = v.InferOutput<typeof SavedMetricAnswer>;
/** A shared metric as it's written: its metric the question's, as an experiment's are. */
export type SharedMetricInput = Omit<v.InferInput<typeof SavedMetricRequest>, "metric" | "tags"> & {
	metric: MetricInput | Record<string, unknown>;
};
export type Holdout = v.InferOutput<typeof HoldoutAnswer>;
export type HoldoutInput = v.InferInput<typeof HoldoutRequest>;

/** The project's shared metrics, newest first: those experiments link, each read as it is now. */
export const listSharedMetrics = async (project: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof SavedMetricList>>("/experiment_saved_metrics?limit=1000", {
			project,
			signal,
		})
	).experiment_saved_metrics as SharedMetric[];

/** Makes a shared metric: 201. */
export const createSharedMetric = (project: string, made: SharedMetricInput) =>
	call<SharedMetric>("/experiment_saved_metrics", { project, body: made });

/** Changes a shared metric: every experiment linking it reads the change. */
export const changeSharedMetric = (
	project: string,
	id: number,
	change: Partial<SharedMetricInput>,
) =>
	call<SharedMetric>(`/experiment_saved_metrics/${id}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Deletes a shared metric, and every experiment's link to it. */
export const deleteSharedMetric = (project: string, id: number) =>
	call<undefined>(`/experiment_saved_metrics/${id}`, { project, body: {}, method: "DELETE" });

/** The project's holdouts, in the order made. */
export const listHoldouts = async (project: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof HoldoutList>>("/experiment_holdouts?limit=1000", {
			project,
			signal,
		})
	).experiment_holdouts as Holdout[];

/** Makes a holdout: 201. */
export const createHoldout = (project: string, made: HoldoutInput) =>
	call<Holdout>("/experiment_holdouts", { project, body: made });

/** Changes a holdout: every rule naming it holds out its new share. */
export const changeHoldout = (project: string, id: number, change: Partial<HoldoutInput>) =>
	call<Holdout>(`/experiment_holdouts/${id}`, { project, body: change, method: "PATCH" });

/** Deletes a holdout: every rule naming it holds no one out. */
export const deleteHoldout = (project: string, id: number) =>
	call<undefined>(`/experiment_holdouts/${id}`, { project, body: {}, method: "DELETE" });

export type ProxySecret = v.InferOutput<typeof Token>;
export type IssuedProxySecret = v.InferOutput<typeof IssuedToken>;

/**
 * The project's proxy secrets (API.md §8), oldest first: null where the
 * person may not manage them (403), or the host lets the app manage none
 * (404, or 401 where it signs no one in for it), so the screen says how to
 * issue one with the API instead.
 */
export async function listProxySecrets(project: string, signal?: AbortSignal) {
	try {
		const { tokens } = await call<v.InferOutput<typeof TokenList>>("/tokens", { project, signal });
		return tokens.filter((token) => token.scopes.includes("capture:proxy"));
	} catch (error) {
		if (error instanceof ApiError && [401, 403, 404, 405].includes(error.status)) return null;
		throw error;
	}
}

/** A new proxy secret for the project, by its label: shown once, in `token`. */
export const issueProxySecret = (project: string, label: string, expires_at?: string) =>
	call<IssuedProxySecret>("/tokens", { project, body: { label, expires_at } });

/** Revokes one of the project's proxy secrets, by its id. */
export const revokeProxySecret = (project: string, id: string) =>
	call<undefined>(`/tokens/${encodeURIComponent(id)}`, { project, method: "DELETE" });

export type SearchConnection = v.InferOutput<typeof SearchConsoleSchemas.SearchConsoleConnection>;
export type SearchConnections = v.InferOutput<typeof SearchConsoleSchemas.SearchConsoleConnections>;
export type SearchConnected = v.InferOutput<typeof SearchConsoleSchemas.SearchConsoleConnected>;
export type SearchConnect = v.InferInput<typeof SearchConsoleSchemas.ConnectSearchConsole>;
export type SearchChange = v.InferInput<typeof SearchConsoleSchemas.ChangeSearchConsole>;
export type SearchRunStarted = v.InferOutput<typeof SearchConsoleSchemas.SearchConsoleRunStarted>;
export type AdAccountObject = v.InferOutput<typeof AdAccount>;

/** A list the deployment keeps none of (404, 501), or the person may not read (403): null. */
async function unlessMissing<T>(asked: Promise<T>): Promise<T | null> {
	try {
		return await asked;
	} catch (error) {
		if (error instanceof ApiError && [403, 404, 501].includes(error.status)) return null;
		throw error;
	}
}

/** The project's Search Console properties (API.md §5.72); null where the deployment keeps none. */
export const listSearchConnections = (project: string, signal?: AbortSignal) =>
	unlessMissing(call<SearchConnections>("/search_console", { project, signal }));

/** Connects a property with a service account's key: tested, sealed, never said back. */
export const connectSearchConsole = (project: string, connect: SearchConnect) =>
	call<SearchConnected>("/search_console", { project, body: connect });

/** Changes a connection's search types, pauses it, or gives it a new key. */
export const changeSearchConsole = (project: string, connection: string, change: SearchChange) =>
	call<SearchConnected>(`/search_console/${encodeURIComponent(connection)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Tests a connection again: its setup problem set or cleared. */
export const testSearchConsole = (project: string, connection: string) =>
	call<SearchConnected>(`/search_console/${encodeURIComponent(connection)}/test`, {
		project,
		body: {},
	});

/** Reads a connection now: four by hand a day. */
export const syncSearchConsole = (project: string, connection: string) =>
	call<SearchRunStarted>(`/search_console/${encodeURIComponent(connection)}/sync`, {
		project,
		body: {},
	});

/** Disconnects a property: read no more, its tables' rows kept. */
export const removeSearchConsole = (project: string, connection: string) =>
	call<SearchConnected>(`/search_console/${encodeURIComponent(connection)}`, {
		project,
		method: "DELETE",
	});

export type BingConnection = v.InferOutput<typeof BingSchemas.BingWebmasterConnection>;
export type BingConnections = v.InferOutput<typeof BingSchemas.BingWebmasterConnections>;
export type BingConnected = v.InferOutput<typeof BingSchemas.BingWebmasterConnected>;
export type BingConnect = v.InferInput<typeof BingSchemas.ConnectBingWebmaster>;
export type BingChange = v.InferInput<typeof BingSchemas.ChangeBingWebmaster>;
export type BingRunStarted = v.InferOutput<typeof BingSchemas.BingWebmasterRunStarted>;

/** The project's Bing Webmaster Tools keys (API.md §5.72); null where the deployment keeps none. */
export const listBingConnections = (project: string, signal?: AbortSignal) =>
	unlessMissing(call<BingConnections>("/bing_webmaster", { project, signal }));

/** Connects a Bing Webmaster Tools key: tested, sealed, never said back. */
export const connectBingWebmaster = (project: string, connect: BingConnect) =>
	call<BingConnected>("/bing_webmaster", { project, body: connect });

/** Changes a key's sites, pauses it, or gives it a new key. */
export const changeBingWebmaster = (project: string, bing: string, change: BingChange) =>
	call<BingConnected>(`/bing_webmaster/${encodeURIComponent(bing)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** Tests a key again: its setup problem set or cleared. */
export const testBingWebmaster = (project: string, bing: string) =>
	call<BingConnected>(`/bing_webmaster/${encodeURIComponent(bing)}/test`, {
		project,
		body: {},
	});

/** Reads a key's sites now: four by hand a day. */
export const syncBingWebmaster = (project: string, bing: string) =>
	call<BingRunStarted>(`/bing_webmaster/${encodeURIComponent(bing)}/sync`, {
		project,
		body: {},
	});

/** Disconnects a key: read no more, its tables' rows kept. */
export const removeBingWebmaster = (project: string, bing: string) =>
	call<BingConnected>(`/bing_webmaster/${encodeURIComponent(bing)}`, {
		project,
		method: "DELETE",
	});

export type AiVisibilityState = v.InferOutput<typeof AiVisibilitySchemas.AiVisibilityStatus>;
export type AiProviderKey = v.InferOutput<typeof AiVisibilitySchemas.AiVisibilityProvider>;
export type AiEngineConnect = v.InferInput<typeof AiVisibilitySchemas.ConnectAiEngine>;
export type AiEngineChange = v.InferInput<typeof AiVisibilitySchemas.ChangeAiEngine>;
export type AiPrompts = v.InferOutput<typeof AiVisibilitySchemas.AiVisibilityPrompts>;
export type AiPromptOne = v.InferOutput<typeof AiVisibilitySchemas.AiVisibilityPrompt>;
export type AiRunStarted = v.InferOutput<typeof AiVisibilitySchemas.AiVisibilityRunStarted>;
export type AiProviderId = AiVisibilityState["providers"][number]["provider"];

/** The project's AI visibility (API.md §5.72): its engines, settings and runs; null where the deployment runs none. */
export const aiVisibilityState = (project: string, signal?: AbortSignal) =>
	unlessMissing(call<AiVisibilityState>("/ai_visibility", { project, signal }));

/** A provider's key given: sealed on the deployment, never said back. */
export const connectAiEngine = (
	project: string,
	provider: AiProviderId,
	connect: AiEngineConnect,
) => call<AiProviderKey>(`/ai_visibility/engines/${provider}`, { project, body: connect });

/** A provider's engines, model or pause changed, or a new key given. */
export const changeAiEngine = (project: string, provider: AiProviderId, change: AiEngineChange) =>
	call<AiProviderKey>(`/ai_visibility/engines/${provider}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** A provider's key removed: its engines asked no more. */
export const removeAiEngine = (project: string, provider: AiProviderId) =>
	call<AiProviderKey>(`/ai_visibility/engines/${provider}`, { project, method: "DELETE" });

/** AI visibility's checks run now, within the day's cap. */
export const runAiVisibility = (project: string) =>
	call<AiRunStarted>("/ai_visibility/run", { project, body: {} });

/** AI visibility's prompts, the archived too where asked; null where the deployment keeps none. */
export const listAiPrompts = (project: string, archived: boolean, signal?: AbortSignal) =>
	unlessMissing(
		call<AiPrompts>(`/ai_visibility/prompts?archived=${archived}`, {
			project,
			signal,
		}),
	);

/** A prompt added, within the project's cap. */
export const addAiPrompt = (project: string, text: string) =>
	call<AiPromptOne>("/ai_visibility/prompts", { project, body: { text } });

/** A prompt archived, or brought back within the cap. */
export const archiveAiPrompt = (project: string, prompt: string, archived: boolean) =>
	call<AiPromptOne>(`/ai_visibility/prompts/${encodeURIComponent(prompt)}`, {
		project,
		body: { archived },
		method: "PATCH",
	});

/** AI visibility's settings: the day's cap, the prompts active at most, brand and market. */
export const changeAiVisibilitySettings = (
	project: string,
	change: Partial<
		Record<
			| "ai_visibility_prompts"
			| "ai_visibility_daily_usd"
			| "ai_visibility_brand"
			| "ai_visibility_country"
			| "ai_visibility_language",
			string | number | null
		>
	>,
) => call<Settings>("/project/settings", { project, body: change, method: "PATCH" });

export type IndexNow = v.InferOutput<typeof IndexNowSchemas.IndexNowAnswer>;
export type IndexNowPost = v.InferOutput<typeof IndexNowSchemas.IndexNowPost>;

/** The project's IndexNow (API.md §5.72): its key files and the site audit's posts; null where the deployment answers none. */
export const indexNowState = (project: string, signal?: AbortSignal) =>
	unlessMissing(call<IndexNow>("/indexnow", { project, signal }));

/** IndexNow turned on or off: its key made the first time, and kept. */
export const changeIndexNow = (project: string, indexnow: boolean) =>
	call<Settings>("/project/settings", { project, body: { indexnow }, method: "PATCH" });

/** The project's ad accounts (API.md §5.64), listed only; null where the deployment keeps none. */
export const listAdAccounts = async (project: string, signal?: AbortSignal) =>
	(await unlessMissing(call<{ results: AdAccountObject[] }>("/ad_accounts", { project, signal })))
		?.results ?? null;

/**
 * Whether the person signed in can't sign in again yet: no Access, passkey
 * or password, as an owner signed in once by their link. Asked of the deployment's auth Worker, where it names the
 * account page; never where there is none.
 */
export async function noWayIn(signal?: AbortSignal): Promise<boolean> {
	if (!ACCOUNT) return false;
	const response = await fetch("/api/auth/ways-in", { credentials: "same-origin", signal });
	if (!response.ok) return false;
	return ((await response.json()) as { none?: boolean }).none === true;
}

/**
 * How many agents the person signed in has let act for them, by an MCP
 * client's sign-in and consent: null where the host signs no one in, as only
 * the deployment's auth Worker can say.
 */
export async function agentsConnected(signal?: AbortSignal): Promise<number | null> {
	if (!ACCOUNT) return null;
	const response = await fetch("/api/auth/agents", { credentials: "same-origin", signal });
	if (!response.ok) return null;
	return ((await response.json()) as { connected?: number }).connected ?? null;
}

/** An annotation as a chart marks it: when, and what it says. */
export interface Note {
	at: string;
	text: string;
}

/**
 * The project's annotations a chart of the whole project draws (§5.30):
 * dated, not hidden, scoped to the project or the organization, from
 * `from`. None where the person may not read them.
 */
export async function projectNotes(project: string, from: string, signal?: AbortSignal) {
	const params = new URLSearchParams({
		date_from: from,
		hidden_in_user_interface: "false",
		limit: "200",
	});
	try {
		const { annotations } = await call<{
			annotations: {
				date_marker: string | null;
				content: string | null;
				emoji?: string | null;
				scope: string;
			}[];
		}>(`/annotations?${params}`, { project, signal });
		return annotations.flatMap((one): Note[] =>
			one.date_marker && (one.scope === "project" || one.scope === "organization")
				? [{ at: one.date_marker, text: [one.emoji, one.content].filter(Boolean).join(" ") }]
				: [],
		);
	} catch {
		return [];
	}
}

/** The project's limits and what it has spent against them, as its ingest counts them, asked afresh. */
export const usage = async (project: string, signal?: AbortSignal) =>
	(await call<Discovery>("?refresh=true", { project, signal })).ingest ?? null;

/** The events the project has stored today, as its ingest counts them, asked afresh. */
export const eventsToday = async (project: string, signal?: AbortSignal) =>
	(await call<Discovery>("?refresh=true", { project, signal })).ingest?.events_today ?? 0;

export type BotAudit = v.InferOutput<typeof Bots>;

/**
 * What capture left out, marked or refused as bots' from a UTC day to
 * today (API.md §4.9), by bot and by network: null where the deployment
 * keeps no audit (404 `not_configured`), or answers an older one, without
 * its bots and networks.
 */
export async function botAudit(project: string, from: string, signal?: AbortSignal) {
	try {
		const audit = await call<BotAudit>(`/bots?${new URLSearchParams({ date_from: from })}`, {
			project,
			signal,
		});
		return Array.isArray(audit.bots) && Array.isArray(audit.networks) ? audit : null;
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return null;
		throw error;
	}
}

/** A finding of the week's digest, as the overview shows it (API.md §5.58). */
export interface Finding {
	id: string;
	type: string;
	direction: "up" | "down";
	sentence: string;
	next: { tool: string; args: Record<string, unknown> };
}

/** The week's findings digest: its state, prose and five findings at most. */
export interface FindingsDigest {
	id: string;
	status: "notable" | "nothing_notable" | "not_enough_history" | "not_read";
	window: { from: string; to: string };
	findings: Finding[];
	more: number;
	prose: { by: "model" | "template"; text: string };
}

/**
 * The latest findings digest (API.md §5.58): null where none is kept yet,
 * or the deployment keeps none (404, 501).
 */
export async function latestFindings(project: string, signal?: AbortSignal) {
	try {
		const answer = await call<{ digests: FindingsDigest[] }>("/findings", { project, signal });
		return answer.digests[0] ?? null;
	} catch (error) {
		if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return null;
		throw error;
	}
}

export type PersonObject = v.InferOutput<typeof Person>["person"];

/** One person, by their id (API.md §7.2): one merged away is who they were merged into. */
export const getPerson = async (project: string, person: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof Person>>(`/persons/${encodeURIComponent(person)}`, {
			project,
			signal,
		})
	).person;

/** The person a distinct id belongs to now (API.md §7.1): null where it has none. */
export async function personByDistinctId(
	project: string,
	distinctId: string,
	signal?: AbortSignal,
): Promise<PersonObject | null> {
	try {
		return (
			await call<v.InferOutput<typeof Person>>(
				`/persons?${new URLSearchParams({ distinct_id: distinctId })}`,
				{ project, signal },
			)
		).person;
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return null;
		throw error;
	}
}

export type Erased = v.InferOutput<typeof Erasure>;

/** Erases a person, by any distinct id of theirs (API.md §7.4): never undone. */
export const erasePerson = (project: string, distinct_id: string) =>
	call<Erased>("/persons/erase", { project, body: { distinct_id } });

export type CohortObject = v.InferOutput<typeof Cohort>;
export type CohortInput = v.InferInput<typeof CohortRequest>;
export type CohortEdit = v.InferInput<typeof CohortChange>;
export type MembersChanged = v.InferOutput<typeof CohortPersonsChange>;

/** The project's cohorts (FLAGS.md §5). */
export const listCohorts = async (project: string, signal?: AbortSignal) =>
	(await call<v.InferOutput<typeof CohortList>>("/cohorts", { project, signal })).cohorts;

/** One cohort, by its id. */
export const getCohort = (project: string, cohort: number, signal?: AbortSignal) =>
	call<CohortObject>(`/cohorts/${cohort}`, { project, signal });

/** A page of a static cohort's people, by person id, as added. */
export const cohortMembers = (
	project: string,
	cohort: number,
	cursor?: string,
	signal?: AbortSignal,
) =>
	call<v.InferOutput<typeof CohortPersons>>(
		`/cohorts/${cohort}/persons?${new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) })}`,
		{ project, signal },
	);

/** Makes a cohort, dynamic or static. */
export const createCohort = (project: string, made: CohortInput) =>
	call<CohortObject>("/cohorts", { project, body: made });

/** Changes a cohort's name, description or conditions: the project's policy may hold it. */
export const changeCohort = (project: string, cohort: number, change: CohortEdit) =>
	call<Changed<CohortObject>>(`/cohorts/${cohort}`, { project, body: change, method: "PATCH" });

/** Deletes a cohort: refused while a flag or another cohort names it. A change sends JSON. */
export const deleteCohort = (project: string, cohort: number) =>
	call<undefined>(`/cohorts/${cohort}`, { project, body: {}, method: "DELETE" });

/** People added to a static cohort by person id or distinct id, 100 at most. */
export const addMembers = (
	project: string,
	cohort: number,
	who: { person_ids?: string[]; distinct_ids?: string[] },
) => call<MembersChanged>(`/cohorts/${cohort}/persons`, { project, body: who });

/** People taken out of a static cohort, likewise. */
export const removeMembers = (
	project: string,
	cohort: number,
	who: { person_ids?: string[]; distinct_ids?: string[] },
) => call<MembersChanged>(`/cohorts/${cohort}/persons/remove`, { project, body: who });
export type SqlQuestion = v.InferInput<typeof Sql>;
export type SqlAnswered = v.InferOutput<typeof SqlAnswer>;

/**
 * A query in the project's SQL (API.md §6): its rows, what it read, and,
 * where it stopped part way, `error` in place of `meta`.
 */
export const runSql = (project: string, question: SqlQuestion, signal?: AbortSignal) =>
	call<SqlAnswered>("/sql", { project, body: question, signal });

export type Property = v.InferOutput<typeof PropertyList>["properties"][number];

/**
 * The project's properties, as pickers list them (API.md §4.3): an event's
 * seen in the last week, or a person's, the team's verified and the
 * commonest first.
 */
export const listProperties = async (
	project: string,
	type: "event" | "person",
	signal?: AbortSignal,
) =>
	(
		await call<v.InferOutput<typeof PropertyList>>(
			`/properties?${new URLSearchParams({ type, limit: "500", exclude_hidden: "true" })}`,
			{ project, signal },
		)
	).properties;

export type SavedInsight = v.InferOutput<typeof Insight>;
export type InsightAnswered = v.InferOutput<typeof InsightAnswer>;
export type SavedDashboard = v.InferOutput<typeof Dashboard>;
export type DashboardSummary = v.InferOutput<typeof DashboardList>["dashboards"][number];

/** What an insight saves (API.md §5.28): a question of an insight's kind, or SQL. */
export type InsightQuestion =
	| Question<"trend">
	| Question<"funnel">
	| Question<"retention">
	| Question<"paths">
	| (Omit<SqlQuestion, "limit" | "dry_run" | "max_bytes" | "materialized"> & { kind: "sql" });

/** How the app draws an insight, kept with it: PostHog's display name, so other clients agree. */
export interface InsightDisplay {
	chart?: string;
}

export interface InsightFields {
	name?: string | null;
	description?: string | null;
	question?: InsightQuestion;
	display?: InsightDisplay | null;
}

/** The project's saved insights, the newest change first; by `search`, the best match first. */
export const listInsights = async (project: string, search: string, signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof InsightList>>(
			`/insights?${new URLSearchParams({ limit: "200", ...(search ? { search } : {}) })}`,
			{ project, signal },
		)
	).insights;

/** One saved insight: its question as saved, and the dashboards it is on. */
export const getInsight = (project: string, id: number, signal?: AbortSignal) =>
	call<SavedInsight>(`/insights/${id}`, { project, signal });

/**
 * A saved insight's answer (API.md §5.28): on a dashboard, its filters laid
 * over the question, and `over` merged over those for this view alone
 * (`filters_override`), nothing saved.
 */
export const insightAnswer = (
	project: string,
	id: number,
	dashboard?: number,
	signal?: AbortSignal,
	over?: Record<string, unknown>,
) =>
	call<InsightAnswered>(
		`/insights/${id}/answer?${new URLSearchParams({
			...(dashboard === undefined ? {} : { dashboard: String(dashboard) }),
			...(over === undefined ? {} : { filters_override: JSON.stringify(over) }),
		})}`,
		{ project, signal },
	);

/** Saves a question as an insight. */
export const createInsight = (
	project: string,
	insight: InsightFields & { question: InsightQuestion },
) => call<Changed<SavedInsight>>("/insights", { project, body: insight });

/** Changes a saved insight: its name, its question, or `deleted`. */
export const changeInsight = (
	project: string,
	id: number,
	change: InsightFields & { deleted?: boolean },
) => call<Changed<SavedInsight>>(`/insights/${id}`, { project, body: change, method: "PATCH" });

/** The project's dashboards, pinned first, then by name. */
export const listDashboards = async (project: string, signal?: AbortSignal) =>
	(await call<v.InferOutput<typeof DashboardList>>("/dashboards?limit=200", { project, signal }))
		.dashboards;

/** One dashboard and its tiles, in reading order. */
export const getDashboard = (project: string, id: number, signal?: AbortSignal) =>
	call<SavedDashboard>(`/dashboards/${id}`, { project, signal });

/** Makes a dashboard, or a copy of one (`use_dashboard`), with copies of its insights (`duplicate_tiles`). */
export const createDashboard = (
	project: string,
	dashboard: {
		name: string;
		description?: string;
		use_dashboard?: number;
		duplicate_tiles?: boolean;
	},
) => call<Changed<SavedDashboard>>("/dashboards", { project, body: dashboard });

/** A tile's box on the dashboard's 12-column grid. */
export interface TileBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * Renames or describes a dashboard, replaces its filters, sets its tiles'
 * boxes (`tiles`, each merged over the tile's own layouts) or a tile's own
 * filters (`filters_overrides`, replaced; `null` clears them), or deletes it
 * (`deleted`), its insights kept.
 */
export const changeDashboard = (
	project: string,
	id: number,
	change: {
		name?: string;
		description?: string;
		deleted?: boolean;
		filters?: Record<string, unknown>;
		tiles?: {
			id: number;
			layouts?: { sm: TileBox };
			filters_overrides?: Record<string, unknown> | null;
		}[];
	},
) => call<Changed<SavedDashboard>>(`/dashboards/${id}`, { project, body: change, method: "PATCH" });

/** Puts a saved insight on a dashboard, as a tile below the rest. */
export const addInsightTile = (project: string, id: number, insight: number) =>
	call<Changed<unknown>>(`/dashboards/${id}/create_insight_tile`, { project, body: { insight } });

/** Takes a tile off a dashboard: its insight is kept. */
export const removeTile = (project: string, id: number, tile: number) =>
	call<Changed<undefined>>(`/dashboards/${id}/delete_tile`, { project, body: { tile_id: tile } });

export type PrincipalLabel = v.InferOutput<typeof PrincipalList>["principals"][number];

/**
 * Who each id is (API.md §5.51): the label it wrote here with, in the order
 * asked; an id nobody wrote with answers as itself, `known: false`.
 */
export const listPrincipals = async (project: string, ids: string[], signal?: AbortSignal) =>
	(
		await call<v.InferOutput<typeof PrincipalList>>(
			`/principals?ids=${encodeURIComponent(ids.join(","))}`,
			{ project, signal },
		)
	).principals;

/** Puts a text, in markdown, on a dashboard as a tile at `box`. */
export const addTextTile = (project: string, id: number, body: string, box: TileBox) =>
	call<Changed<unknown>>(`/dashboards/${id}/create_text_tile`, {
		project,
		body: { body, layouts: { sm: box } },
	});

/** Changes a text tile's words. */
export const changeTextTile = (project: string, id: number, tile: number, body: string) =>
	call<Changed<unknown>>(`/dashboards/${id}/update_text_tile`, {
		project,
		body: { tile_id: tile, body },
	});

// ---------------------------------------------------------------------------
// A variant as its visitors saw it (API.md §5.18).

/** A variant's recordings, as `GET /v0/experiments/{id}/replays` answers them. */
export type VariantReplays = v.InferOutput<
	typeof import("@plovent/api/schema").ExperimentReplaysAnswer
>;
/** A variant's heatmap, per 1,000 of its exposed sessions, as `…/heatmap` answers it. */
export type VariantHeatmap = v.InferOutput<
	typeof import("@plovent/api/schema").ExperimentHeatmapAnswer
>;
/** Which of a variant's recordings: whose person converted, or not, or with an error or a rage click. */
export type ReplayFilter = "converted" | "not_converted" | "error" | "rageclick";
/** What a heatmap counts. */
export type HeatmapType = "click" | "rageclick" | "deadclick" | "mousemove";

/** A query of the fields given, those left out unsaid. */
const queryOf = (fields: Record<string, string | number | undefined>) =>
	new URLSearchParams(
		Object.entries(fields).flatMap(([name, value]) =>
			value === undefined || value === "" ? [] : [[name, String(value)]],
		),
	).toString();

/**
 * A variant's recordings, newest first, each from its person's first
 * exposure, said converted by the experiment's first primary metric.
 */
export const variantReplays = (
	project: string,
	id: number,
	asked: { variant: string; filter?: ReplayFilter; limit?: number },
	signal?: AbortSignal,
) =>
	call<{ experiment: { id: number }; answer: VariantReplays }>(
		`/experiments/${id}/replays?${queryOf(asked)}`,
		{ project, signal },
	);

/**
 * A variant's heatmap of a page, its places counted and per 1,000 of its
 * exposed sessions, and the recording to lay it over.
 */
export const variantHeatmap = (
	project: string,
	id: number,
	asked: {
		variant: string;
		url_exact?: string;
		type?: HeatmapType;
		viewport_width_min?: number;
		viewport_width_max?: number;
	},
	signal?: AbortSignal,
) =>
	call<{ experiment: { id: number }; answer: VariantHeatmap }>(
		`/experiments/${id}/heatmap?${queryOf(asked)}`,
		{ project, signal },
	);

/** A block of a form's layout: a question, or words between them (API.md §5.65). */
export type { FormBlock, FormLayout } from "@plovent/schema/forms";

/** A form, as `GET /v0/forms` lists it (API.md §5.65). */
export interface FormSummary {
	id: string;
	name: string;
	enabled: boolean;
	action: string;
	turnstile: "auto" | "required" | "off";
	turnstile_seen_at?: string | null;
	agents: "any" | "signed" | "off";
	retention_days: number;
	/** With no redirect, a built form shows a confirmation and a hand-written one returns to its page. */
	redirect: string | null;
	success_message?: string | null;
	/** The fields kept; null for every one. */
	fields: string[] | null;
	/** What the Forms page built; null for a form whose page is written by hand. */
	layout: FormLayout | null;
	submissions?: { inbox: number; spam: number; agent: number };
}

/** What a form is made or changed with on the Forms page. */
export type FormInput = Pick<
	FormSummary,
	| "name"
	| "fields"
	| "layout"
	| "redirect"
	| "success_message"
	| "retention_days"
	| "agents"
	| "turnstile"
>;

/** Makes a form, posted to `/_p/f/<id>` on the site. */
export const createForm = (project: string, made: FormInput & { id: string }) =>
	call<FormSummary>("/forms", { project, body: made });

/** Changes a form, or turns it on or off. */
export const changeForm = (
	project: string,
	form: string,
	change: Partial<FormInput> & { enabled?: boolean },
) =>
	call<FormSummary>(`/forms/${encodeURIComponent(form)}`, {
		project,
		body: change,
		method: "PATCH",
	});

/** A submission, its values opened (API.md §5.65). */
export interface FormSubmissionRow {
	id: string;
	form: string;
	submitted_at: string;
	spam: "honeypot" | "turnstile" | "content" | null;
	agent: boolean;
	fields: string[];
	values: Record<string, string | string[]> | null;
}

/** The project's forms; null where the deployment keeps none (no FORMS object). */
export async function listForms(project: string, signal?: AbortSignal) {
	try {
		return await call<{ results: FormSummary[]; encryption: boolean }>("/forms", {
			project,
			signal,
		});
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return null;
		throw error;
	}
}

/**
 * What people wrote, newest first: the inbox or the spam. Null where the
 * person's role does not read it (`form_submission:read`), which the page says.
 */
export async function listFormSubmissions(
	project: string,
	view: "inbox" | "spam",
	signal?: AbortSignal,
) {
	try {
		return await call<{ results: FormSubmissionRow[]; next: string | null }>(
			`/forms/submissions?view=${view}&limit=100`,
			{ project, signal },
		);
	} catch (error) {
		if (error instanceof ApiError && error.status === 403) return null;
		throw error;
	}
}

// --- The props editor (API.md §5.67) ---------------------------------------------

/** One field of a slot's form, as `GET /v0/slots/{key}/form` draws it from the slot's schema. */
export interface SlotField {
	name: string;
	path: string;
	label: string;
	kind:
		| "text"
		| "textarea"
		| "number"
		| "integer"
		| "boolean"
		| "enum"
		| "token"
		| "image"
		| "url"
		| "list"
		| "group"
		| "unsupported";
	required: boolean;
	locked: boolean;
	nullable: boolean;
	description: string | null;
	default?: unknown;
	max_length?: number;
	min_length?: number;
	minimum?: number;
	maximum?: number;
	options?: Array<{ value: string | number | boolean | null; label: string }>;
	token_type?: string;
	generated_allowed?: boolean;
	item?: SlotField;
	min_items?: number;
	max_items?: number;
	fields?: SlotField[];
	why?: string;
}

/** A variant of a slot's experiment, as the editor shows it. */
export interface SlotDraftVariant {
	key: string;
	control: boolean;
	props: Record<string, unknown> | null;
	checks: {
		id: string;
		status: "pass" | "warn" | "pending" | "fail" | null;
		current: boolean;
		by: string | null;
		at: string | null;
	} | null;
}

/** A slot's experiment not ended, its variants, and the change requests waiting on it. */
export interface SlotDraftExperiment {
	id: number;
	name: string;
	status: string;
	flag: string;
	variants: SlotDraftVariant[];
	requests: Array<{
		id: number;
		status: string;
		at: string;
		asked_by: string;
		approve_url: string | null;
	}>;
}

/** A slot's props as a form, its draft, and what waits on it. */
export interface SlotFormAnswer {
	slot: string;
	version: number;
	schema_hash: string;
	fields: SlotField[];
	locked: string[];
	routes: string[];
	brand: { hash: string; enums: Record<string, string[]> } | null;
	experiment: SlotDraftExperiment | null;
	requests_open: number;
	/** Whether the deployment opens editor sessions. */
	editor: boolean;
}

/** A request to the developer's agent. */
export interface SlotRequestRow {
	id: string;
	slot: string;
	page: string | null;
	variant: string | null;
	note: string;
	status: "open" | "claimed" | "done" | "declined";
	asked_by: { id: string; label: string };
	asked_at: string;
	claimed_by: { id: string; label: string } | null;
	claim_until: string | null;
	link: string | null;
	answer: string | null;
	finished_at: string | null;
}

/** A draft saved: its variant, its checks, and a preview link. */
export interface SlotDraftSaved {
	variant: string;
	checks: {
		status: string;
		checks: Array<{ id: string; name: string; status: string; detail: string }>;
	};
	preview_url: string | null;
	next: string;
}

/** The deployed catalogue's slots and the routes each renders on. */
export const listSlotCatalogue = (project: string, signal?: AbortSignal) =>
	call<{
		catalogue: { id: number; uploaded_at: string } | null;
		slots: Array<{ key: string; routes: string[]; version: number; live_variants: number }>;
		routes: Record<string, string[]>;
	}>("/slots", { project, signal });

/** Each slot's experiment not ended, with its variants' checks and the requests waiting on it. */
export const listSlotDrafts = (project: string, signal?: AbortSignal) =>
	call<{
		results: Array<{ slot: string; experiment: SlotDraftExperiment }>;
		routes: Record<string, string[]>;
		hosts: string[];
	}>("/slots/drafts", {
		project,
		signal,
	});

/** A slot's props as a form. */
export const getSlotForm = (project: string, key: string, signal?: AbortSignal) =>
	call<SlotFormAnswer>(`/slots/${encodeURIComponent(key)}/form`, { project, signal });

/** An editor's session on the site's page, for the frame: the page's URL with its token. */
export const openEditSession = (
	project: string,
	body: { url: string; slot?: string; variant?: string },
) =>
	call<{
		url: string;
		editor_origin: string;
		flag: string | null;
		variant: string | null;
		expires_at: string;
	}>("/slots/edit_sessions", { project, body });

/** A person's edit saved as the slot's draft. */
export const saveSlotDraft = (
	project: string,
	key: string,
	body: { props: Record<string, unknown>; variant?: string; page?: string; note?: string },
) => call<SlotDraftSaved>(`/slots/${encodeURIComponent(key)}/drafts`, { project, body });

/** The slot's draft asked of a person to launch: a change request. */
export const submitSlotDraft = (
	project: string,
	key: string,
	body: { note?: string; acknowledge_unrendered?: boolean },
) =>
	call<{ request: { id: number; approve_url: string | null } }>(
		`/slots/${encodeURIComponent(key)}/drafts/submit`,
		{ project, body },
	);

/** An image uploaded for a slot's image prop, its alt text required. */
export const putSlotDraftAsset = (
	project: string,
	body: { data: string; alt: string; source: "uploaded" },
) =>
	call<{ id: string; w: number; h: number; alt: string }>("/slots/drafts/assets", {
		project,
		body,
	});

/** A request to the developer's agent, kept until one claims it. */
export const askSlotAgent = (
	project: string,
	body: {
		slot: string;
		note: string;
		page?: string;
		variant?: string;
		props?: Record<string, unknown>;
	},
) => call<SlotRequestRow>("/slots/requests", { project, body });

/** The requests to the developer's agent, newest first. */
export const listSlotRequests = (project: string, signal?: AbortSignal) =>
	call<{ results: SlotRequestRow[]; open: number }>("/slots/requests", { project, signal });

// --- Landing pages made without a merge (API.md §5.68) -----------------------------

/** A landing page's section: a slot of the landing route, and its props. */
export interface PageSection {
	slot: string;
	props: Record<string, unknown>;
}

/** What a version of a page says. */
export interface PageContent {
	title: string;
	description: string;
	canonical: string | null;
	indexable: boolean;
	sections: PageSection[];
}

/** A check a version was saved with. */
export interface PageCheck {
	id: string;
	name: string;
	status: "pass" | "warn" | "fail";
	detail: string;
	section?: number;
}

/** A version of a page. */
export interface PageVersionRow {
	version: number;
	hash: string;
	content: PageContent;
	at: string;
	by: { id: string; label: string };
	note: string | null;
	checks: PageCheck[];
	worst: "pass" | "warn" | "fail";
	from: number | null;
}

/** A landing page, and the version asked for where it was. */
export interface PageRow {
	id: string;
	slug: string;
	path: string | null;
	status: "draft" | "submitted" | "live" | "changed" | "unpublished";
	latest: number;
	live: number | null;
	live_indexable: boolean;
	created_at: string;
	created_by: { id: string; label: string };
	updated_at: string;
	updated_by: { id: string; label: string };
	published_at: string | null;
	published_by: { id: string; label: string } | null;
	request: { id: number; version: number; approve_url: string | null } | null;
	version?: PageVersionRow;
	next?: string;
}

/** The landing route the deployed catalogue has, where it has one. */
export interface PageLanding {
	routes: string[];
	prefix: string | null;
	sections: string[];
}

/** The project's landing pages, the landing route, and each route's slots, traffic and experiments. */
export const listPages = (project: string, signal?: AbortSignal) =>
	call<{
		results: PageRow[];
		landing: PageLanding;
		routes: Array<{
			route: string;
			slots: string[];
			pageviews: number | null;
			experiments: Array<{ slot: string; id: number; name: string; status: string }>;
		}>;
		hosts: string[];
	}>("/pages", { project, signal });

/** The landing route's section slots, each as a form. */
export const listPageSections = (project: string, signal?: AbortSignal) =>
	call<{
		landing: { routes: string[]; prefix: string | null };
		sections: Array<{
			slot: string;
			version: number;
			schema: Record<string, unknown>;
			locked: string[];
			fields: SlotField[];
		}>;
		brand: { hash: string; enums: Record<string, string[]> } | null;
	}>("/pages/sections", { project, signal });

/** A landing page, and one of its versions: the newest unless asked. */
export const getPage = (project: string, page: string, signal?: AbortSignal) =>
	call<PageRow>(`/pages/${encodeURIComponent(page)}`, { project, signal });

/** A landing page's versions, newest first. */
export const listPageVersions = (project: string, page: string, signal?: AbortSignal) =>
	call<{ results: PageVersionRow[] }>(`/pages/${encodeURIComponent(page)}/versions`, {
		project,
		signal,
	});

/** A landing page made, at version 1. */
export const createPage = (
	project: string,
	body: {
		slug: string;
		title: string;
		description?: string;
		canonical?: string | null;
		indexable?: boolean;
		sections: PageSection[];
		note?: string;
	},
) => call<PageRow>("/pages", { project, body });

/** A landing page's new version, over the version read, or from an older one. */
export const savePage = (
	project: string,
	page: string,
	body: {
		expected_version: number;
		from?: number;
		title?: string;
		description?: string;
		canonical?: string | null;
		indexable?: boolean;
		sections?: PageSection[];
		note?: string;
	},
) => call<PageRow>(`/pages/${encodeURIComponent(page)}/versions`, { project, body });

/** A version asked of a person to go live: a change request. */
export const submitPage = (
	project: string,
	page: string,
	body: { version?: number; note?: string },
) =>
	call<{ request: { id: number; approve_url: string | null } }>(
		`/pages/${encodeURIComponent(page)}/submit`,
		{ project, body },
	);

/** A preview link of a version, on the site's own landing route. */
export const previewPage = (
	project: string,
	page: string,
	body: { version?: number; origin?: string; expires_in?: number },
) =>
	call<{ url: string; version: number; hash: string; expires_at: string }>(
		`/pages/${encodeURIComponent(page)}/preview`,
		{ project, body },
	);

/** A landing page taken down, by an editor. */
export const unpublishPage = (project: string, page: string) =>
	call<PageRow>(`/pages/${encodeURIComponent(page)}/unpublish`, { project, body: {} });

/** Dashboard product collections. Keep the paths literal so app-calls.test.ts checks each proxy rule. */
export type ProductRow = Record<string, unknown>;
type Collection<K extends string> = Record<K, ProductRow[]> & {
	has_more?: boolean;
	next_cursor?: string | null;
};
type ProductBody = Record<string, unknown>;
type ProductPage = string | number;
function pageSuffix(page: ProductPage) {
	return typeof page === "string"
		? "?cursor=" + encodeURIComponent(page)
		: page
			? "?offset=" + page
			: "";
}
export const productLists = {
	surveys: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"surveys">>("/surveys" + pageSuffix(page), { project, signal }),
	early_access_features: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"early_access_features">>("/early_access_features" + pageSuffix(page), {
			project,
			signal,
		}),
	notebooks: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"notebooks">>("/notebooks" + pageSuffix(page), { project, signal }),
	prompts: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"prompts">>("/prompts" + pageSuffix(page), { project, signal }),
	evaluations: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"evaluations">>("/evaluations" + pageSuffix(page), { project, signal }),
	warehouse: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"external_data_sources">>("/external_data_sources" + pageSuffix(page), {
			project,
			signal,
		}),
	data_modeling: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"views">>("/warehouse_saved_queries" + pageSuffix(page), { project, signal }),
	endpoints: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"endpoints">>("/endpoints" + pageSuffix(page), { project, signal }),
	subscriptions: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"subscriptions">>("/subscriptions" + pageSuffix(page), { project, signal }),
	batch_exports: (project: string, signal: AbortSignal, page: ProductPage = 0) =>
		call<Collection<"batch_exports">>("/batch_exports" + pageSuffix(page), { project, signal }),
	ai_observability: async (project: string, signal: AbortSignal, page: ProductPage = 0) => {
		const answer = await call<{ results: Collection<"traces">; error?: { detail?: string } }>(
			"/query",
			{
				project,
				signal,
				body: {
					kind: "ai_traces",
					...(typeof page === "string" ? { cursor: page } : {}),
					window: { from: "-7d" },
				},
			},
		);
		if (answer.error) throw new Error(answer.error.detail ?? "Unable to load traces");
		return answer.results;
	},
	revenue_analytics: async (project: string, signal: AbortSignal) => {
		const answer = await runSql(
			project,
			{
				query:
					"SELECT revenue, count(*) AS people FROM persons GROUP BY revenue ORDER BY revenue DESC LIMIT 100",
				window: { from: "-30d" },
			},
			signal,
		);
		if (!answer.results) throw new Error("Revenue data unavailable");
		return { revenue: answer.results.rows.map(([amount, people]) => ({ amount, people })) };
	},
};
export type ProductName = keyof typeof productLists;
export const createProductRecord = {
	surveys: (project: string, body: ProductBody) => call<ProductRow>("/surveys", { project, body }),
	early_access_features: (project: string, body: ProductBody) =>
		call<ProductRow>("/early_access_features", { project, body }),
	notebooks: (project: string, body: ProductBody) =>
		call<ProductRow>("/notebooks", { project, body }),
	prompts: (project: string, body: ProductBody) => call<ProductRow>("/prompts", { project, body }),
	evaluations: (project: string, body: ProductBody) =>
		call<ProductRow>("/evaluations", { project, body }),
	data_modeling: (project: string, body: ProductBody) =>
		call<ProductRow>("/warehouse_saved_queries", { project, body }),
	endpoints: (project: string, body: ProductBody) =>
		call<ProductRow>("/endpoints", { project, body }),
	subscriptions: (project: string, body: ProductBody) =>
		call<ProductRow>("/subscriptions", { project, body }),
};
export const readNotebook = (project: string, id: string) =>
	call<{ markdown: string }>(`/notebooks/${encodeURIComponent(id)}`, { project });
export const runEndpoint = (project: string, key: string) =>
	call<{ answer: { results: unknown } }>(`/endpoints/${encodeURIComponent(key)}/run`, {
		project,
		body: {},
	});
export const pauseExport = (project: string, id: string) =>
	call<unknown>(`/batch_exports/${encodeURIComponent(id)}/pause`, { project, body: {} });
