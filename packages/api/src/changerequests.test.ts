// Change requests (API.md §5.45) in workerd: the project's FlagsDO on
// Durable Object SQLite, beside the in-memory store the API's own tests stand
// on, held to one set of cases; then the whole approval flow through the API
// on the object itself. A request and its entry are kept together; a request
// is decided once; one that waits too long expires; one outlived by a change
// to its object fails; and an agent never decides one. Its call is kept whole
// only while it may be made: decided, whichever way, the object keeps of it
// what a reader is shown, in no table the people it named or its secrets.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	type ActivityNote,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	type RequestCall,
	type RequestDraft,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import type { People } from "./people.ts";
import { MemoryTokenStore } from "./tokens.ts";

let projects = 0;
const unique = () => `requests${++projects}x${Math.random().toString(36).slice(2)}`;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, unique())],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const AGENT: ActivityNote = {
	principal: { id: "oauth:u1", label: "an assistant" },
	template: "agent",
	limited: true,
	via: "mcp",
	tool: "set_flag_rollout",
	reason: "the fix held",
	links: { change: "https://git.example/pr/7" },
};
const ADA = { id: "tok_ada", label: "Ada" };

const draft = (over: Partial<RequestDraft> = {}): RequestDraft => ({
	scope: "FeatureFlag",
	item_id: "1",
	item_key: "beta",
	version: 3,
	operation: "setFlagRollout",
	method: "POST",
	path: "/v0/flags/beta/rollout",
	body: JSON.stringify({ rollout_percentage: 25 }),
	refused: { code: "agent_ladder", detail: "one rung at a time" },
	note: AGENT,
	ttl_ms: 60_000,
	...over,
});

/** The store's `requests`, which both of these keep. */
const ask = <C extends RequestCall>(store: FlagStore, call: C) =>
	(store.requests as NonNullable<FlagStore["requests"]>)(call);

/** Every row of every table a project's flags object keeps, as text: what a leak of it would hold. */
const everyRow = (project: string, only?: string) =>
	runInDurableObject(env.FLAGS.getByName(`flags:${project}`), (_object, state) => {
		const { sql } = state.storage;
		const tables = sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.map((table) => table.name)
			.filter((name) => !name.startsWith("_cf_") && !name.startsWith("sqlite_"))
			.filter((name) => only === undefined || name === only);
		return JSON.stringify(
			Object.fromEntries(tables.map((name) => [name, sql.exec(`SELECT * FROM ${name}`).toArray()])),
		);
	});

/** A call that names a person and holds a secret, and the same as a reader is shown it. */
const WHOLE = JSON.stringify({
	distinct_ids: ["ada@example.com"],
	raw_password: "hunter2-hunter2",
});
const SHOWN = JSON.stringify({ distinct_ids: { count: 1 }, raw_password: { secret: true } });

/**
 * One request decided each way a store decides one, and one left waiting:
 * applied (1), failed where its call was refused (2), denied (3), expired
 * (4), failed where its approval never finished (5), and waiting (6). And
 * one made without a shown call, denied (7).
 */
async function decidedEachWay(store: FlagStore) {
	const make = (over: Partial<RequestDraft>) =>
		ask(store, {
			op: "make",
			draft: draft({ body: WHOLE, shown: SHOWN, ttl_ms: 3_600_000, ...over }),
			now: 1_000,
			max_pending: 100,
		});
	for (const over of [{}, {}, {}, { ttl_ms: 60_000 }, {}, {}]) await make(over);
	await ask(store, {
		op: "make",
		draft: draft({ body: WHOLE, ttl_ms: 3_600_000 }),
		now: 1_000,
		max_pending: 100,
	});
	const answer = { status: 200, body: { count: 1, persons: { count: 1 } } };
	await ask(store, { op: "claim", id: 1, by: ADA, note: null, now: 2_000 });
	// Claimed, its call is still to be made: whole.
	const claimed = await ask(store, { op: "get", id: 1, now: 2_000 });
	await ask(store, {
		op: "settle",
		id: 1,
		outcome: { status: "applied", entry: null, result: answer },
		now: 2_001,
	});
	await ask(store, { op: "claim", id: 2, by: ADA, note: null, now: 2_000 });
	await ask(store, {
		op: "settle",
		id: 2,
		outcome: { status: "failed", why: "its route answered 400", result: { status: 400, body: {} } },
		now: 2_001,
	});
	await ask(store, { op: "deny", id: 3, by: ADA, note: null, now: 2_000 });
	await ask(store, { op: "deny", id: 7, by: ADA, note: null, now: 2_000 });
	// Past the minute the fourth waits, and five minutes past the fifth's claim.
	const later = 2_000 + 5 * 60_000;
	await ask(store, { op: "claim", id: 5, by: ADA, note: null, now: 2_000 });
	const { requests } = await ask(store, { op: "list", query: { limit: 10 }, now: later });
	return { claimed, requests: requests.toReversed() };
}

describe.each(stores)("%s: a decided request", (_name, open) => {
	it("keeps its call as it is shown, whichever way it was decided: whole only while it may be made", async () => {
		const { claimed, requests } = await decidedEachWay(open());
		expect(claimed).toMatchObject({ status: "applying", body: WHOLE });
		expect(requests.map((request) => [request.id, request.status, request.body])).toEqual([
			[1, "applied", SHOWN],
			[2, "failed", SHOWN],
			[3, "denied", SHOWN],
			[4, "expired", SHOWN],
			[5, "failed", SHOWN],
			[6, "pending", WHOLE],
			// Made with no shown call, as nothing but this API's own writes makes one: kept as it was.
			[7, "denied", WHOLE],
		]);
		expect(requests[4]).toMatchObject({ outcome: "the approval did not finish being made" });
	});
});

describe("the flags object's own tables", () => {
	it("hold a decided request's call in no column: neither whom it named nor its secret", async () => {
		const project = unique();
		await decidedEachWay(objectFlagStore(env.FLAGS, project));
		const rows = JSON.parse(await everyRow(project, "change_requests")).change_requests as Array<{
			id: number;
			body: string;
			shown_body: string | null;
		}>;
		const decided = rows.filter((row) => row.id <= 5);
		expect(decided.map((row) => [row.body, row.shown_body])).toEqual(
			Array.from({ length: 5 }, () => [SHOWN, null]),
		);
		for (const held of ["ada@example.com", "hunter2"]) {
			expect(JSON.stringify(decided)).not.toContain(held);
			// One still waiting keeps its call, to be made; and what it shows beside it.
			expect(JSON.stringify(rows.find((row) => row.id === 6))).toContain(held);
		}
		expect(rows.find((row) => row.id === 6)).toMatchObject({ body: WHOLE, shown_body: SHOWN });
	});

	it("gain the column of a table made before it, and decide its requests as they were", async () => {
		const project = unique();
		const stub = env.FLAGS.getByName(`flags:${project}`);
		// The table as it was made before the shown call was kept, a request waiting in it.
		await runInDurableObject(stub, (_object, state) => {
			const { sql } = state.storage;
			sql.exec(`CREATE TABLE change_requests (
				id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
				status TEXT NOT NULL, scope TEXT NOT NULL, item_id TEXT, item_key TEXT NOT NULL,
				version INTEGER, operation TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
				body TEXT, refused_code TEXT NOT NULL, refused_detail TEXT NOT NULL,
				principal_id TEXT NOT NULL, principal_label TEXT NOT NULL, via TEXT NOT NULL, tool TEXT,
				client TEXT, reason TEXT, links TEXT NOT NULL, decided_by_id TEXT, decided_by_label TEXT,
				decided_at INTEGER, note TEXT, outcome TEXT, result TEXT, request_entry INTEGER,
				outcome_entry INTEGER)`);
			sql.exec(
				`INSERT INTO change_requests (at, expires_at, status, scope, item_id, item_key, version,
				 operation, method, path, body, refused_code, refused_detail, principal_id,
				 principal_label, via, links)
				 VALUES (1000, 3601000, 'pending', 'Cohort', '1', 'Testers', 1, 'addCohortPersons', 'POST',
				 '/v0/cohorts/1/persons', ?, 'agent_cohort_read', 'asked', 'tok_1', 'an agent', 'api', '{}')`,
				WHOLE,
			);
		});
		const store = objectFlagStore(env.FLAGS, project);
		expect(await ask(store, { op: "get", id: 1, now: 2_000 })).toMatchObject({
			status: "pending",
			body: WHOLE,
			// Made before requests carried evidence and comments (B6): none, and commented on now.
			evidence: null,
			comments: [],
			// Nor the token its asker was signed in as (2026-11-25): none, held as it was.
			signed_in_as: null,
		});
		expect(
			await ask(store, { op: "comment", id: 1, by: ADA, text: "who are they?", now: 2_000 }),
		).toMatchObject({ comment: { id: 1, text: "who are they?" } });
		// One made since is kept as shown once decided; the one from before, as it was.
		await ask(store, {
			op: "make",
			draft: draft({ body: WHOLE, shown: SHOWN, signed_in_as: ADA.id }),
			now: 2_000,
			max_pending: 100,
		});
		expect(await ask(store, { op: "get", id: 2, now: 2_000 })).toMatchObject({
			signed_in_as: ADA.id,
		});
		for (const id of [1, 2]) await ask(store, { op: "deny", id, by: ADA, note: null, now: 2_001 });
		const { requests } = await ask(store, { op: "list", query: { limit: 10 }, now: 2_002 });
		expect(requests.map((request) => [request.id, request.status, request.body])).toEqual([
			[2, "denied", SHOWN],
			[1, "denied", WHOLE],
		]);
	});
});

describe.each(stores)("%s", (_name, open) => {
	it("keeps a request with its entry, which links it and changes nothing", async () => {
		const store = open();
		const made = await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		if (!("request" in made)) throw new Error(JSON.stringify(made));
		expect(made.request).toMatchObject({
			id: 1,
			status: "pending",
			expires_at: 61_000,
			version: 3,
			principal: { label: "an assistant" },
			reason: "the fix held",
			links: { change: "https://git.example/pr/7" },
			request_entry: 1,
		});
		const entry = await store.activity({ op: "get", id: 1 });
		expect(entry).toMatchObject({
			activity: "requested",
			template: "agent",
			limited: true,
			tool: "set_flag_rollout",
			links: { change: "https://git.example/pr/7", request: "1" },
			exposure: "none",
			reversible: false,
		});
	});

	it("keeps the token its asker was signed in to the app as, and none for one asked any other way", async () => {
		const store = open();
		const person = { ...AGENT, principal: { id: "oauth:u1", label: "API token “Ada”" } };
		const asked = await ask(store, {
			op: "make",
			draft: draft({ note: { ...person, via: "api" }, signed_in_as: ADA.id }),
			now: 1_000,
			max_pending: 100,
		});
		expect(asked).toMatchObject({
			request: { principal: { id: "oauth:u1" }, signed_in_as: ADA.id },
		});
		await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		const { requests } = await ask(store, { op: "list", query: { limit: 10 }, now: 1_001 });
		expect(requests.map((request) => [request.id, request.signed_in_as])).toEqual([
			[2, null],
			[1, ADA.id],
		]);
		// Decided, it is kept still: who asked is no part of the call.
		await ask(store, {
			op: "deny",
			id: 1,
			by: { id: "tok_grace", label: "Grace" },
			note: null,
			now: 2_000,
		});
		expect(await ask(store, { op: "get", id: 1, now: 2_001 })).toMatchObject({
			status: "denied",
			signed_in_as: ADA.id,
		});
	});

	it("is claimed once: then settled applied, or failed with its entry", async () => {
		const store = open();
		await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		const claimed = await ask(store, { op: "claim", id: 1, by: ADA, note: "go", now: 2_000 });
		expect(claimed).toMatchObject({ request: { status: "applying", decided_by: ADA, note: "go" } });
		const twice = await ask(store, { op: "claim", id: 1, by: ADA, note: null, now: 2_001 });
		expect(twice).toMatchObject({ refused: { status: 409, code: "request_decided" } });
		const applied = await ask(store, {
			op: "settle",
			id: 1,
			outcome: { status: "applied", entry: 7, result: { status: 200, body: { changed: true } } },
			now: 2_002,
		});
		expect(applied).toMatchObject({ status: "applied", outcome_entry: 7, result: { status: 200 } });
		await ask(store, { op: "claim", id: 2, by: ADA, note: null, now: 3_000 });
		const failed = await ask(store, {
			op: "settle",
			id: 2,
			outcome: { status: "failed", why: "beta changed since" },
			now: 3_001,
		});
		expect(failed).toMatchObject({ status: "failed", outcome: "beta changed since" });
		const entry = await store.activity({ op: "get", id: failed?.outcome_entry as number });
		expect(entry).toMatchObject({
			activity: "failed",
			limited: false,
			principal: ADA,
			reason: "beta changed since",
			links: { request: "2" },
		});
	});

	it("is denied once, recorded; neither a denied nor a missing one is decided again", async () => {
		const store = open();
		await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		const denied = await ask(store, { op: "deny", id: 1, by: ADA, note: "not now", now: 2_000 });
		expect(denied).toMatchObject({ request: { status: "denied", decided_by: ADA } });
		expect(await ask(store, { op: "claim", id: 1, by: ADA, note: null, now: 2_001 })).toMatchObject(
			{
				refused: { status: 409 },
			},
		);
		expect(await ask(store, { op: "deny", id: 9, by: ADA, note: null, now: 2_001 })).toMatchObject({
			refused: { status: 404 },
		});
		const entry = await store.activity({ op: "get", id: 2 });
		expect(entry).toMatchObject({ activity: "denied", principal: ADA, reason: "not now" });
	});

	it("keeps a request's evidence, cut to fit, and its comments, oldest first, decided or not", async () => {
		const store = open();
		const evidence = {
			rationale: "the fix held",
			diff: {
				against: "current" as const,
				changes: Array.from({ length: 400 }, (_, i) => ({
					path: `/filters/rules/${i}`,
					op: "change" as const,
					before: "x".repeat(200),
					after: "y".repeat(200),
				})),
				truncated: false,
			},
			checks: [
				{ id: "a", name: "A", status: "fail" as const, detail: null, source: "plovent" as const },
			],
			screenshots: [],
			cites: ["insight:1"],
			requested_by: {
				id: "oauth:u1",
				label: "an assistant",
				template: "agent",
				limited: true,
				via: "mcp" as const,
				client: "claude-code",
			},
			previews: [
				{ flag: "beta", variant: "test", url: "https://site.example/", expires_at: 9_000 },
			],
			generated: false,
		};
		await ask(store, { op: "make", draft: draft({ evidence }), now: 1_000, max_pending: 100 });
		const kept = (await ask(store, { op: "get", id: 1, now: 1_000 }))?.evidence;
		// Over 48 KB, its diff is cut from the end and marked; the rest kept whole.
		expect(JSON.stringify(kept).length).toBeLessThanOrEqual(48 * 1024);
		expect(kept?.diff?.truncated).toBe(true);
		expect(kept?.diff?.changes[0]).toEqual(evidence.diff.changes[0]);
		expect(kept).toMatchObject({
			checks: evidence.checks,
			previews: evidence.previews,
			cites: ["insight:1"],
		});
		// Told what came to be known since (a slot's render, settled), while it waits.
		const checks = [
			{
				id: "b",
				name: "B",
				status: "pass" as const,
				detail: "rendered",
				source: "plovent" as const,
			},
		];
		const told = await ask(store, {
			op: "evidence",
			id: 1,
			evidence: { ...evidence, diff: null, checks },
			now: 1_500,
		});
		expect(told?.evidence).toMatchObject({ checks, cites: ["insight:1"], diff: null });
		await ask(store, { op: "comment", id: 1, by: ADA, text: " why 25? ", now: 2_000 });
		await ask(store, { op: "deny", id: 1, by: ADA, note: null, now: 2_001 });
		// Decided, it is left as it was.
		const decided = await ask(store, {
			op: "evidence",
			id: 1,
			evidence: { ...evidence, diff: null, checks: [] },
			now: 2_001,
		});
		expect(decided?.evidence?.checks).toEqual(checks);
		expect(await ask(store, { op: "evidence", id: 9, evidence, now: 2_001 })).toBeNull();
		const after = await ask(store, {
			op: "comment",
			id: 1,
			by: AGENT.principal,
			text: "noted",
			now: 2_002,
		});
		expect(after).toMatchObject({ comment: { id: 2, at: 2_002, text: "noted" } });
		expect((await ask(store, { op: "get", id: 1, now: 2_003 }))?.comments).toEqual([
			{ id: 1, at: 2_000, by: ADA, text: "why 25?" },
			{ id: 2, at: 2_002, by: AGENT.principal, text: "noted" },
		]);
		expect(
			await ask(store, { op: "comment", id: 1, by: ADA, text: "  ", now: 2_004 }),
		).toMatchObject({ refused: { status: 409, code: "empty_comment" } });
		expect(
			await ask(store, { op: "comment", id: 9, by: ADA, text: "hi", now: 2_004 }),
		).toMatchObject({ refused: { status: 404 } });
	});

	it("expires at its time, recorded then, and an approval that never finished fails", async () => {
		const store = open();
		await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 100 });
		await ask(store, {
			op: "make",
			draft: draft({ ttl_ms: 3_600_000 }),
			now: 1_000,
			max_pending: 100,
		});
		await ask(store, { op: "claim", id: 2, by: ADA, note: null, now: 2_000 });
		const later = 2_000 + 5 * 60_000;
		expect(await ask(store, { op: "get", id: 1, now: later })).toMatchObject({ status: "expired" });
		expect(await ask(store, { op: "get", id: 2, now: later })).toMatchObject({ status: "failed" });
		const { entries } = await store.activity({ op: "list", query: { limit: 10 } });
		const expired = entries.find((entry) => entry.activity === "expired");
		expect(expired).toMatchObject({ at: 61_000, principal: { id: "plovent" } });
		expect(await ask(store, { op: "claim", id: 1, by: ADA, note: null, now: later })).toMatchObject(
			{
				refused: { code: "request_expired" },
			},
		);
	});

	it("keeps so many waiting at most, and lists them newest first, a page at a time", async () => {
		const store = open();
		for (let i = 0; i < 3; i++) {
			await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 3 });
		}
		expect(
			await ask(store, { op: "make", draft: draft(), now: 1_000, max_pending: 3 }),
		).toMatchObject({
			refused: { status: 429, code: "too_many_requests" },
		});
		const page = await ask(store, { op: "list", query: { limit: 2 }, now: 1_000 });
		expect(page.requests.map((request) => request.id)).toEqual([3, 2]);
		expect(page.next).toBe(2);
		const rest = await ask(store, { op: "list", query: { limit: 2, before_id: 2 }, now: 1_000 });
		expect(rest.requests.map((request) => request.id)).toEqual([1]);
		expect(rest.next).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// The flow through the API, on the project's FlagsDO.

const ADMIN = "admin-secret";

const FLAG_SCOPES = ["feature_flag:write", "experiment:write", "activity_log:read"];

function deployment(more: Partial<ApiOptions> = {}, scopes = FLAG_SCOPES) {
	let now = Date.parse("2026-10-08T12:00:00Z");
	const project = unique();
	const apiEnv: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: project };
	const options = {
		tokens: new MemoryTokenStore(),
		flags: objectFlagStore(env.FLAGS, project),
		now: () => now,
		approvalPage: (id: number, p: string) =>
			`https://auth.example/approve?request=${id}&project=${p}`,
		...more,
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			apiEnv,
			options,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
		};
	};
	const token = async (agent: boolean, label: string) => {
		const made = await call("POST", "/v0/tokens", {
			label,
			scopes,
			// A person's token has full access; an agent's is limited, as every token is unless it says.
			...(agent ? {} : { full_access: true }),
		});
		return made.body.token as string;
	};
	const rollout = async () => {
		const flag = (await call("GET", "/v0/flags/beta")).body as {
			filters: { rules: { rollout_percentage: number }[] };
		};
		return flag.filters.rules[0]?.rollout_percentage;
	};
	return { project, call, token, rollout, later: (ms: number) => (now += ms) };
}

const oneRule = {
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: 1,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
};

describe("the approval flow, on the flags object", () => {
	it("asks, approves once as a person, and records it all; an agent never decides", async () => {
		const d = deployment();
		const agent = await d.token(true, "an agent");
		const ada = await d.token(false, "Ada");
		expect(
			(await d.call("POST", "/v0/flags", { key: "beta", filters: oneRule }, agent)).status,
		).toBe(201);
		const asked = await d.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(await d.rollout()).toBe(1);
		const tried = await d.call("POST", "/v0/approvals/1/approve", {}, agent);
		expect(tried.body.code).toBe("agent_cannot_approve");
		const approved = await d.call("POST", "/v0/approvals/1/approve", { note: "go" }, ada);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(await d.rollout()).toBe(25);
		expect((await d.call("POST", "/v0/approvals/1/approve", {}, ada)).status).toBe(409);
		const entries = (await d.call("GET", "/v0/activity")).body.entries as Record<string, unknown>[];
		expect(
			entries
				.slice(0, 2)
				.map((entry) => [entry.activity, (entry.principal as { label: string }).label]),
		).toEqual([
			["rolled_out", "Ada"],
			["requested", "an agent"],
		]);
	});

	it("denies; expires; and fails where the flag changed since", async () => {
		const d = deployment();
		const agent = await d.token(true, "an agent");
		const ada = await d.token(false, "Ada");
		await d.call("POST", "/v0/flags", { key: "beta", filters: oneRule }, agent);
		for (let i = 0; i < 3; i++) {
			const asked = await d.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: 25 },
				agent,
			);
			expect(asked.status).toBe(202);
		}
		expect((await d.call("POST", "/v0/approvals/1/deny", { note: "no" }, ada)).body).toMatchObject({
			applied: false,
			request: { status: "denied" },
		});
		expect((await d.call("PATCH", "/v0/flags/beta", { name: "Beta" }, ada)).status).toBe(200);
		const stale = await d.call("POST", "/v0/approvals/2/approve", {}, ada);
		expect(stale.status).toBe(409);
		expect(stale.body.code).toBe("request_stale");
		d.later(24 * 60 * 60_000);
		expect((await d.call("GET", "/v0/approvals/3")).body.status).toBe("expired");
		expect(await d.rollout()).toBe(1);
	});

	it("stands a rollout asked through a bandit's flag through the bandit's own updates, told by the record's order", async () => {
		const d = deployment();
		const agent = await d.token(true, "an agent");
		const ada = await d.token(false, "Ada");
		const made = await d.call(
			"POST",
			"/v0/experiments",
			{
				name: "Hero",
				feature_flag_key: "beta",
				variants: [
					{ key: "control", rollout_percentage: 20 },
					{ key: "a", rollout_percentage: 40 },
					{ key: "b", rollout_percentage: 40 },
				],
				metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
				bandit: { control_share: 20 },
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await d.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
		const flagNow = async () =>
			(await d.call("GET", "/v0/flags/beta")).body as {
				version: number;
				filters: { rules: { id: string; variants: { weight: number }[] }[] };
			};
		const store = objectFlagStore(env.FLAGS, d.project);
		/** A version of its split, as an update writes it (`banditrun.ts`). */
		const reweigh = async (weights: number[]) => {
			const at = d.later(60 * 60_000);
			const written = await store.experiments({
				op: "lifecycle",
				id,
				change: {
					action: "bandit_version",
					weights,
					reason: "update",
					step: { at, outcome: "written", detail: "b ahead." },
					next_at: at + 60 * 60_000,
				},
				now: at,
				note: {
					principal: { id: "system", label: "Plovent bandit" },
					template: "system",
					limited: false,
					via: "api",
					reason: "bandit: b ahead.",
					links: {},
					experimentId: id,
				},
			});
			expect(written && "read" in written, JSON.stringify(written)).toBe(true);
		};
		const ask = async (to: number) => {
			const rule = (await flagNow()).filters.rules[0]?.id;
			const asked = await d.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: to, rule_id: rule },
				agent,
			);
			expect(asked.status, JSON.stringify(asked.body)).toBe(202);
			return asked.body.request as { id: number; version: number };
		};
		// An update before the request is no change since it; two after it are the bandit's own.
		await reweigh([20, 35, 45]);
		const request = await ask(25);
		await reweigh([20, 30, 50]);
		await reweigh([20, 10, 70]);
		expect((await flagNow()).version).toBe(request.version + 2);
		const approved = await d.call("POST", `/v0/approvals/${request.id}/approve`, {}, ada);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(await d.rollout()).toBe(25);
		expect((await flagNow()).filters.rules[0]?.variants.map((one) => one.weight)).toEqual([
			20, 10, 70,
		]);
		// A person's write of the flag beside an update is a version no update accounts for.
		const second = await ask(100);
		await reweigh([20, 20, 60]);
		expect((await d.call("PATCH", "/v0/flags/beta", { name: "Beta" }, ada)).status).toBe(200);
		const stale = await d.call("POST", `/v0/approvals/${second.id}/approve`, {}, ada);
		expect([stale.status, stale.body.code]).toEqual([409, "request_stale"]);
	});

	it("keeps the people a request named only while it waits: decided each way, no row of its table names them", async () => {
		// People who answer to an address each; their objects unbound while `away`, failing while `broken`.
		const byAddress: Record<string, string> = { "ada@example.com": "person-ada" };
		const state = { away: false, broken: false };
		const member = async (personId: string) => (personId.startsWith("person-") ? personId : null);
		const people: People = {
			byDistinctId: async (distinctId) => {
				if (state.broken) throw new Error("the person's object failed");
				const id = byAddress[distinctId];
				return id
					? {
							id,
							distinct_ids: [distinctId],
							properties: {},
							created_at: 0,
							is_identified: true,
							last_seen_at: null,
						}
					: null;
			},
			byId: async () => null,
			erase: async () => ({}),
			erasures: async () => null,
			get cohortMembership() {
				return state.away ? undefined : member;
			},
		};
		const d = deployment({ people }, ["cohort:read", "cohort:write", "activity_log:read"]);
		const agent = await d.token(true, "an agent");
		const ada = await d.token(false, "Ada");
		const cohort = await d.call("POST", "/v0/cohorts", { name: "Testers", is_static: true });
		const id = cohort.body.id as number;
		const reading = {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					rule_type: "targeted_release",
					value: true,
					targeting: { properties: [{ type: "cohort", key: "id", value: id }] },
				},
			],
		};
		expect((await d.call("POST", "/v0/flags", { key: "beta", filters: reading })).status).toBe(201);
		const sent = {
			person_ids: ["person-linus"],
			distinct_ids: ["ada@example.com", "stranger@example.com"],
		};
		for (let i = 0; i < 6; i++) {
			const asked = await d.call("POST", `/v0/cohorts/${id}/persons`, sent, agent);
			expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		}
		const names = (text: string) => /person-|@example\.com/.test(text);
		const requests = () => everyRow(d.project, "change_requests");
		// Waiting, each keeps its call whole, to be made: a read of the table would find them.
		expect(names(await requests())).toBe(true);
		// Denied.
		expect((await d.call("POST", "/v0/approvals/1/deny", {}, ada)).status).toBe(200);
		// Approved, and its call refused by its route: the people's objects not bound.
		state.away = true;
		const refused = await d.call("POST", "/v0/approvals/2/approve", {}, ada);
		expect([refused.status, refused.body.code]).toEqual([409, "request_failed"]);
		state.away = false;
		// Approved, and its call failed outright.
		state.broken = true;
		expect((await d.call("POST", "/v0/approvals/3/approve", {}, ada)).status).toBe(500);
		state.broken = false;
		// Approved and made: the answer whole is the approver's, the request's kept as it is shown.
		const approved = await d.call("POST", "/v0/approvals/4/approve", {}, ada);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body.answer).toEqual({
			count: 2,
			persons: ["person-linus", "person-ada"],
			not_found: ["stranger@example.com"],
		});
		// Gone stale: the cohort changed since it was asked.
		expect((await d.call("PATCH", `/v0/cohorts/${id}`, { name: "Beta testers" })).status).toBe(200);
		const stale = await d.call("POST", "/v0/approvals/5/approve", {}, ada);
		expect([stale.status, stale.body.code]).toEqual([409, "request_stale"]);
		// And expired, a day on.
		d.later(25 * 60 * 60_000);
		const listed = (await d.call("GET", "/v0/approvals", undefined, ada)).body.requests as Array<{
			id: number;
			status: string;
			body: unknown;
			result: { body: unknown } | null;
		}>;
		expect(listed.toReversed().map((request) => [request.id, request.status])).toEqual([
			[1, "denied"],
			[2, "failed"],
			[3, "failed"],
			[4, "applied"],
			[5, "failed"],
			[6, "expired"],
		]);
		// What a reader is shown is what it was shown before any was decided.
		for (const request of listed) {
			expect(request.body).toEqual({ person_ids: { count: 1 }, distinct_ids: { count: 2 } });
		}
		expect(listed.find((request) => request.id === 4)?.result?.body).toEqual({
			count: 2,
			persons: { count: 2 },
			not_found: { count: 1 },
		});
		// And it is what the table holds: no row names anyone, by id or by address.
		const rows = await requests();
		expect(names(rows)).toBe(false);
		expect(rows).toContain('\\"distinct_ids\\":{\\"count\\":2}');
		// Nor does any table of the object hold an address: the change's own record names person ids.
		expect(await everyRow(d.project)).not.toContain("@example.com");
	});
});
