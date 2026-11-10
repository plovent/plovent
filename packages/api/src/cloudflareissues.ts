/**
 * Cloudflare Workers Issues, joined to Plovent (API.md §5.22): a project's
 * connection to its Cloudflare account, the route Cloudflare's Issues
 * automations deliver to, and the occurrences read back from Cloudflare,
 * each under the person and session `@plovent/worker` put on the request's
 * span.
 *
 * - **The connection** (`PUT`, `GET`, `DELETE /v0/error_tracking/cloudflare`)
 *   keeps the account's id, an API token able to read Workers Observability
 *   and the secret the automation's webhook carries, the token and the secret
 *   sealed with `ENCRYPTION_KEY`, in the project's issues object. A person
 *   with `project:write` sets it; `project:read` reads it, never the secrets.
 * - **A delivery** (`POST /v0/error_tracking/cloudflare/webhook`) has no
 *   token: its `cf-webhook-auth` is the credential. The issue is recorded as
 *   a `$cloudflare_issue` event, once however often Cloudflare retries; then
 *   its occurrences are read from Cloudflare's API, page after page, each one
 *   not read before recorded as a `$cloudflare_issue_occurrence` event and
 *   kept in the issues object's index, which answers join by session and
 *   person. The read is after the answer, where the Worker allows, and a
 *   refusal is noted on the connection, never answered to Cloudflare.
 *   Where the deployment has a queue for it (the urgent errors path's step
 *   10), the read is a job on it instead, tried again where it fails, and
 *   read again a minute on while new occurrences keep coming, until a
 *   quarter of an hour passes with none or two hours from the delivery: an
 *   ongoing incident at a Worker is followed, though Cloudflare's
 *   automation fires once. A minute's reads stay far under the account's
 *   1,200 API requests in five minutes.
 *
 * Cloudflare owns the grouping: nothing here makes or changes a Plovent
 * issue. The shapes are observed, not documented (`@plovent/error-tracking`'s
 * `cloudflare.ts`).
 */

import {
	CLOUDFLARE_API_BASE,
	type CloudflareConnection,
	cloudflareDeliveryId,
	type CloudflareEvent,
	type CloudflareIssueAlert,
	cloudflareIssueEvent,
	cloudflareOccurrenceEvent,
	type CloudflareOccurrenceQuery,
	type CloudflareOccurrenceRow,
	cloudflareOccurrenceRow,
	cloudflareSealedFor,
	type CloudflareSecrets,
	type IssueStore,
	nextCloudflarePage,
	rayKey,
	readCloudflareDelivery,
	readCloudflareOccurrences,
} from "@plovent/error-tracking";
import type { SecretBox } from "@plovent/secrets";
import * as v from "valibot";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { iso } from "./time.ts";

/**
 * A Ray ID as a search term: its hex part, without the data centre a
 * `cf-ray` header ends with (`-AMS`), so it finds the request in a log
 * that keeps the suffix and in one that does not.
 */
export function rayTerm(ray: string): string {
	const dash = ray.indexOf("-");
	return dash > 0 ? ray.slice(0, dash) : ray;
}

/** What the link needs beside the issues object: the key its secrets are sealed with, Cloudflare's API, and how events are recorded. */
export interface CloudflareDeps {
	/** `ENCRYPTION_KEY`'s box. Without it, no connection can be set or used. */
	box: SecretBox | null;
	/** Cloudflare's API is asked with this. */
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	/**
	 * Events into the project's tables, as its SDKs would send them. Without
	 * it, occurrences are kept in the issues object only, which answers join.
	 */
	capture?: (events: readonly CloudflareEvent[]) => Promise<void>;
	/** Cloudflare's API's base, for tests: its own otherwise. */
	apiBase?: string;
	/**
	 * Where a read is queued, a delay in seconds before it is run: without
	 * it, a delivery's occurrences are read after its answer, once.
	 */
	queue?: (job: CloudflareReadJob, delaySeconds: number) => Promise<void>;
}

/** A read of a Cloudflare issue's occurrences, queued (`runCloudflareRead`). */
export interface CloudflareReadJob {
	kind: typeof CLOUDFLARE_READ_MESSAGE;
	project: string;
	alert: CloudflareIssueAlert;
	/** When its delivery came, and when a read last found a new occurrence, epoch ms. */
	started_at: number;
	last_new_at: number;
}

export const CLOUDFLARE_READ_MESSAGE = "cloudflare_read";

export function isCloudflareReadJob(body: unknown): body is CloudflareReadJob {
	return (
		body !== null &&
		typeof body === "object" &&
		(body as { kind?: unknown }).kind === CLOUDFLARE_READ_MESSAGE
	);
}

/** How long after a read the next is, while new occurrences come. */
export const CLOUDFLARE_POLL_S = 60;
/** How long with none before the reads stop, and the longest they go on from the delivery. */
export const CLOUDFLARE_POLL_QUIET_MS = 15 * 60_000;
export const CLOUDFLARE_POLL_MAX_MS = 2 * 60 * 60_000;

/**
 * A queued read run: the issue's occurrences read as a delivery's are, and
 * the next read, where new ones came within the quarter hour and the two
 * hours have not passed; none where the connection is gone, its secrets do
 * not open, or Cloudflare refused, which the connection notes.
 */
export async function runCloudflareRead(
	job: CloudflareReadJob,
	store: IssueStore,
	deps: Pick<CloudflareDeps, "box" | "fetch" | "capture" | "apiBase">,
	now: number,
): Promise<{ read: OccurrencesRead | null; again: CloudflareReadJob | null }> {
	const connection = await store.cloudflareConnection();
	if (!connection || !deps.box) return { read: null, again: null };
	let secrets: CloudflareSecrets;
	try {
		secrets = await deps.box.open<CloudflareSecrets>(
			connection.sealed,
			cloudflareSealedFor(job.project),
		);
	} catch {
		await store.noteCloudflareRead("the connection's secrets did not open", now);
		return { read: null, again: null };
	}
	const read = await readIssueOccurrences(store, deps, connection, secrets, job.alert, now);
	if (read.error !== null) return { read, again: null };
	const lastNew = read.recorded > 0 ? now : job.last_new_at;
	const goesOn =
		now - lastNew < CLOUDFLARE_POLL_QUIET_MS && now - job.started_at < CLOUDFLARE_POLL_MAX_MS;
	return { read, again: goesOn ? { ...job, last_new_at: lastNew } : null };
}

/** A delivery's body, at most: Cloudflare's notifications are a few kilobytes. */
export const MAX_DELIVERY_BYTES = 256 * 1024;

/** Pages of occurrences read a delivery, at most. */
export const MAX_OCCURRENCE_PAGES = 10;

/** Occurrences recorded a delivery, at most: the next delivery reads on from there. */
export const MAX_NEW_OCCURRENCES = 1000;

/** How far back an issue's answer looks for the server's occurrences in its session or of its person. */
const JOIN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How many of them an issue's answer names. */
const JOINED_PER_ISSUE = 5;

/** The path Cloudflare delivers to. */
export const CLOUDFLARE_WEBHOOK_PATH = "/v0/error_tracking/cloudflare/webhook";

/** What `PUT /v0/error_tracking/cloudflare` takes. */
export const CloudflareConnectionSet = v.strictObject({
	account_id: v.pipe(
		v.string(),
		v.regex(/^[0-9a-f]{32}$/u, "an account id is 32 lowercase hex characters"),
		v.description(
			"The Cloudflare account the project's Workers are in: 32 hex characters, the id in the dashboard's URLs",
		),
	),
	api_token: v.pipe(
		v.string(),
		v.minLength(1),
		v.maxLength(400),
		v.description(
			"An API token of that account able to read Workers Observability (Account, Workers Observability, Read). Plovent reads each issue's occurrences with it. Kept sealed; never answered",
		),
	),
	webhook_secret: v.optional(
		v.pipe(
			v.string(),
			v.minLength(16),
			v.maxLength(400),
			v.description(
				"The secret the Issues automation's webhook destination sends as `cf-webhook-auth`, 16 characters or more. Without it, the connection keeps its own; a first connection's is made and answered this once",
			),
		),
	),
});

const unavailable = (detail: string) =>
	new ApiError(502, { type: "server_error", code: "cloudflare_unavailable", detail });

const boxOf = (deps: CloudflareDeps | undefined): { deps: CloudflareDeps; box: SecretBox } => {
	if (!deps?.box) {
		throw notConfigured(
			"connecting Cloudflare needs the ENCRYPTION_KEY secret, which the API token and the webhook's secret are sealed with: `wrangler secret put ENCRYPTION_KEY`",
		);
	}
	return { deps, box: deps.box };
};

/** Where Cloudflare delivers this project's issues: under `PUBLIC_URL`, the project named where the deployment has several. */
export function cloudflareWebhookUrl(
	publicUrl: string | undefined,
	project: string | null,
): string | null {
	if (!publicUrl) return null;
	const url = `${publicUrl.replace(/\/+$/u, "")}${CLOUDFLARE_WEBHOOK_PATH}`;
	return project ? `${url}?project=${encodeURIComponent(project)}` : url;
}

/** The connection as answered: never its token or secret. */
export function cloudflareConnectionJson(
	connection: CloudflareConnection,
	webhookUrl: string | null,
) {
	return {
		account_id: connection.account_id,
		webhook_url: webhookUrl,
		api_token_set: true,
		webhook_secret_set: true,
		created_at: iso(connection.created_at),
		updated_at: iso(connection.updated_at),
		last_delivery_at:
			connection.last_delivery_at === null ? null : iso(connection.last_delivery_at),
		last_error: connection.last_error,
		last_error_at: connection.last_error_at === null ? null : iso(connection.last_error_at),
	};
}

/** What Cloudflare said of a refusal: its first error's code and message, never anything sent. */
async function cloudflareSaid(response: Response): Promise<string> {
	try {
		const answer = (await response.json()) as {
			errors?: Array<{ code?: unknown; message?: unknown }>;
		};
		const first = answer.errors?.[0];
		if (first && typeof first.message === "string") {
			return `${first.message}${typeof first.code === "number" ? ` (code ${first.code})` : ""}`.slice(
				0,
				300,
			);
		}
	} catch {
		// Not JSON: its status says it.
	}
	return response.statusText || "no reason given";
}

const authorized = (token: string) => ({
	authorization: `Bearer ${token}`,
	accept: "application/json",
});

/** 32 random bytes, base64url: a webhook secret. */
function newSecret(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/** Two secrets compared without saying, by the time it takes, how much of one matched. */
async function sameSecret(given: string, kept: string): Promise<boolean> {
	const digest = async (value: string) =>
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
	const [a, b] = await Promise.all([digest(given), digest(kept)]);
	let differ = 0;
	for (let i = 0; i < a.length; i++) differ |= (a[i] as number) ^ (b[i] as number);
	return differ === 0;
}

/** The connection, or the 404 that says how to make one. */
async function connectionOf(store: IssueStore): Promise<CloudflareConnection> {
	const connection = await store.cloudflareConnection();
	if (!connection) {
		throw notFound(
			"this project has no Cloudflare connection: `PUT /v0/error_tracking/cloudflare` with the account's id and an API token makes one",
		);
	}
	return connection;
}

/** `GET /v0/error_tracking/cloudflare`. */
export async function getCloudflareConnection(
	store: IssueStore,
	webhookUrl: string | null,
): Promise<Response> {
	return json(cloudflareConnectionJson(await connectionOf(store), webhookUrl));
}

/**
 * `PUT /v0/error_tracking/cloudflare`: the token asked of Cloudflare first,
 * reading the account's issues, so one that cannot is refused here rather
 * than at the first delivery. A secret not given is the connection's own,
 * where it has one; else one is made, and answered once.
 */
export async function setCloudflareConnection(
	store: IssueStore,
	given: unknown,
	deps: CloudflareDeps | undefined,
	setting: { project: string; webhookUrl: string | null; now: number },
): Promise<Response> {
	const { deps: kept, box } = boxOf(deps);
	const parsed = v.safeParse(CloudflareConnectionSet, given);
	if (!parsed.success) {
		const issue = parsed.issues[0];
		const attr = issue?.path?.map((part) => String(part.key)).join(".");
		throw invalid("invalid_value", issue?.message ?? "not a connection", attr || undefined);
	}
	const body = parsed.output;
	const url = `${kept.apiBase ?? CLOUDFLARE_API_BASE}/accounts/${body.account_id}/workers/observability/issues`;
	let response: Response;
	try {
		response = await kept.fetch(url, { headers: authorized(body.api_token) });
	} catch {
		throw unavailable(
			"Cloudflare could not be asked whether the token reads the account's issues; nothing was saved",
		);
	}
	if (!response.ok) {
		const said = await cloudflareSaid(response);
		if (response.status === 401 || response.status === 403) {
			throw invalid(
				"invalid_value",
				`Cloudflare refused this token for account ${body.account_id}: it needs Workers Observability Read on that account. Cloudflare said: ${said}`,
				"api_token",
			);
		}
		throw unavailable(`Cloudflare answered ${response.status} (${said}); nothing was saved`);
	}
	const before = await store.cloudflareConnection();
	// Set again without one, the secret Cloudflare's destination already sends is kept.
	const ownSecret =
		body.webhook_secret === undefined && before
			? await box
					.open<CloudflareSecrets>(before.sealed, cloudflareSealedFor(setting.project))
					.then((secrets) => secrets.webhook_secret)
					.catch(() => undefined)
			: undefined;
	const made = body.webhook_secret === undefined && ownSecret === undefined;
	const secrets: CloudflareSecrets = {
		api_token: body.api_token,
		webhook_secret: body.webhook_secret ?? ownSecret ?? newSecret(),
	};
	const connection: CloudflareConnection = {
		account_id: body.account_id,
		sealed: await box.seal(secrets, cloudflareSealedFor(setting.project)),
		created_at: before?.created_at ?? setting.now,
		updated_at: setting.now,
		last_delivery_at: before?.last_delivery_at ?? null,
		last_error: null,
		last_error_at: null,
	};
	await store.putCloudflareConnection(connection);
	return json({
		...cloudflareConnectionJson(connection, setting.webhookUrl),
		...(made ? { webhook_secret: secrets.webhook_secret } : {}),
	});
}

/** `DELETE /v0/error_tracking/cloudflare`: the connection gone; what it recorded stays. */
export async function deleteCloudflareConnection(store: IssueStore): Promise<Response> {
	if (!(await store.deleteCloudflareConnection())) await connectionOf(store);
	return new Response(null, { status: 204 });
}

/** What reading an issue's occurrences came to. */
export interface OccurrencesRead {
	/** Occurrences Cloudflare answered with. */
	read: number;
	/** Of them, those recorded for the first time. */
	recorded: number;
	pages: number;
	/** Why the read stopped short, without the token; null when it did not. */
	error: string | null;
}

/**
 * An issue's occurrences, read from Cloudflare page after page, each one
 * not kept before recorded as an event, then kept in the index. Recorded
 * before kept: where recording fails, the next delivery reads them again.
 * The endpoint answers newest first, as observed, so a page all kept ends
 * the read. Never throws: a failure is noted on the connection.
 */
export async function readIssueOccurrences(
	store: IssueStore,
	deps: CloudflareDeps,
	connection: CloudflareConnection,
	secrets: CloudflareSecrets,
	alert: CloudflareIssueAlert,
	now: number,
): Promise<OccurrencesRead> {
	const base = `${deps.apiBase ?? CLOUDFLARE_API_BASE}/accounts/${connection.account_id}/workers/observability/issues/${encodeURIComponent(alert.issue.id)}/occurrences`;
	const outcome: OccurrencesRead = { read: 0, recorded: 0, pages: 0, error: null };
	const stop = async (why: string) => {
		outcome.error = why;
		await store.noteCloudflareRead(why, now).catch(() => undefined);
		return outcome;
	};
	let next: string | null = null;
	try {
		while (outcome.pages < MAX_OCCURRENCE_PAGES && outcome.recorded < MAX_NEW_OCCURRENCES) {
			const response = await deps.fetch(next ? `${base}?${next}` : base, {
				headers: authorized(secrets.api_token),
			});
			outcome.pages++;
			if (!response.ok) {
				return await stop(
					`Cloudflare answered ${response.status}: ${await cloudflareSaid(response)}`,
				);
			}
			const answer = (await response.json()) as unknown;
			const result =
				answer !== null && typeof answer === "object"
					? (answer as { result?: unknown }).result
					: null;
			const occurrences = readCloudflareOccurrences(result);
			outcome.read += occurrences.length;
			const unseen = new Set(
				await store.unseenCloudflareOccurrences(occurrences.map((one) => one.id)),
			);
			const taken = occurrences
				.filter((one) => unseen.has(one.id))
				.slice(0, MAX_NEW_OCCURRENCES - outcome.recorded);
			if (taken.length > 0) {
				if (deps.capture) {
					await deps.capture(
						await Promise.all(
							taken.map((one) => cloudflareOccurrenceEvent(alert, connection.account_id, one)),
						),
					);
				}
				const kept = await store.keepCloudflareOccurrences(
					taken.map((one) => cloudflareOccurrenceRow(alert, connection.account_id, one)),
					now,
				);
				outcome.recorded += kept.length;
			}
			if (occurrences.length > 0 && taken.length === 0) break;
			next = nextCloudflarePage(answer, outcome.pages);
			if (!next) break;
		}
		await store.noteCloudflareRead(null, now);
		return outcome;
	} catch (error) {
		return stop(
			`Cloudflare's occurrences could not be read: ${error instanceof Error ? error.message : "an error"}`,
		);
	}
}

const refused = (status: number, code: string, detail: string) =>
	json({ type: status === 401 ? "authentication_error" : "invalid_request", code, detail }, status);

/** The raw body, or null past `max`. */
async function bodyText(request: Request, max: number): Promise<string | null> {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > max) return null;
	const text = await request.text();
	return new TextEncoder().encode(text).length > max ? null : text;
}

/**
 * `POST /v0/error_tracking/cloudflare/webhook`: Cloudflare's delivery,
 * `cf-webhook-auth` the credential. The test message is answered and
 * nothing done; another alert is passed over; an issue is recorded once,
 * then its occurrences read, after the answer where `waitUntil` allows.
 */
export async function receiveCloudflareDelivery(
	request: Request,
	store: IssueStore | undefined,
	deps: CloudflareDeps | undefined,
	project: string,
	now: number,
	waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
	const raw = await bodyText(request, MAX_DELIVERY_BYTES);
	if (raw === null) {
		return refused(413, "too_large", `a delivery is at most ${MAX_DELIVERY_BYTES} bytes`);
	}
	if (!store || !deps?.box) {
		return refused(
			404,
			"not_configured",
			"this deployment has no Cloudflare link: it needs the ISSUES object and ENCRYPTION_KEY",
		);
	}
	const connection = await store.cloudflareConnection();
	if (!connection) {
		return refused(404, "not_found", "this project has no Cloudflare connection");
	}
	let secrets: CloudflareSecrets;
	try {
		secrets = await deps.box.open<CloudflareSecrets>(
			connection.sealed,
			cloudflareSealedFor(project),
		);
	} catch {
		return json(
			{
				type: "server_error",
				code: "sealed",
				detail:
					"the connection's secrets do not open with this deployment's ENCRYPTION_KEY: set the connection again",
			},
			500,
		);
	}
	const given = request.headers.get("cf-webhook-auth");
	if (given === null || !(await sameSecret(given, secrets.webhook_secret))) {
		return refused(
			401,
			"unauthorized",
			"`cf-webhook-auth` is missing, or is not this connection's secret",
		);
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return refused(400, "invalid_json", "the delivery is not JSON");
	}
	const delivery = readCloudflareDelivery(body);
	if (delivery === null) {
		return refused(400, "invalid_value", "not a delivery Cloudflare's Issues automations send");
	}
	if (delivery.kind === "test") return json({ status: "ok", test: true });
	if (delivery.kind === "other")
		return json({ status: "ignored", alert_type: delivery.alert_type });
	const { alert } = delivery;
	const id = cloudflareDeliveryId(alert);
	const first = await store.claimCloudflareDelivery(id, now);
	if (first && deps.capture) {
		try {
			await deps.capture([await cloudflareIssueEvent(alert, connection.account_id, now)]);
		} catch {
			await store.releaseCloudflareDelivery(id);
			return json(
				{
					type: "server_error",
					code: "not_recorded",
					detail: "the issue could not be recorded; Cloudflare sends it again",
				},
				503,
			);
		}
	}
	const answered = {
		status: "ok",
		issue_id: alert.issue.id,
		state: alert.state,
		duplicate: !first,
	};
	// Queued, and followed while it goes on: a retried delivery's issue is followed already.
	if (deps.queue) {
		if (first) {
			try {
				await deps.queue(
					{ kind: CLOUDFLARE_READ_MESSAGE, project, alert, started_at: now, last_new_at: now },
					0,
				);
			} catch {
				// Unread: Cloudflare sends it again, and that is a first time.
				await store.releaseCloudflareDelivery(id);
				return json(
					{
						type: "server_error",
						code: "not_queued",
						detail: "the issue's occurrences could not be queued; Cloudflare sends it again",
					},
					503,
				);
			}
		}
		return json({ ...answered, occurrences: "queued" });
	}
	const reading = readIssueOccurrences(store, deps, connection, secrets, alert, now);
	if (waitUntil) {
		waitUntil(reading);
		return json({ ...answered, occurrences: "reading" });
	}
	return json({ ...answered, occurrences: await reading });
}

/** An occurrence as answers name it: where it was, and how to find it at Cloudflare. */
export function cloudflareOccurrenceJson(row: CloudflareOccurrenceRow) {
	return {
		id: row.id,
		issue_id: row.issue_id,
		title: row.title,
		error: row.error,
		at: iso(row.at),
		session_id: row.session_id,
		distinct_id: row.distinct_id,
		ray_id: row.ray_id,
		trace_id: row.trace_id,
		worker: row.worker,
		version: row.version,
		status: row.status,
		url: row.url,
		issue_url: row.issue_url,
		search: [row.ray_id ? rayTerm(row.ray_id) : null, row.trace_id].filter(
			(term): term is string => term !== null,
		),
	};
}

const MAX_IDS = 100;

/** A comma-separated list of ids, each one there, at most `MAX_IDS`. */
function idsOf(url: URL, name: string): string[] | undefined {
	const raw = url.searchParams.get(name);
	if (raw === null) return undefined;
	const ids = raw
		.split(",")
		.map((one) => one.trim())
		.filter((one) => one !== "");
	if (ids.length > MAX_IDS)
		throw invalid("invalid_value", `at most ${MAX_IDS} in \`${name}\``, name);
	return ids;
}

/** `GET /v0/error_tracking/cloudflare/occurrences`: the server's occurrences kept, newest first. */
export async function listCloudflareOccurrences(store: IssueStore, url: URL): Promise<Response> {
	const query: CloudflareOccurrenceQuery = { limit: 100 };
	const sessions = idsOf(url, "session_id");
	const people = idsOf(url, "distinct_id");
	if (sessions) query.session_ids = sessions;
	if (people) query.distinct_ids = people;
	const issue = url.searchParams.get("issue_id");
	if (issue) query.issue_id = issue;
	const since = url.searchParams.get("since");
	if (since !== null) {
		const at = Date.parse(since);
		if (Number.isNaN(at)) throw invalid("invalid_value", "`since` is an ISO 8601 time", "since");
		query.since = at;
	}
	const limit = url.searchParams.get("limit");
	if (limit !== null) {
		const n = Number(limit);
		if (!Number.isInteger(n) || n < 1 || n > 1000) {
			throw invalid("invalid_value", "`limit` is a whole number from 1 to 1000", "limit");
		}
		query.limit = n;
	}
	const rows = await store.cloudflareOccurrences(query);
	return json({ results: rows.map(cloudflareOccurrenceJson) });
}

/** A session's or a person's occurrences at the server, for an answer to join: none where none are kept. */
export async function serverOccurrences(
	store: IssueStore,
	query: CloudflareOccurrenceQuery,
): Promise<CloudflareOccurrenceRow[]> {
	const sessions = query.session_ids ?? [];
	const people = query.distinct_ids ?? [];
	const rays = query.ray_ids ?? [];
	if (sessions.length === 0 && people.length === 0 && rays.length === 0) return [];
	return store.cloudflareOccurrences(query);
}

/** The window an issue's answer joins over, ending now. */
export const joinSince = (now: number) => now - JOIN_WINDOW_MS;

/**
 * An issue's latest occurrence's session and person, and the requests its
 * exceptions came from, joined to the server's occurrences: at most a few,
 * those of the same request (`ray_id`) first, then newest first, each saying
 * which it matched by. The person by any of their ids given: their anonymous
 * id, which the Worker's spans name them by, and their distinct id.
 */
export function joinedOccurrences(
	rows: readonly CloudflareOccurrenceRow[],
	session: string | null | undefined,
	person: string | null | undefined | ReadonlyArray<string | null | undefined>,
	rays: ReadonlyArray<string | null | undefined> = [],
) {
	const ids = new Set(
		(Array.isArray(person) ? person : [person]).filter(
			(id): id is string => typeof id === "string" && id !== "",
		),
	);
	const requests = new Set(rays.map(rayKey).filter((key): key is string => key !== null));
	const matched: Array<ReturnType<typeof cloudflareOccurrenceJson> & { matched_by: string }> = [];
	for (const row of rows) {
		const key = rayKey(row.ray_id);
		const byRay = key !== null && requests.has(key);
		const bySession = !!session && row.session_id === session;
		const byPerson = row.distinct_id !== null && ids.has(row.distinct_id);
		if (!byRay && !bySession && !byPerson) continue;
		matched.push({
			...cloudflareOccurrenceJson(row),
			matched_by: byRay ? "ray_id" : bySession ? "session" : "person",
		});
	}
	// The same request's first: the exact link, where the browser's error and the Worker's are one.
	const exact = matched.filter((one) => one.matched_by === "ray_id");
	const near = matched.filter((one) => one.matched_by !== "ray_id");
	return [...exact, ...near].slice(0, JOINED_PER_ISSUE);
}

/**
 * Cloudflare's traces view in the dashboard, in the project's account where
 * its connection names it, else the account the person picks (`?to=/:account`,
 * as Cloudflare's docs link the dashboard).
 *
 * Cloudflare documents no link to one trace, nor a filter carried in the
 * URL, as of 2026-11-10: its docs say to find a request's trace in this view
 * by filtering on its Ray ID (`cloudflare.ray_id = "<ray>"`,
 * https://developers.cloudflare.com/observability/traces/#inspect-a-trace)
 * and show a span's trace id in its details. So this opens the view, and the
 * answers carry the trace id and Ray ID to filter it by. The path
 * (`/{account}/observability/traces`) is the account's Observability section
 * as the dashboard names it, which Cloudflare's docs do not spell out for
 * traces; check it against the dashboard where it moves.
 */
export function cloudflareTracesUrl(accountId: string | null | undefined): string {
	return accountId && /^[0-9a-f]{32}$/u.test(accountId)
		? `https://dash.cloudflare.com/${accountId}/observability/traces`
		: "https://dash.cloudflare.com/?to=/:account/observability/traces";
}

/** A line of the Worker's own log, or its request's invocation, as a diagnosis reads it. */
export interface WorkerLog {
	/** ISO 8601. */
	at: string;
	ray_id: string;
	/** The request's trace id (`$metadata.traceId`), which its spans are kept under; null where none is said. */
	trace_id: string | null;
	worker: string | null;
	level: string | null;
	message: string;
	/** The invocation's outcome, where the line is the request's own (`ok`, `exception`, …). */
	outcome: string | null;
}

/** Lines read a diagnosis, at most, and each line's characters. */
export const WORKER_LOGS_LIMIT = 100;
const WORKER_LOG_CHARS = 2_000;
/** How far either side of the exception the Worker's logs and traces are looked for. */
const WORKER_LOGS_AROUND_MS = 30 * 60_000;

/** A W3C trace id, as Workers Observability writes one: 32 lowercase hex characters, not all zeros. */
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/u;

const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

const textOf = (value: unknown): string | null =>
	typeof value === "string" && value !== "" ? value : null;

const numberOf = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * The events a Workers Observability telemetry query answers, asked with the
 * project's connection's token (`POST …/workers/observability/telemetry/
 * query`, view `events`): null without a connection, where its secrets do
 * not open, or where Cloudflare refused; never thrown.
 */
async function telemetryEvents(
	project: string,
	store: Pick<IssueStore, "cloudflareConnection">,
	deps: Pick<CloudflareDeps, "box" | "fetch" | "apiBase">,
	query: {
		queryId: string;
		around: number;
		filters: Array<{ key: string; value: string }>;
		limit: number;
	},
): Promise<unknown[] | null> {
	if (!deps.box) return null;
	const connection = await store.cloudflareConnection();
	if (!connection) return null;
	let secrets: CloudflareSecrets;
	try {
		secrets = await deps.box.open<CloudflareSecrets>(
			connection.sealed,
			cloudflareSealedFor(project),
		);
	} catch {
		return null;
	}
	const body = {
		queryId: query.queryId,
		timeframe: {
			from: query.around - WORKER_LOGS_AROUND_MS,
			to: query.around + WORKER_LOGS_AROUND_MS,
		},
		view: "events",
		parameters: {
			filters: query.filters.map(({ key, value }) => ({
				key,
				operation: "eq",
				type: "string",
				value,
			})),
			filterCombination: "or",
			limit: query.limit,
		},
	};
	try {
		const response = await deps.fetch(
			`${deps.apiBase ?? CLOUDFLARE_API_BASE}/accounts/${connection.account_id}/workers/observability/telemetry/query`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${secrets.api_token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			},
		);
		if (!response.ok) return null;
		const answer = (await response.json()) as {
			result?: { events?: { events?: unknown } };
		};
		const events = answer?.result?.events?.events;
		return Array.isArray(events) ? events : [];
	} catch {
		return null;
	}
}

/**
 * The Worker's logs for the requests an issue's exceptions came from, by
 * their Ray IDs, from Workers Observability's telemetry query with the
 * project's connection's token (`POST …/workers/observability/telemetry/
 * query`, view `events`, filtered on `$metadata.rayId`: each request's
 * invocation and every line it logged carry it, without the data centre, as
 * plovent-test's logs showed 2026-11-08), each with the request's trace id
 * where it says one (`$metadata.traceId`). Null without a connection, where
 * its secrets do not open, or where Cloudflare refused; never thrown.
 */
export async function readWorkerLogs(
	project: string,
	store: Pick<IssueStore, "cloudflareConnection">,
	deps: Pick<CloudflareDeps, "box" | "fetch" | "apiBase">,
	rayIds: readonly string[],
	around: number,
): Promise<WorkerLog[] | null> {
	const rays = [...new Set(rayIds.map(rayKey).filter((ray) => ray !== null))].slice(0, 10);
	if (rays.length === 0) return null;
	const events = await telemetryEvents(project, store, deps, {
		queryId: "plovent-issue-diagnosis",
		around,
		filters: rays.map((ray) => ({ key: "$metadata.rayId", value: ray })),
		limit: WORKER_LOGS_LIMIT,
	});
	if (events === null) return null;
	const out: WorkerLog[] = [];
	for (const event of events) {
		if (event === null || typeof event !== "object") continue;
		const meta = record((event as { $metadata?: unknown }).$metadata);
		const workers = record((event as { $workers?: unknown }).$workers);
		const at = (event as { timestamp?: unknown }).timestamp;
		const ray = typeof meta.rayId === "string" ? meta.rayId : null;
		if (ray === null || typeof at !== "number") continue;
		// A structured line keeps its fields in `source`, its message empty.
		const source = (event as { source?: unknown }).source;
		const message =
			typeof meta.message === "string" && meta.message !== ""
				? meta.message
				: source === undefined
					? ""
					: JSON.stringify(source);
		const trace = textOf(meta.traceId) ?? textOf(workers.traceId);
		out.push({
			at: new Date(at).toISOString(),
			ray_id: ray,
			trace_id: trace !== null && TRACE_ID.test(trace) ? trace : null,
			worker: typeof workers.scriptName === "string" ? workers.scriptName : null,
			level: typeof meta.level === "string" ? meta.level : null,
			message:
				message.length > WORKER_LOG_CHARS ? `${message.slice(0, WORKER_LOG_CHARS)}…` : message,
			outcome: typeof workers.outcome === "string" ? workers.outcome : null,
		});
	}
	return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** One span of a Worker's trace, as a diagnosis reads it. */
export interface TraceSpan {
	name: string;
	/** The Worker, or the service, it ran in. */
	worker: string | null;
	/** From the trace's first span, ms; null where its start is not said. */
	offset_ms: number | null;
	duration_ms: number | null;
	/** OpenTelemetry's status (`ok`, `error`, `unset`), where said. */
	status: string | null;
	/** Its error, or its status's message, where it failed. */
	error: string | null;
}

/** A Worker's trace, compactly: how many spans and how long, and those that failed and took longest. */
export interface WorkerTrace {
	trace_id: string;
	spans: number;
	/** The whole trace's, as Cloudflare says it, else its spans' extent. */
	duration_ms: number | null;
	failed: TraceSpan[];
	/** The longest that did not fail, longest first. */
	slowest: TraceSpan[];
}

/** Traces read a diagnosis, at most; spans read each; and how many of each kind it is given. */
export const WORKER_TRACES_LIMIT = 3;
const TRACE_EVENTS_LIMIT = 500;
const FAILED_SPANS = 10;
const SLOWEST_SPANS = 8;
const SPAN_ERROR_CHARS = 500;

const statusFailed = (code: number | null) => code !== null && code >= 500;

/**
 * The spans of the Worker's traces by their trace ids, from the same
 * telemetry query filtered on `$metadata.traceId` (Workers Observability's
 * events carry their trace's id; a span is an event with a span's name or
 * status, `$metadata.spanName`, `spanStatus`, beside `duration` and
 * `startTime` in ms, as Cloudflare's API reference lists them), each trace
 * given compactly: its spans counted, its duration, those that failed (an
 * `error` status, an error, or a 5xx) and the longest of the rest. A trace
 * with no span read is left out: one not sampled keeps its logs and no
 * spans. Lenient on the shape, as `readWorkerLogs` is. Null without a
 * connection, where its secrets do not open, or where Cloudflare refused;
 * never thrown.
 */
export async function readWorkerTraces(
	project: string,
	store: Pick<IssueStore, "cloudflareConnection">,
	deps: Pick<CloudflareDeps, "box" | "fetch" | "apiBase">,
	traceIds: readonly string[],
	around: number,
): Promise<WorkerTrace[] | null> {
	const ids = [
		...new Set(traceIds.map((id) => id.toLowerCase()).filter((id) => TRACE_ID.test(id))),
	].slice(0, WORKER_TRACES_LIMIT);
	if (ids.length === 0) return null;
	const events = await telemetryEvents(project, store, deps, {
		queryId: "plovent-issue-diagnosis-trace",
		around,
		filters: ids.map((id) => ({ key: "$metadata.traceId", value: id })),
		limit: TRACE_EVENTS_LIMIT,
	});
	if (events === null) return null;
	interface Read {
		span: TraceSpan;
		start: number | null;
		failed: boolean;
		traceDuration: number | null;
	}
	const byTrace = new Map<string, Read[]>();
	for (const event of events) {
		const meta = record(record(event).$metadata);
		const workers = record(record(event).$workers);
		const trace = textOf(meta.traceId) ?? textOf(workers.traceId);
		if (trace === null || !ids.includes(trace)) continue;
		const name = textOf(meta.spanName);
		const status = textOf(meta.spanStatus);
		const type = textOf(meta.type) ?? "";
		// A log line carries its trace's id too: only spans are read here.
		if (name === null && status === null && !type.includes("span")) continue;
		const start = numberOf(meta.startTime);
		const end = numberOf(meta.endTime);
		const duration =
			numberOf(meta.duration) ?? (start !== null && end !== null ? end - start : null);
		const code = numberOf(meta.statusCode);
		const error =
			textOf(meta.error) ?? (status === "error" ? textOf(meta.spanStatusMessage) : null);
		const failed = status === "error" || error !== null || statusFailed(code);
		const span: TraceSpan = {
			name: name ?? textOf(meta.transactionName) ?? "span",
			worker: textOf(workers.scriptName) ?? textOf(meta.service),
			offset_ms: null,
			duration_ms: duration,
			status,
			error:
				error === null
					? failed && code !== null
						? `status ${code}`
						: null
					: error.length > SPAN_ERROR_CHARS
						? `${error.slice(0, SPAN_ERROR_CHARS)}…`
						: error,
		};
		const list = byTrace.get(trace) ?? [];
		list.push({ span, start, failed, traceDuration: numberOf(meta.traceDuration) });
		byTrace.set(trace, list);
	}
	const out: WorkerTrace[] = [];
	for (const id of ids) {
		const read = byTrace.get(id);
		if (!read || read.length === 0) continue;
		const starts = read.map((one) => one.start).filter((at): at is number => at !== null);
		const first = starts.length > 0 ? Math.min(...starts) : null;
		const ends = read
			.map((one) =>
				one.start !== null && one.span.duration_ms !== null
					? one.start + one.span.duration_ms
					: null,
			)
			.filter((at): at is number => at !== null);
		const said = read.map((one) => one.traceDuration).find((ms) => ms !== null) ?? null;
		for (const one of read) {
			one.span.offset_ms = first !== null && one.start !== null ? one.start - first : null;
		}
		const byLongest = (a: Read, b: Read) => (b.span.duration_ms ?? -1) - (a.span.duration_ms ?? -1);
		const byStart = (a: Read, b: Read) => (a.start ?? 0) - (b.start ?? 0);
		out.push({
			trace_id: id,
			spans: read.length,
			duration_ms: said ?? (first !== null && ends.length > 0 ? Math.max(...ends) - first : null),
			failed: read
				.filter((one) => one.failed)
				.sort(byStart)
				.slice(0, FAILED_SPANS)
				.map((one) => one.span),
			slowest: read
				.filter((one) => !one.failed && one.span.duration_ms !== null)
				.sort(byLongest)
				.slice(0, SLOWEST_SPANS)
				.map((one) => one.span),
		});
	}
	return out;
}
