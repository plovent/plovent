// Approvals with evidence (the internal plan's B6, API.md §5.45): the
// `approver` role, which decides change requests and changes nothing itself;
// who may not decide a request (whoever asked, and where the project says,
// the person it was asked for); the evidence a request carries; comments;
// and a decision told to the project's destinations.

import { execFileSync } from "node:child_process";
import { MemoryFlagStore, previewKeyFor, readPreview } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { AGENT_WRITES_DEFAULTS, agentWritesOf, generatedLaunch } from "./agentpolicy.ts";
import { PolicyRefusal } from "./agentwrites.ts";
import { claimedEvidence, escalate, jsonDiff } from "./approvals.ts";
import type { Caller } from "./auth.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";
import { accessOf, PRESETS } from "./scopes.ts";

const MINUTE = 60_000;
const DEPLOYMENT_KEY = new Uint8Array(32).fill(7);
const WRITES = ["feature_flag:write", "experiment:write", "activity_log:read"];
const PAGE = (id: number, project: string) =>
	`https://auth.example.com/approve?request=${id}&project=${project}`;

const oneRule = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
});

const rulesOf = (flag: Json) => (flag.filters as { rules: Json[] }).rules;

const hasDuckDb = (() => {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** The project's page views on `host` these 30 days: what a host it names as its own was seen on. */
function viewsOn(host: string) {
	const { engine, done } = madeEngine(
		Array.from({ length: 20 }, (_, i) => ({
			person: `p${i}`,
			event: "$pageview",
			at: `2026-10-0${1 + (i % 2)}T08:00:00`,
			properties: { $current_url: `https://${host}/`, $host: host },
		})),
	);
	cleanups.push(done);
	return { engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" as const } };
}

function setup(
	options: {
		internalEvents?: ProjectOptions["internalEvents"];
		/** The site's host: named by the project, its page views on it. */
		host?: string;
		/** A host the project's page views were on, which it does not name. */
		views?: string;
	} = {},
) {
	const flags = new MemoryFlagStore();
	// The project's own host, named (`site_hosts`): its page views alone make none its own.
	if (options.host) void flags.changeProjectSettings({ site_hosts: [options.host] }, 0);
	const p = libraryProject(nodeSql(), {
		flags,
		approvalPage: PAGE,
		previewKey: async () => DEPLOYMENT_KEY,
		...(options.internalEvents ? { internalEvents: options.internalEvents } : {}),
		...(options.host || options.views ? viewsOn((options.host ?? options.views) as string) : {}),
	});
	/** A token on the scopes or presets named, issued by `by` (ADMIN_TOKEN unless named). */
	const token = async (
		scopes: string[],
		label: string,
		more: { full?: boolean; by?: string } = {},
	) => {
		const made = await p.call(
			"POST",
			"/v0/tokens",
			{ label, scopes, ...(more.full === undefined ? {} : { full_access: more.full }) },
			more.by,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	/** An agent's flag at 1%, and its ask to take it to 25%: a request, as the ladder holds it. */
	const asked = async (agent: string, key = "beta", headers: Record<string, string> = {}) => {
		const made = await p.call("POST", "/v0/flags", { key, filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const ask = await p.call(
			"POST",
			`/v0/flags/${key}/rollout`,
			{ rollout_percentage: 25, reason: "the fix held for a day" },
			agent,
			{ headers },
		);
		expect(ask.status, JSON.stringify(ask.body)).toBe(202);
		return ask.body.request as Json;
	};
	const settings = (agentWrites: Json) =>
		p.call("PATCH", "/v0/project/settings", { agent_writes: agentWrites });
	const request = async (id: number) => (await p.call("GET", `/v0/approvals/${id}`)).body;
	return { ...p, token, asked, settings, request };
}

describe("the approver role", () => {
	it("is a preset of reads and the approver's scope alone, limited, never with the agent's", () => {
		const approver: readonly string[] = PRESETS.approver;
		expect(approver).toContain("change_request:write");
		expect(approver).toContain("activity_log:read");
		expect(approver).toContain("feature_flag:read");
		// No write but deciding: nothing a request changes, and no people's rows.
		expect(approver.filter((scope) => scope.endsWith(":write"))).toEqual(["change_request:write"]);
		for (const rows of ["event:read", "person:read", "sql:read", "session_recording:read"]) {
			expect(approver).not.toContain(rows);
		}
		expect(accessOf(["approver"], undefined)).toEqual({ template: "approver", limited: true });
		// An agent never decides: it is never issued the approver's scope.
		expect(accessOf(["agent", "approver"], undefined)).toMatch(/never decides/);
		expect(accessOf(["agent", "change_request:write"], undefined)).toMatch(/never decides/);
		expect(PRESETS.agent as readonly string[]).not.toContain("change_request:write");
	});

	it("approves and denies agents' requests, the change made as theirs, and is refused every write", async () => {
		const p = setup();
		const agent = await p.token(WRITES, "deploy-agent");
		const grace = await p.token(["approver"], "Grace");
		const request = await p.asked(agent);
		// It reads what it judges: the requests, one with what it may do, the flag, the record.
		const listed = await p.call("GET", "/v0/approvals?status=pending", undefined, grace);
		expect(listed.status).toBe(200);
		expect((listed.body.requests as Json[]).map((one) => one.id)).toEqual([request.id]);
		const one = await p.call("GET", `/v0/approvals/${request.id}?preview=true`, undefined, grace);
		expect(one.body).toMatchObject({
			may_decide: true,
			may_decide_detail: null,
			// What approving would do now: the call's dry run, made as it would be.
			preview: { available: true },
		});
		expect((await p.call("GET", "/v0/flags/beta", undefined, grace)).status).toBe(200);
		expect((await p.call("GET", "/v0/activity", undefined, grace)).status).toBe(200);
		// A preview link is a read: whoever may read the flag makes one (§5.46).
		const made = await p.call(
			"POST",
			"/v0/flags/beta/preview",
			{ variant: "test", url: "https://site.example.com/" },
			grace,
		);
		// The flag has no experiment, so no variant: refused as such, not for its scope.
		expect(made.status).toBe(422);
		p.later(MINUTE);
		const approved = await p.call(
			"POST",
			`/v0/approvals/${request.id}/approve`,
			{ note: "the error rate held" },
			grace,
		);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({
			applied: true,
			request: { status: "applied", decided_by: { label: "Grace" }, note: "the error rate held" },
		});
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(25);
		// Recorded as Grace's, with no limits, linked to the request: the approval was a person's.
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			activity: "rolled_out",
			principal: { label: "Grace" },
			template: "approver",
			limited: false,
			links: { request: String(request.id) },
		});
		// And denies another.
		const second = await p.asked(agent, "gamma");
		const denied = await p.call("POST", `/v0/approvals/${second.id}/deny`, {}, grace);
		expect(denied.status, JSON.stringify(denied.body)).toBe(200);
		expect(rulesOf((await p.call("GET", "/v0/flags/gamma")).body)[0]?.rollout_percentage).toBe(1);
		// Every write of its own refused: what a request makes is lent to its approval alone.
		const writes: Array<[string, string, unknown]> = [
			["POST", "/v0/flags", { key: "mine", filters: oneRule(100) }],
			["PATCH", "/v0/flags/beta", { name: "renamed" }],
			["POST", "/v0/flags/beta/rollout", { rollout_percentage: 100 }],
			["POST", "/v0/flags/beta/disable", {}],
			["DELETE", "/v0/flags/beta", undefined],
			["POST", "/v0/experiments", { name: "Mine", feature_flag_key: "mine" }],
			[
				"POST",
				"/v0/cohorts",
				{ name: "Mine", filters: { properties: { type: "AND", values: [] } } },
			],
			["POST", "/v0/annotations", { content: "mine", date_marker: "2026-10-02T12:00:00Z" }],
			["POST", "/v0/insights", { name: "Mine", query: { kind: "TrendsQuery", series: [] } }],
			["PATCH", "/v0/project/settings", { agent_writes: { approver_must_differ: false } }],
			["POST", "/v0/tokens", { label: "mine", scopes: ["approver"] }],
		];
		for (const [method, path, body] of writes) {
			const refused = await p.call(method, path, body, grace);
			expect(refused.status, `${method} ${path}: ${JSON.stringify(refused.body)}`).toBe(403);
			expect(refused.body.code, `${method} ${path}`).toBe("missing_scope");
		}
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(25);
	});

	it("decides as an approver only by the scope named: a limited token holding everything decides nothing", async () => {
		const p = setup();
		const agent = await p.token(WRITES, "deploy-agent");
		const everything = await p.token(["*"], "limited everything", { full: false });
		const request = await p.asked(agent);
		const refused = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, everything);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("agent_cannot_approve");
		expect(
			(await p.call("GET", `/v0/approvals/${request.id}`, undefined, everything)).body,
		).toMatchObject({
			may_decide: false,
		});
		// Nor does the agent itself, which holds the write the request needs.
		const own = await p.call("POST", `/v0/approvals/${request.id}/deny`, {}, agent);
		expect(own.status).toBe(403);
		expect(own.body.code).toBe("agent_cannot_approve");
	});
});

describe("who asked", () => {
	it("never decides their own request, unless the project says; another approver does", async () => {
		const p = setup();
		// A limited writer who is an approver too: their own change is held, and asked of someone else.
		const both = await p.token([...WRITES, "change_request:write"], "Ada");
		const grace = await p.token(["approver"], "Grace");
		const request = await p.asked(both);
		const read = (await p.call("GET", `/v0/approvals/${request.id}`, undefined, both)).body;
		expect(read).toMatchObject({ may_decide: false });
		expect(String(read.may_decide_detail)).toContain("approver_must_differ");
		for (const decision of ["approve", "deny"]) {
			const own = await p.call("POST", `/v0/approvals/${request.id}/${decision}`, {}, both);
			expect(own.status, decision).toBe(403);
			expect(own.body.code, decision).toBe("approver_is_requester");
		}
		expect((await p.request(request.id as number)).status).toBe("pending");
		// The project may let them.
		expect((await p.settings({ approver_must_differ: false })).status).toBe(200);
		const second = await p.asked(both, "gamma");
		const self = await p.call("POST", `/v0/approvals/${second.id}/approve`, {}, both);
		expect(self.status, JSON.stringify(self.body)).toBe(200);
		// Another approver decides the first either way.
		expect((await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, grace)).status).toBe(
			200,
		);
	});

	it("is the credential that asked, or one it issued itself", async () => {
		const p = setup();
		// A limited writer who may issue tokens and decide: its own minted approver is still it.
		const both = await p.token([...WRITES, "change_request:write", "token:write"], "Ada");
		const minted = await p.token(["change_request:write"], "Ada's approver", { by: both });
		const request = await p.asked(both);
		const decided = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, minted);
		expect(decided.status, JSON.stringify(decided.body)).toBe(403);
		expect(decided.body.code).toBe("approver_is_requester");
		// Whoever issued the requester decides: the person behind an agent is no requester.
		expect(
			(await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, undefined)).status,
		).toBe(200);
	});

	it("is the person signed in to the app as the token that asked, or as one it issued", async () => {
		const p = setup();
		// A limited writer that decides by name: its own request is another approver's to decide.
		const made = await p.call("POST", "/v0/tokens", {
			label: "Ada",
			scopes: [...WRITES, "change_request:write", "token:write"],
		});
		const both = made.body.token as string;
		const request = await p.asked(both);
		// Signed in to the app with that token, it is a person of another id, and the token still.
		const person: Caller = {
			id: "oauth:u-ada",
			label: "API token “Ada”",
			scopes: [...WRITES, "change_request:write"] as Caller["scopes"],
			template: "approver",
			limited: true,
			signedInAs: made.body.id as string,
		};
		const read = await p.call("GET", `/v0/approvals/${request.id}`, undefined, undefined, {
			options: { caller: person },
		});
		expect(read.body).toMatchObject({ may_decide: false });
		for (const decision of ["approve", "deny"]) {
			const own = await p.call("POST", `/v0/approvals/${request.id}/${decision}`, {}, undefined, {
				options: { caller: person },
			});
			expect(own.status, decision).toBe(403);
			expect(own.body.code, decision).toBe("approver_is_requester");
		}
		// Nor one signed in as a token the requester issued itself.
		const minted = await p.call(
			"POST",
			"/v0/tokens",
			{ label: "Ada's approver", scopes: ["change_request:write"] },
			both,
		);
		const mintedPerson: Caller = {
			...person,
			id: "oauth:u-minted",
			signedInAs: minted.body.id as string,
		};
		const theirs = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, undefined, {
			options: { caller: mintedPerson },
		});
		expect(theirs.status).toBe(403);
		expect(theirs.body.code).toBe("approver_is_requester");
		expect((await p.request(request.id as number)).status).toBe("pending");
		// A person signed in as another token, or as no token, decides it.
		const grace = await p.call("POST", "/v0/tokens", { label: "Grace", scopes: ["approver"] });
		const other: Caller = { ...person, id: "oauth:u-grace", signedInAs: grace.body.id as string };
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, undefined, {
			options: { caller: other },
		});
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
	});

	it("is the token a person was signed in to the app as when they asked there, or one it issued", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/tokens", {
			label: "Ada",
			scopes: [...WRITES, "change_request:write", "token:write"],
		});
		const both = made.body.token as string;
		// Signed in to the app with that token, they ask there: the request is the person's.
		const person: Caller = {
			id: "oauth:u-ada",
			label: "API token “Ada”",
			scopes: [...WRITES, "change_request:write"] as Caller["scopes"],
			template: "approver",
			limited: true,
			signedInAs: made.body.id as string,
		};
		const inApp = { options: { caller: person } };
		const asks = async (key: string) => {
			const flag = await p.call(
				"POST",
				"/v0/flags",
				{ key, filters: oneRule(1) },
				undefined,
				inApp,
			);
			expect(flag.status, JSON.stringify(flag.body)).toBe(201);
			const ask = await p.call(
				"POST",
				`/v0/flags/${key}/rollout`,
				{ rollout_percentage: 25 },
				undefined,
				inApp,
			);
			expect(ask.status, JSON.stringify(ask.body)).toBe(202);
			return ask.body.request as Json;
		};
		const request = await asks("beta");
		// It keeps which token its asker was signed in as, beside the person who asked.
		expect(request).toMatchObject({
			principal: { id: "oauth:u-ada" },
			signed_in_as: made.body.id,
		});
		// The token itself, over the API, is that person under another id.
		const read = (await p.call("GET", `/v0/approvals/${request.id}`, undefined, both)).body;
		expect(read).toMatchObject({ may_decide: false, signed_in_as: made.body.id });
		expect(String(read.may_decide_detail)).toContain("approver_must_differ");
		for (const decision of ["approve", "deny"]) {
			const own = await p.call("POST", `/v0/approvals/${request.id}/${decision}`, {}, both);
			expect(own.status, `${decision}: ${JSON.stringify(own.body)}`).toBe(403);
			expect(own.body.code, decision).toBe("approver_is_requester");
		}
		// Nor a token it issued itself, nor a person signed in as that one.
		const minted = await p.call(
			"POST",
			"/v0/tokens",
			{ label: "Ada's approver", scopes: ["change_request:write"] },
			both,
		);
		const byMinted = await p.call(
			"POST",
			`/v0/approvals/${request.id}/approve`,
			{},
			minted.body.token as string,
		);
		expect(byMinted.status, JSON.stringify(byMinted.body)).toBe(403);
		expect(byMinted.body.code).toBe("approver_is_requester");
		const mintedPerson = await p.call(
			"POST",
			`/v0/approvals/${request.id}/approve`,
			{},
			undefined,
			{
				options: {
					caller: { ...person, id: "oauth:u-minted", signedInAs: minted.body.id as string },
				},
			},
		);
		expect(mintedPerson.status).toBe(403);
		expect(mintedPerson.body.code).toBe("approver_is_requester");
		expect((await p.request(request.id as number)).status).toBe("pending");
		// Where the project asks only for another person, the token is the person it was asked for.
		expect(
			(await p.settings({ approver_must_differ: false, approver_other_person: true })).status,
		).toBe(200);
		const same = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, both);
		expect(same.status, JSON.stringify(same.body)).toBe(403);
		expect(same.body.code).toBe("approver_same_person");
		expect(
			(await p.settings({ approver_must_differ: true, approver_other_person: false })).status,
		).toBe(200);
		// Another token decides it, as another person signed in would.
		const grace = await p.token(["approver"], "Grace");
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, grace);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		// A person signed in as no token keeps none: only they are its asker.
		const plain: Caller = { ...person, id: "oauth:u-eve" };
		delete plain.signedInAs;
		expect(
			(
				await p.call("POST", "/v0/flags", { key: "gamma", filters: oneRule(1) }, undefined, {
					options: { caller: plain },
				})
			).status,
		).toBe(201);
		const theirs = await p.call(
			"POST",
			"/v0/flags/gamma/rollout",
			{ rollout_percentage: 25 },
			undefined,
			{ options: { caller: plain } },
		);
		expect(theirs.status, JSON.stringify(theirs.body)).toBe(202);
		expect((theirs.body.request as Json).signed_in_as).toBeNull();
		const decided = await p.call(
			"POST",
			`/v0/approvals/${(theirs.body.request as Json).id}/approve`,
			{},
			both,
		);
		expect(decided.status, JSON.stringify(decided.body)).toBe(200);
	});

	it("is another credential where an assistant asked for a person, unless the project wants another person", async () => {
		const p = setup();
		const ada: Caller = {
			id: "oauth:ada",
			label: "Ada",
			scopes: [...WRITES, "change_request:write"] as Caller["scopes"],
			template: "custom",
			limited: true,
		};
		// Her assistant, signed in as her through an MCP client: limited, holding no decision.
		const assistant: Caller = {
			id: "oauth:ada",
			label: "OAuth, claude-code",
			scopes: WRITES as Caller["scopes"],
			template: "agent",
			limited: true,
		};
		const through = { caller: assistant, via: { via: "mcp" as const, client: "claude-code" } };
		await p.call("POST", "/v0/flags", { key: "beta", filters: oneRule(1) }, undefined, {
			options: through,
		});
		const ask = await p.call(
			"POST",
			"/v0/flags/beta/rollout",
			{ rollout_percentage: 25 },
			undefined,
			{
				options: through,
			},
		);
		expect(ask.status, JSON.stringify(ask.body)).toBe(202);
		const id = (ask.body.request as Json).id as number;
		expect(ask.body.request).toMatchObject({ principal: { id: "oauth:ada" }, via: "mcp" });
		// Ada approves what her assistant asked: the escalation the policy was built for.
		const read = await p.call("GET", `/v0/approvals/${id}`, undefined, undefined, {
			options: { caller: ada },
		});
		expect(read.body.may_decide).toBe(true);
		// Unless the project has another person decide.
		expect((await p.settings({ approver_other_person: true })).status).toBe(200);
		const held = await p.call("POST", `/v0/approvals/${id}/approve`, {}, undefined, {
			options: { caller: ada },
		});
		expect(held.status).toBe(403);
		expect(held.body.code).toBe("approver_same_person");
		const bob: Caller = { ...ada, id: "oauth:bob", label: "Bob" };
		const approved = await p.call("POST", `/v0/approvals/${id}/approve`, {}, undefined, {
			options: { caller: bob },
		});
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
	});

	it("stands for whoever issued their token, up the line, ADMIN_TOKEN aside, where the project wants another person", async () => {
		const p = setup();
		// Ada's own token, which issues her agent's and an approver's: all three hers.
		const ada = await p.token(["*"], "Ada", { full: true });
		const agent = await p.token(WRITES, "Ada's agent", { by: ada });
		const adaApproves = await p.token(["approver"], "Ada, approving", { by: ada });
		// Grace's approver token is issued by ADMIN_TOKEN, which is nobody's person.
		const grace = await p.token(["approver"], "Grace");
		const request = await p.asked(agent);
		const id = request.id as number;
		// By default a person approves what their own agent asked.
		expect(
			(await p.call("GET", `/v0/approvals/${id}`, undefined, adaApproves)).body.may_decide,
		).toBe(true);
		expect((await p.settings({ approver_other_person: true })).status).toBe(200);
		const held = await p.call("POST", `/v0/approvals/${id}/approve`, {}, adaApproves);
		expect(held.status).toBe(403);
		expect(held.body.code).toBe("approver_same_person");
		expect((await p.call("POST", `/v0/approvals/${id}/approve`, {}, ada)).body.code).toBe(
			"approver_same_person",
		);
		expect((await p.call("POST", `/v0/approvals/${id}/approve`, {}, grace)).status).toBe(200);
	});
});

describe("a request's evidence", () => {
	it("carries the diff, the policy's checks, the rationale, the requester's claims and its credential", async () => {
		const p = setup();
		const agent = await p.token(WRITES, "deploy-agent");
		const claims = {
			cites: ["insight:abc123", "https://grafana.example.com/d/errors"],
			checks: [
				{ id: "tests", name: "Unit tests", status: "pass", detail: "412 passed" },
				{ id: "made-up", name: "Bad status", status: "great" },
			],
			screenshots: [
				{ viewport: "desktop", arm: "control", url: "https://shots.example.com/c.png" },
				{ viewport: "mobile", arm: "variant", variant: "test", key: "shots/v.png" },
				{ viewport: "desktop", arm: "variant", url: "javascript:alert(1)" },
				// Another variant's passing screenshot, on the deployment's own origin: never the requester's.
				{
					viewport: "mobile",
					arm: "variant",
					url: `https://example.com/v0/slots/screenshots/${"a".repeat(64)}.png`,
				},
			],
		};
		const request = await p.asked(agent, "beta", {
			"x-plovent-evidence": encodeURIComponent(JSON.stringify(claims)),
		});
		const evidence = (await p.request(request.id as number)).evidence as Json;
		expect(evidence).toEqual({
			rationale: "the fix held for a day",
			// The rule's share, from 1% as it is to 25% as asked.
			diff: {
				against: "current",
				changes: [{ path: "/rollout_percentage", op: "change", before: 1, after: 25 }],
				truncated: false,
			},
			checks: [
				expect.objectContaining({
					id: "agent_policy.agent_ladder",
					name: "Agent policy",
					status: "fail",
					source: "plovent",
				}),
				expect.objectContaining({
					id: "agent_policy.agent_dwell",
					status: "warn",
					source: "plovent",
				}),
				// What it says it ran is its claim: one with no status a check has is left out.
				{
					id: "tests",
					name: "Unit tests",
					status: "pass",
					detail: "412 passed",
					source: "requester",
				},
			],
			// A link it gave alone, said to be its own: no key the deployment keeps, nor its origin.
			screenshots: [
				{
					viewport: "desktop",
					arm: "control",
					variant: null,
					key: null,
					url: "https://shots.example.com/c.png",
					alt: null,
					source: "requester",
				},
			],
			cites: ["insight:abc123", "https://grafana.example.com/d/errors"],
			requested_by: {
				id: expect.stringMatching(/^tok_/),
				label: "deploy-agent",
				template: "custom",
				limited: true,
				via: "api",
				client: null,
			},
			previews: [],
			generated: false,
		});
		// Read through the list as well, and by the agent that asked.
		const mine = (await p.call("GET", "/v0/approvals?principal=me", undefined, agent)).body;
		expect((mine.requests as Json[])[0]?.evidence).toEqual(evidence);
	});

	it.skipIf(!hasDuckDb)(
		"carries preview links of an experiment's variants on the page named, on the project's own host, lasting while it waits",
		async () => {
			const p = setup({ host: "site.example.com" });
			const agent = await p.token(WRITES, "deploy-agent");
			const made = await p.call(
				"POST",
				"/v0/experiments",
				{ name: "Checkout copy", feature_flag_key: "checkout-copy" },
				agent,
			);
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			const id = made.body.id as number;
			expect((await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
			const ship = await p.call(
				"POST",
				`/v0/experiments/${id}/ship_variant`,
				{ variant_key: "test" },
				agent,
				{
					headers: {
						"x-plovent-evidence": encodeURIComponent(
							JSON.stringify({ page: "https://site.example.com/pricing?plan=team" }),
						),
					},
				},
			);
			expect(ship.status, JSON.stringify(ship.body)).toBe(202);
			const request = ship.body.request as Json;
			const evidence = request.evidence as Json;
			const previews = evidence.previews as Json[];
			expect(previews.map((one) => one.variant)).toEqual(["control", "test"]);
			const key = await previewKeyFor(DEPLOYMENT_KEY, "test");
			for (const preview of previews) {
				const url = new URL(preview.url as string);
				expect(`${url.origin}${url.pathname}`).toBe("https://site.example.com/pricing");
				expect(url.searchParams.get("plan")).toBe("team");
				// As long as the request waits: a day unless the project says.
				expect(preview.expires_at).toBe(request.expires_at);
				expect(
					await readPreview(key, "test", url.searchParams.get("__plovent_preview") ?? "", p.now()),
				).toMatchObject({ flag: "checkout-copy", variant: preview.variant });
			}
			// An action's diff is what it does to the experiment's own fields.
			expect(evidence.diff).toMatchObject({
				against: "current",
				changes: [{ path: "/variant_key", op: "add", after: "test" }],
			});
			// A page on a host that is not the project's: no preview link minted onto it.
			const elsewhere = await p.call("POST", `/v0/experiments/${id}/reset`, {}, agent, {
				headers: {
					"x-plovent-evidence": encodeURIComponent(
						JSON.stringify({ page: "https://attacker.example.net/" }),
					),
				},
			});
			expect(((elsewhere.body.request as Json).evidence as Json).previews).toEqual([]);
			// Nor on a host its page views were on and it does not name: anyone sends a page view.
			const unnamed = setup({ views: "site.example.com" });
			const other = await unnamed.token(WRITES, "deploy-agent");
			const draft = await unnamed.call(
				"POST",
				"/v0/experiments",
				{ name: "Checkout copy", feature_flag_key: "checkout-copy" },
				other,
			);
			await unnamed.call("POST", `/v0/experiments/${draft.body.id}/launch`, {}, other);
			const seen = await unnamed.call(
				"POST",
				`/v0/experiments/${draft.body.id}/ship_variant`,
				{ variant_key: "test" },
				other,
				{
					headers: {
						"x-plovent-evidence": encodeURIComponent(
							JSON.stringify({ page: "https://site.example.com/pricing" }),
						),
					},
				},
			);
			expect(seen.status, JSON.stringify(seen.body)).toBe(202);
			expect(((seen.body.request as Json).evidence as Json).previews).toEqual([]);
			// Without a page, none.
			const reset = await p.call("POST", `/v0/experiments/${id}/reset`, {}, agent);
			expect(((reset.body.request as Json).evidence as Json).previews).toEqual([]);
			expect(((reset.body.request as Json).evidence as Json).diff).toMatchObject({
				changes: [{ path: "/status", op: "change", before: "running", after: "draft" }],
			});
		},
	);

	it("diffs a flag it would make against nothing, and leaves out what a call sends to say how it is made", async () => {
		const flags = new MemoryFlagStore();
		const agent: Caller = {
			id: "tok_agent",
			label: "an agent",
			scopes: [],
			template: "agent",
			limited: true,
		};
		const url = new URL("https://example.com/v0/flags");
		const asked = await escalate(
			{
				operation: "createFlag",
				store: flags,
				request: new Request(url, {
					method: "POST",
					body: JSON.stringify({ key: "beta", active: true, dry_run: false, reason: "why" }),
				}),
				url,
				id: "",
				caller: agent,
				now: () => 2_000,
				killed: false,
				project: "test",
			},
			new PolicyRefusal({ code: "agent_creates", status: 403, detail: "Too many." }, 2_000),
		);
		// `agent_creates` is waited out, never asked: a refusal a person may lift is.
		expect(asked).toBeNull();
		const lifted = await escalate(
			{
				operation: "createFlag",
				store: flags,
				request: new Request(url, {
					method: "POST",
					body: JSON.stringify({ key: "beta", active: true, dry_run: false, reason: "why" }),
				}),
				url,
				id: "",
				caller: agent,
				now: () => 2_000,
				killed: false,
				project: "test",
			},
			new PolicyRefusal({ code: "agent_unmeasured", status: 403, detail: "A person's." }, 2_000),
		);
		if (!(lifted instanceof Response)) throw new Error("asked of a person");
		const { request } = (await lifted.json()) as { request: Json };
		expect((request.evidence as Json).diff).toEqual({
			against: "nothing",
			changes: [
				{ path: "/key", op: "add", after: "beta" },
				{ path: "/active", op: "add", after: true },
			],
			truncated: false,
		});
	});

	it("is read for what each part may be, a header that is no JSON as none", () => {
		expect(claimedEvidence(null)).toEqual({ cites: [], checks: [], screenshots: [], page: null });
		expect(claimedEvidence("%7Bnot json")).toEqual({
			cites: [],
			checks: [],
			screenshots: [],
			page: null,
		});
		const read = claimedEvidence(
			encodeURIComponent(
				JSON.stringify({
					cites: Array.from({ length: 30 }, (_, i) => `insight:${i}`),
					page: "http://site.example.com/",
				}),
			),
		);
		// At most 20 cites, and a page only `https:` (or `http:` on this machine).
		expect(read.cites).toHaveLength(20);
		expect(read.page).toBeNull();
		expect(
			claimedEvidence(encodeURIComponent(JSON.stringify({ page: "http://localhost:5173/x" }))).page,
		).toBe("http://localhost:5173/x");
		// A screenshot on the deployment's own origin, or by a key it keeps, is never the requester's.
		const shots = claimedEvidence(
			encodeURIComponent(
				JSON.stringify({
					screenshots: [
						{
							viewport: "mobile",
							arm: "variant",
							url: "https://plovent.example.com/v0/slots/screenshots/a.png",
						},
						{ viewport: "mobile", arm: "variant", key: "a".repeat(64) },
						{ viewport: "mobile", arm: "control", url: "https://shots.example.com/c.png" },
					],
				}),
			),
			"https://plovent.example.com",
		).screenshots;
		expect(shots).toEqual([
			expect.objectContaining({
				url: "https://shots.example.com/c.png",
				key: null,
				source: "requester",
			}),
		]);
	});

	it("is null for a request made before requests carried any, and a diff is generic JSON", async () => {
		expect(jsonDiff({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 3] }, d: "x" })).toEqual([
			{ path: "/b/c/1", op: "change", before: 2, after: 3 },
			{ path: "/d", op: "add", after: "x" },
		]);
		expect(jsonDiff({ "a/b": 1 }, {})).toEqual([{ path: "/a~1b", op: "remove", before: 1 }]);
		expect(jsonDiff([1, 2], [1, 2, 3])).toEqual([
			{ path: "", op: "change", before: [1, 2], after: [1, 2, 3] },
		]);
		// One made with no evidence reads as none.
		const flags = new MemoryFlagStore();
		const made = await flags.requests?.({
			op: "make",
			draft: {
				scope: "FeatureFlag",
				item_id: null,
				item_key: "beta",
				version: null,
				operation: "createFlag",
				method: "POST",
				path: "/v0/flags",
				body: null,
				refused: { code: "agent_unmeasured", detail: "x" },
				note: {
					principal: { id: "tok_agent", label: "an agent" },
					template: "agent",
					limited: true,
					via: "api",
				},
				ttl_ms: MINUTE,
			},
			now: 1_000,
			max_pending: 100,
		});
		expect(made && "request" in made ? made.request : null).toMatchObject({
			evidence: null,
			comments: [],
		});
	});
});

describe("comments", () => {
	it("are kept with a request by whoever reads the record or decides, waiting or decided", async () => {
		const p = setup();
		const agent = await p.token(WRITES, "deploy-agent");
		const grace = await p.token(["approver"], "Grace");
		const viewer = await p.token(["viewer"], "a viewer");
		const request = await p.asked(agent);
		const id = request.id as number;
		const asked = await p.call(
			"POST",
			`/v0/approvals/${id}/comments`,
			{ text: "  Why 25 and not 10?  " },
			grace,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(201);
		expect(asked.body.comment).toMatchObject({
			id: 1,
			by: { label: "Grace", template: "approver" },
			text: "Why 25 and not 10?",
		});
		p.later(MINUTE);
		const answered = await p.call(
			"POST",
			`/v0/approvals/${id}/comments`,
			{ text: "10 held for a day with no new errors." },
			agent,
		);
		expect(answered.status).toBe(201);
		// Nothing changed by either: a comment decides nothing.
		expect((await p.request(id)).status).toBe("pending");
		await p.call("POST", `/v0/approvals/${id}/deny`, { note: "go to 10 first" }, grace);
		const after = await p.call("POST", `/v0/approvals/${id}/comments`, { text: "Will do." }, agent);
		expect(after.status).toBe(201);
		const read = await p.request(id);
		expect(read.comments).toEqual([
			{
				id: 1,
				at: new Date(p.now() - MINUTE).toISOString(),
				by: { id: expect.any(String), label: "Grace", template: "approver" },
				text: "Why 25 and not 10?",
			},
			expect.objectContaining({ id: 2, text: "10 held for a day with no new errors." }),
			expect.objectContaining({ id: 3, text: "Will do." }),
		]);
		// Refused: someone who reads no record, nothing said, and a request that is none.
		const outsider = await p.call("POST", `/v0/approvals/${id}/comments`, { text: "hi" }, viewer);
		expect(outsider.status).toBe(403);
		const blank = await p.call("POST", `/v0/approvals/${id}/comments`, { text: "   " }, grace);
		expect(blank.status).toBe(409);
		expect(blank.body.code).toBe("empty_comment");
		expect((await p.call("POST", `/v0/approvals/${id}/comments`, {}, grace)).status).not.toBe(201);
		expect((await p.call("POST", "/v0/approvals/99/comments", { text: "hi" }, grace)).status).toBe(
			404,
		);
	});
});

describe("a decision", () => {
	it("is told to the project's destinations, as $change_request_decided", async () => {
		const told: Json[] = [];
		const p = setup({
			internalEvents: async (_project, event) => {
				told.push(event as unknown as Json);
				return [];
			},
		});
		const agent = await p.token(WRITES, "deploy-agent");
		const grace = await p.token(["approver"], "Grace");
		const first = await p.asked(agent);
		const second = await p.asked(agent, "gamma");
		p.later(MINUTE);
		await p.call("POST", `/v0/approvals/${first.id}/approve`, { note: "fine" }, grace);
		await p.call("POST", `/v0/approvals/${second.id}/deny`, { note: "not today" }, grace);
		const decided = told.filter((one) => one.event === "$change_request_decided");
		expect(decided.map((one) => one.properties)).toEqual([
			expect.objectContaining({
				request_id: first.id,
				item_key: "beta",
				decision: "applied",
				decided_by: "Grace",
				note: "fine",
				requested_by: "deploy-agent",
			}),
			expect.objectContaining({
				request_id: second.id,
				item_key: "gamma",
				decision: "denied",
				note: "not today",
			}),
		]);
	});
});

describe("the hooks Generative Slots will call", () => {
	it("holds a limited credential's launch of generated variants for a person, unless the project says", () => {
		const settings = agentWritesOf({});
		expect(settings).toMatchObject({
			generated_variants_need_approval: true,
			approver_must_differ: true,
			approver_other_person: false,
		});
		expect(AGENT_WRITES_DEFAULTS.generated_variants_need_approval).toBe(true);
		const launch = { limited: true, generated: true, thing: "the slot experiment hero" };
		expect(generatedLaunch(settings, launch)).toMatchObject({
			code: "agent_generated_review",
			status: 403,
		});
		expect(generatedLaunch(settings, { ...launch, limited: false })).toBeNull();
		expect(generatedLaunch(settings, { ...launch, generated: false })).toBeNull();
		expect(
			generatedLaunch(agentWritesOf({ generated_variants_need_approval: false }), launch),
		).toBeNull();
	});

	it("asks a person of a change that waits for one whoever asks: a person's own draft", async () => {
		const flags = new MemoryFlagStore();
		await flags.create("beta", { filters: oneRule(5) }, "oauth:ada", 1_000);
		const ada: Caller = {
			id: "oauth:ada",
			label: "Ada",
			scopes: ["*"],
			template: "admin",
			limited: false,
		};
		const url = new URL("https://example.com/v0/flags/beta/rollout");
		const draft = (anyone: boolean) =>
			escalate(
				{
					operation: "setFlagRollout",
					store: flags,
					request: new Request(url, {
						method: "POST",
						body: JSON.stringify({ rollout_percentage: 10 }),
					}),
					url,
					id: "beta",
					caller: ada,
					now: () => 2_000,
					killed: false,
					project: "test",
					anyone,
					generated: true,
				},
				new PolicyRefusal(
					{ code: "agent_generated_review", status: 403, detail: "A person sees it first." },
					2_000,
				),
			);
		// Full access asks no one, unless the change waits for a person whoever asks.
		expect(await draft(false)).toBeNull();
		const asked = await draft(true);
		if (!(asked instanceof Response)) throw new Error("asked of a person");
		expect(asked.status).toBe(202);
		expect(((await asked.json()) as { request: Json }).request).toMatchObject({
			principal: { id: "oauth:ada" },
			refused: { code: "agent_generated_review" },
			evidence: { generated: true, requested_by: { limited: false } },
		});
	});
});
