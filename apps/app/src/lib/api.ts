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
	ErrorBody,
	Root,
	Trend,
	TrendAnswer,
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

export type Discovery = v.InferOutput<typeof Root>;

/** Each question the app asks, and what it answers. */
interface Questions {
	trend: [v.InferInput<typeof Trend>, v.InferOutput<typeof TrendAnswer>];
	web_overview: [v.InferInput<typeof WebOverview>, v.InferOutput<typeof WebOverviewAnswer>];
	web_stats: [v.InferInput<typeof WebStats>, v.InferOutput<typeof WebStatsAnswer>];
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
	{ project, body, signal }: { project?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			...(project ? { "x-plovent-project": project } : {}),
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		credentials: "same-origin",
		signal,
	});
	// A sign-in that lapsed: signed in again, and back here.
	if (response.status === 401 && SIGN_IN) {
		location.assign(
			`${SIGN_IN}?${new URLSearchParams({ next: `${location.pathname}${location.search}` })}`,
		);
	}
	if (!response.ok) {
		const error = (await response.json().catch(() => null)) as v.InferOutput<
			typeof ErrorBody
		> | null;
		throw new ApiError(response.status, error);
	}
	return (await response.json()) as T;
}

/** What the deployment has, and the projects the credential reads. */
export const discover = (signal?: AbortSignal) => call<Discovery>("", { signal });

/** A question about one project (API.md §5). */
export const ask = <Q extends Question>(project: string, question: Q, signal?: AbortSignal) =>
	call<AnswerTo<Q>>("/query", { project, body: question, signal });

/**
 * Whether the person signed in has no way to sign in again, a passkey, a
 * password or Access: an owner signed in once by their link. Asked of the
 * deployment's auth Worker, where it names the account page; never where
 * there is none.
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

/** The events the project has stored today, as its ingest counts them, asked afresh. */
export const eventsToday = async (project: string, signal?: AbortSignal) =>
	(await call<Discovery>("?refresh=true", { project, signal })).ingest?.events_today ?? 0;
