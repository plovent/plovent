// Change requests (API.md §5.45) in workerd: the project's FlagsDO on
// Durable Object SQLite, beside the in-memory store the API's own tests stand
// on, held to one set of cases; then the whole approval flow through the API
// on the object itself. A request and its entry are kept together; a request
// is decided once; one that waits too long expires; one outlived by a change
// to its object fails; and an agent never decides one.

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
import { type ApiEnv, handleApi } from "./api.ts";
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

function deployment() {
	let now = Date.parse("2026-10-08T12:00:00Z");
	const project = unique();
	const apiEnv: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: project };
	const options = {
		tokens: new MemoryTokenStore(),
		flags: objectFlagStore(env.FLAGS, project),
		now: () => now,
		approvalPage: (id: number, p: string) =>
			`https://auth.example/approve?request=${id}&project=${p}`,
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
			scopes: ["feature_flag:write", "experiment:write", "activity_log:read"],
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
	return { call, token, rollout, later: (ms: number) => (now += ms) };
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
});
