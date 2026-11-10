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

import type {
	SavedExperiment,
	SavedExperimentList,
	SavedExperimentResults,
} from "@plovent/api/experiments";
import type {
	Actors,
	ActorsAnswer,
	ActivityList,
	Bots,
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
	FlagList,
	Funnel,
	FunnelAnswer,
	IssueDiagnosisAnswer,
	IssuedToken,
	Person,
	Persons,
	PersonsAnswer,
	Recordings,
	RecordingsAnswer,
	Root,
	Token,
	TokenList,
	Trend,
	TrendAnswer,
	WebAiBots,
	WebAiBotsAnswer,
	WebVitals,
	WebVitalsAnswer,
	WebOverview,
	WebOverviewAnswer,
	WebStats,
	WebStatsAnswer,
} from "@plovent/api/schema";
import type * as v from "valibot";

const meta = (name: string) =>
	document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content || undefined;

/** Where the API is, as the host named it; this origin's own `/v0` otherwise. */
export const API = meta("plovent-api") ?? "/v0";
/** The deployment's address, which its SDKs send to. */
export const DEPLOYMENT = meta("plovent-deployment") ?? location.origin;
/** Where a person signs in again, where the host signs them in. */
const SIGN_IN = meta("plovent-sign-in");
/** The person's account page, where the host signs them in. */
export const ACCOUNT = meta("plovent-account");
/**
 * What the person may change from the app, as the host says: `none`, or
 * the write scopes they hold. Where the host says nothing (the dev server,
 * plovent.com), the app offers its changes and the API says whether they may.
 */
const CHANGES = meta("plovent-changes");

/** Whether the app offers a change that needs `scope`. */
export const mayChange = (
	scope: "error_tracking:write" | "feature_flag:write" | "cohort:write" | "person:write",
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
	events: [v.InferInput<typeof Events>, v.InferOutput<typeof EventsAnswer>];
	persons: [v.InferInput<typeof Persons>, v.InferOutput<typeof PersonsAnswer>];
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
	call<AnswerTo<Q>>("/query", { project, body: question, signal });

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

/** The project's experiments (API.md §5.39). Their objects are as the API keeps them. */
export const listExperiments = async (project: string, signal?: AbortSignal) =>
	(await call<v.InferOutput<typeof SavedExperimentList>>("/experiments", { project, signal }))
		.experiments as Experiment[];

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
