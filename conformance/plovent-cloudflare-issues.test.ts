/**
 * Cloudflare Workers Issues into Plovent's tables, end to end in process: a
 * Worker's error, as Cloudflare's Issues automation delivers it and its
 * occurrences API answers it (captured live on 2026-10-09, undocumented
 * then: `@plovent/error-tracking`'s `fixtures/cloudflare-issues.json`),
 * through Plovent's own router and ingest. Each occurrence lands as an event
 * under the person and session `@plovent/worker` put on the request's span,
 * the same person the browser's own events in that session have, and once
 * however often Cloudflare delivers it (API.md §5.22). A person who signed
 * in is named to Cloudflare by their anonymous id alone, found again through
 * Plovent's merge, and an erasure leaves nothing in Plovent that leads from
 * that id or their sessions back to them (§7.4, research/dpa-erasure.md).
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import type { People } from "../packages/api/src/people.ts";
import {
	type CloudflareEvent,
	cloudflareUuid,
	memoryIssueStore,
	uuidV7,
} from "../packages/error-tracking/src/index.ts";
import { type IngestDeps, ingest, personIdFor } from "../packages/ingest/src/index.ts";
import type { PersonDO } from "../packages/person/src/do.ts";
import { findPerson, requestErasure } from "../packages/person/src/erase.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { secretBox } from "../packages/secrets/src/secrets.ts";

const FIXTURES = JSON.parse(
	readFileSync(
		new URL("../packages/error-tracking/src/fixtures/cloudflare-issues.json", import.meta.url)
			.pathname,
		"utf8",
	),
) as {
	webhook_issue_start: { body: Record<string, unknown> };
	issues_list_result: unknown[];
	occurrences_result: unknown[];
};

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_cloudflare_issues";
const PROJECT = "p1";
const NOW = Date.parse("2026-10-09T17:00:00Z");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SECRET = "a-webhook-secret-long-enough";
const VISITOR = "plovent-probe-visitor";
const SESSION = "plovent-probe-session";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i * 11 + 5)));

/** A deployment in memory: the router, ingest, the issues object, and Cloudflare's API answering as it did. */
async function deployment(answered: unknown[] = FIXTURES.occurrences_result) {
	const issues = memoryIssueStore();
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => NOW },
	};
	/** As the Worker captures Cloudflare's events: a batch its SDKs would send, each event's uuid kept. */
	const capture = async (events: readonly CloudflareEvent[]) => {
		const ingested = await ingest(
			{
				token: TOKEN,
				events: events.map((event) => ({
					event: event.event,
					uuid: event.uuid,
					distinct_id: event.distinct_id,
					properties: event.properties,
					timestamp: event.timestamp,
				})),
				sent_at: null,
				bytes: JSON.stringify(events).length,
			},
			deps,
		);
		if (ingested.unsent > 0) throw new Error(`${ingested.unsent} did not land`);
	};
	const cloudflare = async (url: string) => {
		const path = new URL(url).pathname;
		const result = path.endsWith("/occurrences") ? answered : FIXTURES.issues_list_result;
		return Response.json({ success: true, errors: [], result });
	};
	/**
	 * The person cells as an erasure reaches them, in Durable Object pools in
	 * a deployment, and the API's people erased by `requestErasure`, error
	 * tracking forgotten with them, as the deployment wires it.
	 */
	const PERSON = {
		getByName: () => ({
			lookup: (cell: string, distinctId: string) => objects.get(PROJECT, cell).lookup(distinctId),
			read: (cell: string) => objects.get(PROJECT, cell).read(),
			describe: async (cell: string) => objects.describe(cell),
			erase: async (cell: string) => objects.erase(cell),
		}),
	} as unknown as DurableObjectNamespace<PersonDO>;
	const people: People = {
		byDistinctId: async () => null,
		byId: async () => null,
		erase: (distinctId) =>
			requestErasure({ PERSON, PROJECT_ID: PROJECT }, distinctId, {
				now: () => NOW,
				issues: async (_project, distinctIds) => ({ ...(await issues.eraseVisitors(distinctIds)) }),
			}),
		erasures: async () => null,
	};
	const call = async (
		method: string,
		path: string,
		body: unknown,
		headers: Record<string, string>,
	) => {
		const response = await handleApi(
			new Request(`https://plovent.example.test${path}`, {
				method,
				headers: { "content-type": "application/json", ...headers },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
			{
				issues,
				people,
				now: () => NOW,
				cloudflare: { box: await secretBox(KEY), fetch: cloudflare, capture },
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	return { sink, deps, call, issues, PERSON };
}

const properties = (event: { properties: string }) =>
	JSON.parse(event.properties) as Record<string, unknown>;

describe("a Worker's errors, from Cloudflare's Issues into Plovent's tables", () => {
	it("land as events under the browser's person and session, and once however often they come", async () => {
		const { sink, deps, call } = await deployment();
		// The browser's own pageview in the session, before the request that failed.
		await ingest(
			{
				token: TOKEN,
				events: [
					{
						event: "$pageview",
						distinct_id: VISITOR,
						properties: { $session_id: SESSION, $current_url: "https://shop.example.test/" },
						timestamp: "2026-10-09T16:22:30.000Z",
					},
				],
				sent_at: null,
				bytes: 200,
			},
			deps,
		);
		const connected = await call(
			"PUT",
			"/v0/error_tracking/cloudflare",
			{ account_id: ACCOUNT, api_token: "a-token-that-reads", webhook_secret: SECRET },
			{ authorization: `Bearer ${ADMIN}` },
		);
		expect(connected.status).toBe(200);
		const delivered = await call(
			"POST",
			"/v0/error_tracking/cloudflare/webhook",
			FIXTURES.webhook_issue_start.body,
			{
				"cf-webhook-auth": SECRET,
			},
		);
		expect(delivered.body).toMatchObject({
			status: "ok",
			duplicate: false,
			occurrences: { read: 2, recorded: 2 },
		});

		const pageview = sink.events.find((event) => event.event === "$pageview");
		const person = await personIdFor(PROJECT, VISITOR);
		expect(pageview?.person_id).toBe(person);

		const issue = sink.events.find((event) => event.event === "$cloudflare_issue");
		expect(issue).toMatchObject({
			distinct_id: "cloudflare-issue:92b443ef-cd3f-43c6-8483-ca0e682f342b",
			event_id: await cloudflareUuid("issue:bdb2dc02-b5b8-4aed-8713-ca8f4416c1b7:start"),
			person_mode: "propertyless",
		});
		expect(properties(issue as { properties: string })).toMatchObject({
			$cloudflare_issue_title: "plovent probe: a logged error · at Object.fetch (probe.js)",
			$cloudflare_issue_count: 2,
			$cloudflare_alert_state: "start",
			$cloudflare_workers: ["plovent-issues-probe"],
		});

		const occurrences = sink.events.filter(
			(event) => event.event === "$cloudflare_issue_occurrence",
		);
		expect(occurrences.map((event) => event.event_id)).toEqual([
			await cloudflareUuid("occurrence:01M4GQJHSJ0000000000000003"),
			await cloudflareUuid("occurrence:01M4GQJFHX0000000000000003"),
		]);
		for (const occurrence of occurrences) {
			expect(occurrence).toMatchObject({
				distinct_id: VISITOR,
				person_id: person,
				session_id: SESSION,
				person_mode: "propertyless",
				lib: "plovent-cloudflare-issues",
			});
		}
		expect(occurrences[0]?.timestamp).toBe(1791562958642);
		expect(properties(occurrences[0] as { properties: string })).toMatchObject({
			$cloudflare_error_message: "plovent probe: a logged error",
			$cloudflare_worker: "plovent-issues-probe",
			$cloudflare_worker_version: "784546f0-694d-4088-b351-ffb7c8e16aae",
			$cf_ray: "a47eb9ab6e0fc481",
			$trace_id: "09bb0520c96c5d74d84770f323da8fe0",
			$cloudflare_status_code: 500,
			$cloudflare_url: "https://plovent-issues-probe.<subdomain>.workers.dev/logged",
			$cloudflare_country: "CA",
		});

		// Cloudflare's retry: claimed already, its occurrences all kept, nothing more lands.
		const stored = sink.events.length;
		const again = await call(
			"POST",
			"/v0/error_tracking/cloudflare/webhook",
			FIXTURES.webhook_issue_start.body,
			{
				"cf-webhook-auth": SECRET,
			},
		);
		expect(again.body).toMatchObject({ duplicate: true, occurrences: { recorded: 0 } });
		expect(sink.events).toHaveLength(stored);
	});
});

describe("a person who signed in, as Cloudflare names them, and erased", () => {
	/** Their browser's anonymous id (version 4), merged into their person when they signed in. */
	const ANONYMOUS = "0b3f9a2e-5c1d-4e8f-9a7b-2c4d6e8f0a1b";
	const EMAIL = "ada@example.com";
	const WORKER_SESSION = "01928f6e-7a3b-7c2d-9e4f-5a6b7c8d9e0f";
	const BROWSER_SESSION = "01928f6e-9b4c-7d5e-8f60-7b8c9d0e1f2a";
	const ADMIN_AUTH = { authorization: `Bearer ${ADMIN}` };
	/** Cloudflare's occurrences as `@plovent/worker` names their visitor now: random ids only. */
	const opaque = (FIXTURES.occurrences_result as Array<Record<string, unknown>>).map((one) => ({
		...one,
		context: { user: ANONYMOUS, session: WORKER_SESSION },
	}));
	/** Another of the issue's alerts: a new delivery, which reads its occurrences again. */
	const anotherAlert = {
		...FIXTURES.webhook_issue_start.body,
		alert_correlation_id: "5c2d1e0f-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
		data: {
			...(FIXTURES.webhook_issue_start.body.data as Record<string, unknown>),
			state_correlation_id: "5c2d1e0f-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
		},
	};

	it("lands their Worker's errors on them by that id alone, joins them to their issue, and an erasure cuts every link", async () => {
		const { sink, deps, call, issues, PERSON } = await deployment(opaque);
		const capture = (event: string, distinctId: string, properties: Record<string, unknown>) =>
			ingest(
				{
					token: TOKEN,
					events: [
						{ event, distinct_id: distinctId, properties, timestamp: "2026-10-09T16:20:00.000Z" },
					],
					sent_at: null,
					bytes: 300,
				},
				deps,
			);
		// Anonymous, then signed in: their anonymous id merged into their person.
		await capture("$pageview", ANONYMOUS, { $session_id: WORKER_SESSION });
		await capture("$identify", EMAIL, {
			$anon_distinct_id: ANONYMOUS,
			$session_id: WORKER_SESSION,
		});
		const theirs = sink.events.find((event) => event.event === "$identify")?.person_id;
		expect(theirs).toBeTruthy();
		// Their browser's error, in a later session: its issue's latest occurrence, under both their ids.
		const [made] = await issues.link(
			[
				{
					fingerprint: "checkout",
					newIssueId: uuidV7(NOW),
					name: "TypeError",
					description: "boom",
					firstSeen: NOW,
					occurrence: { distinct_id: EMAIL, anonymous_id: ANONYMOUS, session_id: BROWSER_SESSION },
				},
			],
			NOW,
		);
		const issue = made?.issueId as string;

		await call(
			"PUT",
			"/v0/error_tracking/cloudflare",
			{ account_id: ACCOUNT, api_token: "a-token-that-reads", webhook_secret: SECRET },
			ADMIN_AUTH,
		);
		const delivered = await call(
			"POST",
			"/v0/error_tracking/cloudflare/webhook",
			FIXTURES.webhook_issue_start.body,
			{ "cf-webhook-auth": SECRET },
		);
		expect(delivered.body).toMatchObject({ occurrences: { read: 2, recorded: 2 } });
		// The Worker's errors are theirs: the anonymous id is one of their person's ids.
		const occurrences = sink.events.filter(
			(event) => event.event === "$cloudflare_issue_occurrence",
		);
		expect(occurrences).toHaveLength(2);
		for (const occurrence of occurrences) {
			expect(occurrence).toMatchObject({
				distinct_id: ANONYMOUS,
				person_id: theirs,
				session_id: WORKER_SESSION,
			});
		}
		expect(JSON.stringify(occurrences)).not.toContain(EMAIL);

		// Their issue joins them by the anonymous id: the Worker's session is not their error's.
		const answered = await call("GET", `/v0/error_tracking/issues/${issue}`, undefined, ADMIN_AUTH);
		const cloudflare = answered.body.cloudflare as {
			"user.id": string;
			server_occurrences: Array<{ id: string; matched_by: string }>;
		};
		expect(cloudflare["user.id"]).toBe(ANONYMOUS);
		expect(cloudflare.server_occurrences.map((one) => [one.id, one.matched_by])).toEqual([
			["01M4GQJHSJ0000000000000003", "person"],
			["01M4GQJFHX0000000000000003", "person"],
		]);
		expect(JSON.stringify(cloudflare)).not.toContain(EMAIL);

		// Erased.
		const erased = await call("POST", "/v0/persons/erase", { distinct_id: EMAIL }, ADMIN_AUTH);
		expect(erased.status).toBe(200);
		const body = erased.body as {
			erased: { distinct_ids: string[] };
			person_ids: string[];
			issues: Record<string, number>;
			external: Array<Record<string, unknown>>;
		};
		expect(body.erased.distinct_ids).toEqual([ANONYMOUS, EMAIL]);
		expect(body.issues).toEqual({
			cloudflare_occurrences: 2,
			activity: 1,
			thresholds: 1,
			incidents: 1,
			diagnoses: 0,
		});
		// The Worker's occurrence events go with their other events: hidden and removed by their person ids.
		for (const occurrence of occurrences) expect(body.person_ids).toContain(occurrence.person_id);
		// What stays at Cloudflare, said: random ids, kept until they expire, leading to no one.
		expect(body.external).toEqual([
			expect.objectContaining({ where: "cloudflare", deletable: false }),
		]);

		// Nothing in Plovent leads from their ids or sessions to them.
		for (const id of [ANONYMOUS, EMAIL]) {
			expect((await findPerson(PERSON, PROJECT, id)).person_id).toBeNull();
		}
		expect(
			await issues.cloudflareOccurrences({
				distinct_ids: [ANONYMOUS, EMAIL],
				session_ids: [WORKER_SESSION, BROWSER_SESSION],
				limit: 10,
			}),
		).toEqual([]);
		expect((await issues.live([issue], NOW))[issue]?.activity).toMatchObject({
			session_id: null,
			distinct_id: null,
			anonymous_id: null,
		});
		const after = await call("GET", `/v0/error_tracking/issues/${issue}`, undefined, ADMIN_AUTH);
		expect(after.body.cloudflare).toBeUndefined();
		expect(JSON.stringify(after.body)).not.toContain(ANONYMOUS);

		// Cloudflare still has their occurrences, and alerts again: read, never recorded again.
		const stored = sink.events.length;
		const again = await call("POST", "/v0/error_tracking/cloudflare/webhook", anotherAlert, {
			"cf-webhook-auth": SECRET,
		});
		expect(again.body).toMatchObject({ duplicate: false, occurrences: { read: 2, recorded: 0 } });
		expect(
			sink.events.slice(stored).filter((event) => event.event === "$cloudflare_issue_occurrence"),
		).toEqual([]);
		expect(await issues.cloudflareOccurrences({ distinct_ids: [ANONYMOUS], limit: 10 })).toEqual(
			[],
		);
	});
});
