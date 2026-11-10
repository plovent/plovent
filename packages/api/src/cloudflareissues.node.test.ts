/**
 * Cloudflare Workers Issues, joined to Plovent (API.md §5.22), through the
 * API: the connection set, read and removed; Cloudflare's deliveries checked
 * by `cf-webhook-auth`, the test message answered, an issue recorded once
 * and its occurrences read back page after page, each new one an event
 * under the span's person and session; a refusal noted; and the occurrences
 * joined into an issue's answer and listed. Cloudflare's API is stubbed with
 * what it answered live on 2026-10-09 (`@plovent/error-tracking`'s
 * `fixtures/cloudflare-issues.json`).
 */

import { readFileSync } from "node:fs";
import {
	type CloudflareEvent,
	type LinkItem,
	cloudflareSealedFor,
	memoryIssueStore,
	uuidV7,
	readCloudflareDelivery,
} from "@plovent/error-tracking";
import { compressBlock, type RecordingStore } from "@plovent/replay";
import { recordingBlockKey } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import {
	CLOUDFLARE_POLL_QUIET_MS,
	type CloudflareDeps,
	type CloudflareReadJob,
	cloudflareTracesUrl,
	readWorkerLogs,
	readWorkerTraces,
	runCloudflareRead,
} from "./cloudflareissues.ts";
import type { Recordings } from "./recordings.ts";
import { MemoryTokenStore } from "./tokens.ts";

const FIXTURES = JSON.parse(
	readFileSync(
		new URL("../../error-tracking/src/fixtures/cloudflare-issues.json", import.meta.url).pathname,
		"utf8",
	),
) as {
	webhook_test_message: { body: Record<string, unknown> };
	webhook_issue_start: { body: Record<string, unknown> };
	issues_list_result: unknown[];
	occurrences_result: Array<Record<string, unknown>>;
};

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-09T17:00:00Z");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "cloudflare-token-that-reads";
const SECRET = "a-webhook-secret-long-enough";
const API = "https://cloudflare.test/client/v4";
const ISSUE = "92b443ef-cd3f-43c6-8483-ca0e682f342b";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example.com/",
};
/** 32 bytes, base64: `ENCRYPTION_KEY`'s shape. */
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i * 7 + 3)));

const issuePath = `/accounts/${ACCOUNT}/workers/observability/issues`;
const occurrencesPath = `${issuePath}/${ISSUE}/occurrences`;

interface Cloudflare {
	/** Each occurrences page by its query, `""` the first. */
	pages: Map<string, { result: unknown[]; result_info?: Json }>;
	/** What the occurrences endpoint answers instead, where set. */
	refuse?: number;
	asked: string[];
}

/** Cloudflare's API, as much as the link asks: a token that reads, and an issue's occurrences. */
function cloudflareApi(cloudflare: Cloudflare): CloudflareDeps["fetch"] {
	return async (url, init) => {
		const asked = new URL(url);
		cloudflare.asked.push(`${asked.pathname}${asked.search}`);
		const authorization = new Headers(init?.headers).get("authorization");
		if (authorization !== `Bearer ${TOKEN}`) {
			return Response.json(
				{
					success: false,
					errors: [{ code: 10000, message: "Authentication error" }],
					result: null,
				},
				{ status: 403 },
			);
		}
		const path = asked.pathname.replace("/client/v4", "");
		if (path === issuePath) {
			return Response.json({ success: true, errors: [], result: FIXTURES.issues_list_result });
		}
		if (path === occurrencesPath) {
			if (cloudflare.refuse) {
				return Response.json(
					{ success: false, errors: [{ code: 10000, message: "Authentication error" }] },
					{ status: cloudflare.refuse },
				);
			}
			const page = cloudflare.pages.get(asked.search.replace(/^\?/u, "")) ?? { result: [] };
			return Response.json({ success: true, errors: [], ...page });
		}
		return Response.json(
			{ success: false, errors: [{ code: 7003, message: "No route" }] },
			{ status: 404 },
		);
	};
}

async function deployment(
	options: { box?: boolean; capture?: "fails"; api?: Partial<ApiOptions> } = {},
) {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
	const captured: CloudflareEvent[] = [];
	const cloudflare: Cloudflare = {
		pages: new Map([["", { result: FIXTURES.occurrences_result }]]),
		asked: [],
	};
	const deps: CloudflareDeps = {
		box: options.box === false ? null : await secretBox(KEY),
		fetch: cloudflareApi(cloudflare),
		capture: async (events) => {
			if (options.capture === "fails") throw new Error("ingest refused");
			captured.push(...events);
		},
		apiBase: API,
	};
	const ask = async (
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = { authorization: `Bearer ${ADMIN}` },
		more: Partial<ApiOptions> = {},
	) => {
		const response = await handleApi(
			new Request(`https://plovent.example.com${path}`, {
				method,
				headers: { "content-type": "application/json", ...headers },
				...(body === undefined
					? {}
					: { body: typeof body === "string" ? body : JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, issues, cloudflare: deps, now: () => NOW, ...options.api, ...more },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const deliver = (body: unknown, secret: string | null = SECRET, more: Partial<ApiOptions> = {}) =>
		ask(
			"POST",
			"/v0/error_tracking/cloudflare/webhook",
			body,
			secret === null ? {} : { "cf-webhook-auth": secret },
			more,
		);
	const connect = () =>
		ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: ACCOUNT,
			api_token: TOKEN,
			webhook_secret: SECRET,
		});
	return { issues, captured, cloudflare, deps, ask, deliver, connect };
}

describe("a project's connection to Cloudflare", () => {
	it("asks Cloudflare whether the token reads the account's issues, and refuses one that cannot", async () => {
		const { ask, cloudflare } = await deployment();
		const refused = await ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: ACCOUNT,
			api_token: "a-token-that-cannot",
		});
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ code: "invalid_value", attr: "api_token" });
		expect(String(refused.body.detail)).toContain("Workers Observability Read");
		expect(String(refused.body.detail)).not.toContain("a-token-that-cannot");
		expect(cloudflare.asked).toEqual([`/client/v4${issuePath}`]);
		expect((await ask("GET", "/v0/error_tracking/cloudflare")).status).toBe(404);
	});

	it("keeps the token and the secret sealed, answers neither, and makes a secret where none is given", async () => {
		const { ask, issues } = await deployment();
		const made = await ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: ACCOUNT,
			api_token: TOKEN,
		});
		expect(made.status).toBe(200);
		expect(made.body).toMatchObject({
			account_id: ACCOUNT,
			webhook_url: "https://plovent.example.com/v0/error_tracking/cloudflare/webhook",
			api_token_set: true,
			webhook_secret_set: true,
			last_delivery_at: null,
			last_error: null,
		});
		expect(String(made.body.webhook_secret)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(made.body).not.toHaveProperty("api_token");
		const sealed = issues.cloudflare.held?.sealed ?? "";
		expect(sealed.startsWith("v1.")).toBe(true);
		expect(sealed).not.toContain(TOKEN);
		const read = await ask("GET", "/v0/error_tracking/cloudflare");
		expect(read.body).not.toHaveProperty("webhook_secret");
		expect(read.body).not.toHaveProperty("api_token");
		// A secret given is the secret kept, and never answered.
		const given = await ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: ACCOUNT,
			api_token: TOKEN,
			webhook_secret: SECRET,
		});
		expect(given.body).not.toHaveProperty("webhook_secret");
		expect(given.body.created_at).toBe(made.body.created_at);
	});

	it("keeps the destination's secret when set again without one, a new token and all", async () => {
		const { ask, connect, deliver } = await deployment();
		await connect();
		const again = await ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: ACCOUNT,
			api_token: TOKEN,
		});
		expect(again.status).toBe(200);
		expect(again.body).not.toHaveProperty("webhook_secret");
		expect((await deliver(FIXTURES.webhook_test_message.body)).status).toBe(200);
	});

	it("refuses an account id that is none, and is not configured without ENCRYPTION_KEY", async () => {
		const { ask } = await deployment();
		const bad = await ask("PUT", "/v0/error_tracking/cloudflare", {
			account_id: "not-an-account",
			api_token: TOKEN,
		});
		expect(bad).toMatchObject({ status: 400, body: { attr: "account_id" } });
		const keyless = await deployment({ box: false });
		const none = await keyless.connect();
		expect(none).toMatchObject({ status: 404, body: { code: "not_configured" } });
	});

	it("is removed, and then is none", async () => {
		const { ask, connect } = await deployment();
		await connect();
		expect((await ask("DELETE", "/v0/error_tracking/cloudflare")).status).toBe(204);
		expect((await ask("GET", "/v0/error_tracking/cloudflare")).status).toBe(404);
		expect((await ask("DELETE", "/v0/error_tracking/cloudflare")).status).toBe(404);
	});

	it("needs project:write to set, and project:read to read", async () => {
		const { ask } = await deployment();
		const reader = await ask("POST", "/v0/tokens", {
			label: "reader",
			scopes: ["error_tracking:read"],
		});
		const token = reader.body.token as string;
		const as = { authorization: `Bearer ${token}` };
		expect((await ask("GET", "/v0/error_tracking/cloudflare", undefined, as)).status).toBe(403);
		expect(
			(
				await ask(
					"PUT",
					"/v0/error_tracking/cloudflare",
					{ account_id: ACCOUNT, api_token: TOKEN },
					as,
				)
			).status,
		).toBe(403);
	});
});

describe("Cloudflare's deliveries", () => {
	it("are refused without the connection's secret, and with another", async () => {
		const { connect, deliver, captured } = await deployment();
		expect((await deliver(FIXTURES.webhook_issue_start.body)).status).toBe(404);
		await connect();
		const missing = await deliver(FIXTURES.webhook_issue_start.body, null);
		expect(missing).toMatchObject({ status: 401, body: { code: "unauthorized" } });
		expect((await deliver(FIXTURES.webhook_issue_start.body, `${SECRET}x`)).status).toBe(401);
		expect(captured).toEqual([]);
	});

	it("answer the destination's test message, and pass another alert over", async () => {
		const { connect, deliver, captured } = await deployment();
		await connect();
		expect(await deliver(FIXTURES.webhook_test_message.body)).toEqual({
			status: 200,
			body: { status: "ok", test: true },
		});
		expect(
			await deliver({ ...FIXTURES.webhook_issue_start.body, alert_type: "workers_usage_alert" }),
		).toEqual({ status: 200, body: { status: "ignored", alert_type: "workers_usage_alert" } });
		expect((await deliver("{not json")).status).toBe(400);
		expect((await deliver({ hello: "there" })).status).toBe(400);
		expect(captured).toEqual([]);
	});

	it("record an issue's start, then each of its occurrences under the span's person and session", async () => {
		const { connect, deliver, captured, issues, ask } = await deployment();
		await connect();
		const delivered = await deliver(FIXTURES.webhook_issue_start.body);
		expect(delivered).toEqual({
			status: 200,
			body: {
				status: "ok",
				issue_id: ISSUE,
				state: "start",
				duplicate: false,
				occurrences: { read: 2, recorded: 2, pages: 1, error: null },
			},
		});
		expect(captured.map((event) => event.event)).toEqual([
			"$cloudflare_issue",
			"$cloudflare_issue_occurrence",
			"$cloudflare_issue_occurrence",
		]);
		const [issue, ...occurrences] = captured;
		expect(issue?.distinct_id).toBe(`cloudflare-issue:${ISSUE}`);
		expect(issue?.properties).toMatchObject({
			$cloudflare_issue_count: 2,
			$process_person_profile: false,
		});
		for (const occurrence of occurrences) {
			expect(occurrence.distinct_id).toBe("plovent-probe-visitor");
			expect(occurrence.properties).toMatchObject({
				$session_id: "plovent-probe-session",
				$cloudflare_issue_id: ISSUE,
				$cloudflare_worker: "plovent-issues-probe",
				$cloudflare_status_code: 500,
			});
		}
		expect([...issues.cloudflare.rows.keys()].sort()).toEqual([
			"01M4GQJFHX0000000000000003",
			"01M4GQJHSJ0000000000000003",
		]);
		const read = await ask("GET", "/v0/error_tracking/cloudflare");
		expect(read.body.last_delivery_at).toBe("2026-10-09T17:00:00Z");
	});

	it("record an issue once however often Cloudflare sends it, and each occurrence once", async () => {
		const { connect, deliver, captured } = await deployment();
		await connect();
		await deliver(FIXTURES.webhook_issue_start.body);
		const again = await deliver(FIXTURES.webhook_issue_start.body);
		expect(again.body).toMatchObject({
			duplicate: true,
			occurrences: { read: 2, recorded: 0, pages: 1, error: null },
		});
		expect(captured).toHaveLength(3);
		// The issue's end is another delivery: recorded, its occurrences not again.
		const ended = await deliver({
			...FIXTURES.webhook_issue_start.body,
			alert_event: "ALERT_STATE_EVENT_END",
		});
		expect(ended.body).toMatchObject({ state: "end", duplicate: false });
		expect(captured.map((event) => event.event)).toEqual([
			"$cloudflare_issue",
			"$cloudflare_issue_occurrence",
			"$cloudflare_issue_occurrence",
			"$cloudflare_issue",
		]);
	});

	it("read occurrences page after page, by Cloudflare's cursor", async () => {
		const { connect, deliver, captured, cloudflare } = await deployment();
		const [newest, older] = FIXTURES.occurrences_result;
		cloudflare.pages = new Map([
			["", { result: [newest], result_info: { cursor: "next page" } }],
			["cursor=next%20page", { result: [older] }],
		]);
		await connect();
		const delivered = await deliver(FIXTURES.webhook_issue_start.body);
		expect(delivered.body.occurrences).toEqual({ read: 2, recorded: 2, pages: 2, error: null });
		expect(cloudflare.asked.slice(-2)).toEqual([
			`/client/v4${occurrencesPath}`,
			`/client/v4${occurrencesPath}?cursor=next%20page`,
		]);
		expect(captured.filter((event) => event.event === "$cloudflare_issue_occurrence")).toHaveLength(
			2,
		);
	});

	it("note Cloudflare's refusal to read occurrences on the connection, and still record the issue", async () => {
		const { connect, deliver, captured, cloudflare, ask } = await deployment();
		await connect();
		cloudflare.refuse = 403;
		const delivered = await deliver(FIXTURES.webhook_issue_start.body);
		expect(delivered.status).toBe(200);
		expect(delivered.body.occurrences).toEqual({
			read: 0,
			recorded: 0,
			pages: 1,
			error: "Cloudflare answered 403: Authentication error (code 10000)",
		});
		expect(captured.map((event) => event.event)).toEqual(["$cloudflare_issue"]);
		const read = await ask("GET", "/v0/error_tracking/cloudflare");
		expect(read.body).toMatchObject({
			last_error: "Cloudflare answered 403: Authentication error (code 10000)",
			last_error_at: "2026-10-09T17:00:00Z",
		});
		// The next delivery reads them, and the error is gone.
		cloudflare.refuse = undefined;
		await deliver({ ...FIXTURES.webhook_issue_start.body, alert_correlation_id: "another" });
		expect((await ask("GET", "/v0/error_tracking/cloudflare")).body.last_error).toBeNull();
		expect(captured.filter((event) => event.event === "$cloudflare_issue_occurrence")).toHaveLength(
			2,
		);
	});

	it("give the claim back where the issue cannot be recorded, so Cloudflare's retry is a first", async () => {
		const failing = await deployment({ capture: "fails" });
		await failing.connect();
		const refused = await failing.deliver(FIXTURES.webhook_issue_start.body);
		expect(refused).toMatchObject({ status: 503, body: { code: "not_recorded" } });
		expect(failing.issues.cloudflare.deliveries.size).toBe(0);
	});

	it("read occurrences after the answer, where the Worker lets work outlive it", async () => {
		const { connect, deliver, captured } = await deployment();
		await connect();
		const pending: Array<Promise<unknown>> = [];
		const delivered = await deliver(FIXTURES.webhook_issue_start.body, SECRET, {
			waitUntil: (promise) => void pending.push(promise),
		});
		expect(delivered.body.occurrences).toBe("reading");
		await Promise.all(pending);
		expect(captured.filter((event) => event.event === "$cloudflare_issue_occurrence")).toHaveLength(
			2,
		);
	});
});

describe("Cloudflare's deliveries, read as queued jobs and followed", () => {
	it("queue one read a first delivery, none a retried one, and read it as a delivery would", async () => {
		const { connect, deliver, captured, issues, deps } = await deployment();
		await connect();
		const queued: Array<[CloudflareReadJob, number]> = [];
		const queue = async (job: CloudflareReadJob, delay: number) => {
			queued.push([job, delay]);
		};
		const withQueue = { cloudflare: { ...deps, queue } };
		const first = await deliver(FIXTURES.webhook_issue_start.body, SECRET, withQueue);
		expect(first.body).toMatchObject({ status: "ok", duplicate: false, occurrences: "queued" });
		const again = await deliver(FIXTURES.webhook_issue_start.body, SECRET, withQueue);
		expect(again.body).toMatchObject({ duplicate: true, occurrences: "queued" });
		expect(queued).toHaveLength(1);
		const [job, delay] = queued[0] as [CloudflareReadJob, number];
		expect([job.kind, job.project, job.started_at, delay]).toEqual([
			"cloudflare_read",
			"test",
			NOW,
			0,
		]);
		expect(captured.map((event) => event.event)).toEqual(["$cloudflare_issue"]);

		// Run: its occurrences recorded, and read again while new ones came.
		const ran = await runCloudflareRead(job, issues, deps, NOW + 1000);
		expect(ran.read).toMatchObject({ read: 2, recorded: 2, error: null });
		expect(ran.again).toMatchObject({ last_new_at: NOW + 1000 });
		// None new since: read again within the quarter hour, not after.
		const quiet = await runCloudflareRead(
			ran.again as CloudflareReadJob,
			issues,
			deps,
			NOW + 60_000,
		);
		expect(quiet.read?.recorded).toBe(0);
		expect(quiet.again).toMatchObject({ last_new_at: NOW + 1000 });
		const done = await runCloudflareRead(
			quiet.again as CloudflareReadJob,
			issues,
			deps,
			NOW + 1000 + CLOUDFLARE_POLL_QUIET_MS,
		);
		expect(done.again).toBeNull();
	});

	it("stop following where Cloudflare refuses, or the connection is gone", async () => {
		const { connect, issues, cloudflare, deps, ask } = await deployment();
		await connect();
		const job: CloudflareReadJob = {
			kind: "cloudflare_read",
			project: "test",
			alert: (
				readCloudflareDelivery(FIXTURES.webhook_issue_start.body) as {
					alert: CloudflareReadJob["alert"];
				}
			).alert,
			started_at: NOW,
			last_new_at: NOW,
		};
		cloudflare.refuse = 403;
		const refused = await runCloudflareRead(job, issues, deps, NOW);
		expect(refused.again).toBeNull();
		expect(refused.read?.error).toMatch(/403/u);
		await ask("DELETE", "/v0/error_tracking/cloudflare");
		expect(await runCloudflareRead(job, issues, deps, NOW)).toEqual({ read: null, again: null });
	});

	it("give the claim back where the read can't be queued, so Cloudflare's retry is a first", async () => {
		const { connect, deliver, deps } = await deployment();
		await connect();
		const failing = {
			cloudflare: {
				...deps,
				queue: async () => {
					throw new Error("queue down");
				},
			},
		};
		const refused = await deliver(FIXTURES.webhook_issue_start.body, SECRET, failing);
		expect([refused.status, refused.body.code]).toEqual([503, "not_queued"]);
		const retried = await deliver(FIXTURES.webhook_issue_start.body);
		expect(retried.body.duplicate).toBe(false);
	});
});

describe("the Worker's errors, joined", () => {
	it("are listed by session, by person, by issue and since a time", async () => {
		const { connect, deliver, ask } = await deployment();
		await connect();
		await deliver(FIXTURES.webhook_issue_start.body);
		const bySession = await ask(
			"GET",
			"/v0/error_tracking/cloudflare/occurrences?session_id=plovent-probe-session",
		);
		expect((bySession.body.results as Json[]).map((one) => one.id)).toEqual([
			"01M4GQJHSJ0000000000000003",
			"01M4GQJFHX0000000000000003",
		]);
		expect((bySession.body.results as Json[])[0]).toMatchObject({
			issue_id: ISSUE,
			error: "Error: plovent probe: a logged error",
			distinct_id: "plovent-probe-visitor",
			ray_id: "a47eb9ab6e0fc481",
			trace_id: "09bb0520c96c5d74d84770f323da8fe0",
			status: 500,
			search: ["a47eb9ab6e0fc481", "09bb0520c96c5d74d84770f323da8fe0"],
		});
		const byPerson = await ask(
			"GET",
			"/v0/error_tracking/cloudflare/occurrences?distinct_id=someone,plovent-probe-visitor&limit=1",
		);
		expect(byPerson.body.results).toHaveLength(1);
		const none = await ask("GET", "/v0/error_tracking/cloudflare/occurrences?issue_id=another");
		expect(none.body.results).toEqual([]);
		expect((await ask("GET", "/v0/error_tracking/cloudflare/occurrences?limit=0")).status).toBe(
			400,
		);
		expect(
			(await ask("GET", "/v0/error_tracking/cloudflare/occurrences?since=yesterday")).status,
		).toBe(400);
	});

	it("are joined into an issue's answer, by its latest occurrence's session or person", async () => {
		const { connect, deliver, ask, issues } = await deployment();
		await connect();
		await deliver(FIXTURES.webhook_issue_start.body);
		const item = (fingerprint: string, occurrence: LinkItem["occurrence"]): LinkItem => ({
			fingerprint,
			newIssueId: uuidV7(NOW),
			name: `Error ${fingerprint}`,
			description: "boom",
			firstSeen: NOW,
			...(occurrence ? { occurrence } : {}),
		});
		const [inSession, ofPerson, elsewhere] = await issues.link(
			[
				item("a", { session_id: "plovent-probe-session" }),
				item("b", { distinct_id: "plovent-probe-visitor", session_id: "another" }),
				item("c", { session_id: "another" }),
			],
			NOW,
		);
		const issueOf = async (id: string | undefined) =>
			(await ask("GET", `/v0/error_tracking/issues/${id}`)).body.cloudflare as Json;
		const joined = (await issueOf(inSession?.issueId)).server_occurrences as Json[];
		expect(joined.map((one) => [one.id, one.matched_by])).toEqual([
			["01M4GQJHSJ0000000000000003", "session"],
			["01M4GQJFHX0000000000000003", "session"],
		]);
		const byPerson = (await issueOf(ofPerson?.issueId)).server_occurrences as Json[];
		expect(byPerson.map((one) => one.matched_by)).toEqual(["person", "person"]);
		expect(await issueOf(elsewhere?.issueId)).not.toHaveProperty("server_occurrences");
	});

	it("are joined by the request an exception came from first, its Ray ID with or without the data centre", async () => {
		const { connect, deliver, ask, issues } = await deployment();
		await connect();
		await deliver(FIXTURES.webhook_issue_start.body);
		const [same] = await issues.link(
			[
				{
					fingerprint: "ray",
					newIssueId: uuidV7(NOW),
					name: "Error ray",
					description: "boom",
					firstSeen: NOW,
					occurrence: { session_id: "elsewhere", ray_id: "A47EB99CDC207AC0-LHR" },
				},
			],
			NOW,
		);
		const view = await ask("GET", `/v0/error_tracking/issues/${same?.issueId}`);
		const joined = (view.body.cloudflare as Json).server_occurrences as Json[];
		expect(joined.map((one) => [one.id, one.matched_by])).toEqual([
			["01M4GQJFHX0000000000000003", "ray_id"],
		]);
		const listed = await ask("GET", "/v0/error_tracking/cloudflare/occurrences");
		expect((listed.body.results as Json[]).length).toBe(2);
	});

	it("are in a recording's Cloudflare view, by its session, their Ray IDs among what to search", async () => {
		const session = "0199a1b2-0000-7000-8000-0000000000aa";
		const objects = new Map<string, Uint8Array>();
		const store: RecordingStore = {
			put: async (key, bytes) => void objects.set(key, bytes),
			get: async (key) => objects.get(key) ?? null,
			list: async (prefix) =>
				[...objects.keys()]
					.filter((key) => key.startsWith(prefix))
					.sort()
					.map((key) => ({ key, uploaded: NOW - 60_000 })),
			delete: async (keys) => {
				for (const key of keys) objects.delete(key);
			},
		};
		objects.set(
			recordingBlockKey("30d", "test", session, NOW - 120_000, NOW - 60_000, "a".repeat(32)),
			await compressBlock(`["w",{"type":4,"timestamp":${NOW - 110_000}}]\n`),
		);
		const recordings: Recordings = {
			store,
			rows: { send: async () => {} } as unknown as Recordings["rows"],
			hide: async () => ({}),
		};
		const { connect, deliver, ask, cloudflare } = await deployment({ api: { recordings } });
		cloudflare.pages = new Map([
			[
				"",
				{
					result: FIXTURES.occurrences_result.map((one) => ({
						...one,
						context: { user: "plovent-probe-visitor", session },
					})),
				},
			],
		]);
		await connect();
		await deliver(FIXTURES.webhook_issue_start.body);
		const view = await ask("GET", `/v0/recordings/${session}/cloudflare`);
		expect(view.status).toBe(200);
		expect((view.body.occurrences as Json[]).map((one) => one.ray_id)).toEqual([
			"a47eb9ab6e0fc481",
			"a47eb99cdc207ac0",
		]);
		expect(view.body.search).toEqual([session, "a47eb9ab6e0fc481", "a47eb99cdc207ac0"]);
		// The traces view in the connection's own account.
		expect(view.body.traces).toBe(`https://dash.cloudflare.com/${ACCOUNT}/observability/traces`);
	});
});

describe("the Worker's logs for an issue's requests, read for its diagnosis", () => {
	it("asks Workers Observability by Ray ID without the data centre, and reads each line, a structured one's fields too", async () => {
		const box = await secretBox(KEY);
		const store = memoryIssueStore();
		await store.putCloudflareConnection({
			account_id: ACCOUNT,
			sealed: await box.seal(
				{ api_token: TOKEN, webhook_secret: SECRET },
				cloudflareSealedFor("test"),
			),
			created_at: NOW,
			updated_at: NOW,
			last_delivery_at: null,
			last_error: null,
			last_error_at: null,
		});
		const asked: Array<{ url: string; auth: string | null; body: Json }> = [];
		const fetch = async (url: string, init?: RequestInit) => {
			asked.push({
				url,
				auth: new Headers(init?.headers).get("authorization"),
				body: JSON.parse(String(init?.body)) as Json,
			});
			// As plovent-test's logs answered 2026-11-08.
			return Response.json({
				success: true,
				result: {
					events: {
						count: 2,
						events: [
							{
								$metadata: { rayId: "8f00000000000002", level: "warn", message: "" },
								$workers: { scriptName: "shop-api" },
								source: { level: "warn", msg: "D1 slow" },
								timestamp: NOW + 5,
								dataset: "cloudflare-workers",
							},
							{
								$metadata: {
									rayId: "8f00000000000002",
									traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
									level: "info",
									message: "POST /order",
								},
								$workers: { scriptName: "shop-api", outcome: "exception" },
								timestamp: NOW,
								dataset: "cloudflare-workers",
							},
						],
					},
				},
			});
		};
		const logs = await readWorkerLogs(
			"test",
			store,
			{ box, fetch, apiBase: API },
			["8F00000000000002-LHR", "8f00000000000002"],
			NOW,
		);
		expect(asked).toHaveLength(1);
		expect(asked[0]?.url).toBe(`${API}/accounts/${ACCOUNT}/workers/observability/telemetry/query`);
		expect(asked[0]?.auth).toBe(`Bearer ${TOKEN}`);
		expect(asked[0]?.body).toMatchObject({
			view: "events",
			timeframe: { from: NOW - 30 * 60_000, to: NOW + 30 * 60_000 },
			parameters: {
				filters: [
					{ key: "$metadata.rayId", operation: "eq", type: "string", value: "8f00000000000002" },
				],
				filterCombination: "or",
			},
		});
		expect(logs).toEqual([
			{
				at: new Date(NOW).toISOString(),
				ray_id: "8f00000000000002",
				trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
				worker: "shop-api",
				level: "info",
				message: "POST /order",
				outcome: "exception",
			},
			{
				at: new Date(NOW + 5).toISOString(),
				ray_id: "8f00000000000002",
				trace_id: null,
				worker: "shop-api",
				level: "warn",
				message: '{"level":"warn","msg":"D1 slow"}',
				outcome: null,
			},
		]);
	});

	it("reads none without a connection, a box, a Ray ID, or where Cloudflare refuses", async () => {
		const box = await secretBox(KEY);
		const store = memoryIssueStore();
		const refuse = async () => new Response("no", { status: 403 });
		expect(await readWorkerLogs("test", store, { box, fetch: refuse }, ["8f01"], NOW)).toBeNull();
		await store.putCloudflareConnection({
			account_id: ACCOUNT,
			sealed: await box.seal(
				{ api_token: TOKEN, webhook_secret: SECRET },
				cloudflareSealedFor("test"),
			),
			created_at: NOW,
			updated_at: NOW,
			last_delivery_at: null,
			last_error: null,
			last_error_at: null,
		});
		expect(
			await readWorkerLogs("test", store, { box: null, fetch: refuse }, ["8f01"], NOW),
		).toBeNull();
		expect(await readWorkerLogs("test", store, { box, fetch: refuse }, [], NOW)).toBeNull();
		expect(await readWorkerLogs("test", store, { box, fetch: refuse }, ["8f01"], NOW)).toBeNull();
		// Sealed for another project: does not open here.
		expect(await readWorkerLogs("other", store, { box, fetch: refuse }, ["8f01"], NOW)).toBeNull();
	});
});

describe("the Worker's traces for an issue's requests, read for its diagnosis", () => {
	const ORDER = "4bf92f3577b34da6a3ce929d0e0e4736";
	const OTHER = "0af7651916cd43dd8448eb211c80319c";

	async function connected() {
		const box = await secretBox(KEY);
		const store = memoryIssueStore();
		await store.putCloudflareConnection({
			account_id: ACCOUNT,
			sealed: await box.seal(
				{ api_token: TOKEN, webhook_secret: SECRET },
				cloudflareSealedFor("test"),
			),
			created_at: NOW,
			updated_at: NOW,
			last_delivery_at: null,
			last_error: null,
			last_error_at: null,
		});
		return { box, store };
	}

	/** A span as Workers Observability's events carry one, by its API reference's fields. */
	const span = (traceId: string, meta: Json) => ({
		$metadata: { traceId, spanId: "b7ad6b7169203331", type: "span", ...meta },
		$workers: { scriptName: "shop-api", traceId },
		timestamp: NOW,
		dataset: "cloudflare-workers",
	});

	it("asks by trace id, and gives each trace's failed spans and the longest of the rest, its logs left out", async () => {
		const { box, store } = await connected();
		const asked: Json[] = [];
		const fetch = async (_url: string, init?: RequestInit) => {
			asked.push(JSON.parse(String(init?.body)) as Json);
			return Response.json({
				success: true,
				result: {
					events: {
						events: [
							span(ORDER, {
								spanName: "fetch",
								startTime: NOW,
								duration: 5_020,
								spanStatus: "unset",
								traceDuration: 5_030,
							}),
							span(ORDER, {
								spanName: "d1_exec",
								startTime: NOW + 12,
								duration: 5_000,
								spanStatus: "error",
								spanStatusMessage: "D1_ERROR: query timed out",
							}),
							span(ORDER, { spanName: "kv_get", startTime: NOW + 2, duration: 3 }),
							// A failed fetch out: its status says so.
							span(ORDER, {
								spanName: "fetch",
								startTime: NOW + 5_020,
								duration: 8,
								statusCode: 503,
							}),
							// A log line of the trace: not a span.
							{
								$metadata: { traceId: ORDER, level: "error", message: "boom" },
								timestamp: NOW,
							},
							// Not asked for.
							span("ffffffffffffffffffffffffffffffff", { spanName: "fetch", duration: 1 }),
							"not an event",
						],
					},
				},
			});
		};
		const traces = await readWorkerTraces(
			"test",
			store,
			{ box, fetch, apiBase: API },
			[ORDER.toUpperCase(), OTHER, "not a trace id", "0".repeat(32)],
			NOW,
		);
		expect(asked[0]).toMatchObject({
			view: "events",
			timeframe: { from: NOW - 30 * 60_000, to: NOW + 30 * 60_000 },
			parameters: {
				filters: [
					{ key: "$metadata.traceId", operation: "eq", type: "string", value: ORDER },
					{ key: "$metadata.traceId", operation: "eq", type: "string", value: OTHER },
				],
				filterCombination: "or",
			},
		});
		// OTHER had no span read: not sampled, or gone.
		expect(traces).toEqual([
			{
				trace_id: ORDER,
				spans: 4,
				duration_ms: 5_030,
				failed: [
					{
						name: "d1_exec",
						worker: "shop-api",
						offset_ms: 12,
						duration_ms: 5_000,
						status: "error",
						error: "D1_ERROR: query timed out",
					},
					{
						name: "fetch",
						worker: "shop-api",
						offset_ms: 5_020,
						duration_ms: 8,
						status: null,
						error: "status 503",
					},
				],
				slowest: [
					{
						name: "fetch",
						worker: "shop-api",
						offset_ms: 0,
						duration_ms: 5_020,
						status: "unset",
						error: null,
					},
					{
						name: "kv_get",
						worker: "shop-api",
						offset_ms: 2,
						duration_ms: 3,
						status: null,
						error: null,
					},
				],
			},
		]);
	});

	it("reads none without a trace id, a connection, or where Cloudflare refuses", async () => {
		const { box, store } = await connected();
		const refuse = async () => new Response("no", { status: 403 });
		expect(await readWorkerTraces("test", store, { box, fetch: refuse }, [], NOW)).toBeNull();
		expect(await readWorkerTraces("test", store, { box, fetch: refuse }, [ORDER], NOW)).toBeNull();
		expect(
			await readWorkerTraces("test", memoryIssueStore(), { box, fetch: refuse }, [ORDER], NOW),
		).toBeNull();
	});

	it("links the traces view in the account, or the one the dashboard asks for", () => {
		expect(cloudflareTracesUrl(ACCOUNT)).toBe(
			`https://dash.cloudflare.com/${ACCOUNT}/observability/traces`,
		);
		expect(cloudflareTracesUrl(null)).toBe(
			"https://dash.cloudflare.com/?to=/:account/observability/traces",
		);
		expect(cloudflareTracesUrl("not-an-account")).toBe(
			"https://dash.cloudflare.com/?to=/:account/observability/traces",
		);
	});
});
