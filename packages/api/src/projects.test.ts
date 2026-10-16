import { MemoryFlagStore } from "@plovent/flags";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, type ApiProjects, handleApi } from "./api.ts";
import type { Caller } from "./auth.ts";
import type { People } from "./people.ts";
import type { ApiProject } from "./projects.ts";
import { hashOf, MemoryTokenStore, type NewToken, newSecret } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-04T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "a", PROJECT_TOKEN: "phc_a" };
const A: ApiProject = { id: "a", token: "phc_a", name: "Site A" };
const B: ApiProject = { id: "b", token: "phc_b", name: "Site B", timezone: "Europe/Paris" };
const C: ApiProject = { id: "c", token: "phc_c", name: "Site C" };
const OFF = { version: 2, return_type: "boolean", default_value: false, rules: [] };

/** What these tests read of the answers: each field where an answer has it. */
interface Body {
	code: string;
	detail: string;
	flags: Array<{ key: string }>;
	id: string;
	token: string & { projects: string[] };
	project: { id: string };
	/** A root's projects; an issued token's are ids, which `toEqual` compares all the same. */
	projects: ApiProject[];
	tokens: Array<{ id: string; projects: string[] }>;
}

/** A deployment of three sites, each with its own flags. */
function deployment(caller?: Caller, extra: Partial<ApiOptions> = {}) {
	const list = [A, B, C];
	const tokens = new MemoryTokenStore();
	const plans: QueryPlan[] = [];
	const engine: QueryEngine = {
		run: async (plan) => {
			plans.push(plan);
			return { rows: [], scanned_bytes: 0, files_scanned: 0 };
		},
	};
	const flags = new Map(list.map((project) => [project.id, new MemoryFlagStore()]));
	const projects: ApiProjects = {
		list: () => list,
		defaultProject: A,
		optionsFor: (project) => ({ flags: flags.get(project.id) as MemoryFlagStore }),
	};
	const options: ApiOptions = {
		tokens,
		now: () => NOW,
		engine,
		projects,
		...(caller ? { caller } : {}),
		...extra,
	};
	const call = async (
		method: string,
		path: string,
		init: { token?: string; body?: unknown; project?: string } = {},
	) => {
		const headers: Record<string, string> = {
			"content-type": "application/json",
			authorization: `Bearer ${init.token ?? ADMIN}`,
			...(init.project ? { "x-plovent-project": init.project } : {}),
		};
		const request = new Request(`https://example.com${path}`, {
			method,
			headers,
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		});
		const response = await handleApi(request, ENV, options);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Body };
	};
	const issue = async (
		body: Record<string, unknown>,
		init: { token?: string; project?: string } = {},
	) => {
		const made = await call("POST", "/v0/tokens", {
			...init,
			body: { label: "t", scopes: ["*"], ...body },
		});
		expect(made.status, made.body.detail).toBe(201);
		return made.body;
	};
	return { call, issue, tokens, flags, plans };
}

describe("a deployment of several projects", () => {
	it("acts on the project a request names, else the default, each with its own objects", async () => {
		const { call, flags } = deployment();
		const made = await call("POST", "/v0/flags", {
			project: "b",
			body: { key: "beta", filters: OFF },
		});
		expect(made.status).toBe(201);
		expect((await flags.get("b")?.list())?.flags.map((flag) => flag.key)).toEqual(["beta"]);
		expect((await flags.get("a")?.list())?.flags).toEqual([]);
		expect((await call("GET", "/v0/flags")).body.flags).toEqual([]);
		const named = await call("GET", "/v0/flags?project=b");
		expect(named.body.flags.map((flag) => flag.key)).toEqual(["beta"]);
	});

	it("says which project it acts on, its own zone, and every project the token may name", async () => {
		const { call } = deployment();
		const root = await call("GET", "/v0", { project: "b" });
		expect(root.status).toBe(200);
		expect(root.body.project).toEqual({
			id: "b",
			name: "Site B",
			timezone: "Europe/Paris",
			week_start: "sunday",
		});
		expect(root.body.projects).toEqual([
			{ id: "a", name: "Site A", token: "phc_a" },
			{ id: "b", name: "Site B", token: "phc_b", timezone: "Europe/Paris" },
			{ id: "c", name: "Site C", token: "phc_c" },
		]);
		expect(root.body.token.projects).toEqual(["*"]);
		expect((await call("GET", "/v0")).body.project.id).toBe("a");
	});

	it("asks the project's questions of its own rows", async () => {
		const { call, plans } = deployment();
		expect((await call("GET", "/v0/events", { project: "b" })).status).toBe(200);
		// Named in the query, it is the router's: no path refuses it as one of its own.
		expect((await call("GET", "/v0/events?project=b")).status).toBe(200);
		expect(plans.length).toBeGreaterThan(0);
		for (const plan of plans) {
			expect(plan.sql).toContain("project_id = 'b'");
			expect(plan.sql).not.toContain("project_id = 'a'");
		}
	});

	it("says what erasure owes, and runs it, for the token's own projects alone", async () => {
		const owedFor: Array<readonly string[] | null> = [];
		const ranFor: Array<readonly string[] | null> = [];
		const people: People = {
			byDistinctId: async () => null,
			byId: async () => null,
			erase: async () => ({}),
			erasures: async (projects) => {
				owedFor.push(projects);
				return { pending: projects?.length ?? 9, claimed: 0, oldest_pending_at: null, recent: [] };
			},
			runErasures: async (projects) => {
				ranFor.push(projects);
				return { started: true };
			},
		};
		const { call, issue } = deployment(undefined, { people });
		// Every project's, for a token on every project: the whole daily job.
		expect((await call("GET", "/v0/erasures")).body).toMatchObject({ pending: 9 });
		const whole = await call("POST", "/v0/erasures/run");
		expect([whole.status, whole.body]).toEqual([202, { started: true }]);
		// A site's token: its own requests, and its own erasures run alone, whichever it names.
		const site = await issue({ projects: ["c", "b"], scopes: ["person:write"] });
		const owed = await call("GET", "/v0/erasures", { token: site.token, project: "b" });
		expect(owed.body).toMatchObject({ pending: 2 });
		const run = await call("POST", "/v0/erasures/run", { token: site.token });
		expect([run.status, run.body]).toEqual([202, { started: true, projects: ["c", "b"] }]);
		expect(owedFor).toEqual([null, ["c", "b"]]);
		expect(ranFor).toEqual([null, ["c", "b"]]);
	});

	it("refuses a project it does not have, and one the token does not act on", async () => {
		const { call, issue } = deployment();
		expect((await call("GET", "/v0", { project: "z" })).status).toBe(404);
		const own = await issue({ projects: ["b"] });
		expect(own.projects).toEqual(["b"]);
		// A token on one project acts on it unasked.
		const root = await call("GET", "/v0", { token: own.token });
		expect(root.body.project.id).toBe("b");
		expect(root.body.projects.map((project) => project.id)).toEqual(["b"]);
		expect(root.body.token.projects).toEqual(["b"]);
		const other = await call("GET", "/v0/flags", { token: own.token, project: "a" });
		expect(other.status).toBe(403);
		expect(other.body.code).toBe("wrong_project");
		expect(other.body.detail).toBe("this token acts on `b`, not `a`");
	});

	it("acts on a token's several projects, and on none it was not given", async () => {
		const { call, issue } = deployment();
		const some = await issue({ projects: ["c", "b"] });
		expect(some.projects).toEqual(["c", "b"]);
		const root = await call("GET", "/v0", { token: some.token });
		// Naming none: the default if the token reaches it, else its first.
		expect(root.body.project.id).toBe("c");
		expect(root.body.projects.map((project) => project.id)).toEqual(["b", "c"]);
		const named = await call("GET", "/v0/flags", { token: some.token, project: "b" });
		expect(named.status).toBe(200);
		const refused = await call("GET", "/v0/flags", { token: some.token, project: "a" });
		expect(refused.status).toBe(403);
		expect(refused.body.detail).toBe("this token acts on `c` and `b`, not `a`");
		const withDefault = await issue({ projects: ["b", "a"] });
		expect((await call("GET", "/v0", { token: withDefault.token })).body.project.id).toBe("a");
	});

	it("gives a token issued before tokens had projects the default project alone", async () => {
		const { call, tokens } = deployment();
		const secret = newSecret();
		await tokens.issue(
			{
				id: "tok_old",
				hash: await hashOf(secret),
				label: "old",
				scopes: ["*"],
				mask: "prc_…old",
				created_by: "admin",
				expires_at: null,
			} as unknown as NewToken,
			NOW,
		);
		expect((await call("GET", "/v0", { token: secret })).body.project.id).toBe("a");
		expect((await call("GET", "/v0", { token: secret })).body.token.projects).toEqual(["a"]);
		expect((await call("GET", "/v0", { token: secret, project: "b" })).status).toBe(403);
		const listed = await call("GET", "/v0/tokens");
		expect(listed.body.tokens.find((t) => t.id === "tok_old")?.projects).toEqual(["a"]);
	});

	it("issues a token for the request's project unless it says, and never beyond the issuer's", async () => {
		const { issue, call } = deployment();
		expect((await issue({}, { project: "b" })).projects).toEqual(["b"]);
		expect((await issue({})).projects).toEqual(["a"]);
		expect((await issue({ projects: ["*"] })).projects).toEqual(["*"]);
		expect((await issue({ projects: ["b", "b", "c"] })).projects).toEqual(["b", "c"]);
		const every = await call("POST", "/v0/tokens", {
			body: { label: "t", scopes: ["*"], projects: ["*", "a"] },
		});
		expect(every.status).toBe(400);
		const bound = await issue({ projects: ["b", "c"], scopes: ["token:write", "query:read"] });
		const ask = async (body: Record<string, unknown>) =>
			call("POST", "/v0/tokens", {
				token: bound.token,
				body: { label: "t", scopes: ["query:read"], ...body },
			});
		expect((await ask({ projects: ["*"] })).status).toBe(403);
		expect((await ask({ projects: ["a"] })).status).toBe(403);
		expect((await ask({ projects: ["b", "a"] })).status).toBe(403);
		expect((await ask({ projects: ["z"] })).status).toBe(400);
		expect((await ask({ projects: [] })).status).toBe(400);
		const made = await ask({});
		expect(made.status).toBe(201);
		// The request's project: the token's first, as it does not reach the default.
		expect(made.body.projects).toEqual(["b"]);
		expect((await ask({ projects: ["c", "b"] })).body.projects).toEqual(["c", "b"]);
	});

	it("shows and revokes only the tokens within a token's reach", async () => {
		const { issue, call } = deployment();
		const onA = await issue({ projects: ["a"] });
		const onAB = await issue({ projects: ["a", "b"] });
		const bound = await issue({ projects: ["b", "c"], scopes: ["token:write"] });
		const onB = await issue({ projects: ["b"] });
		const onEvery = await issue({ projects: ["*"] });
		const seen = await call("GET", "/v0/tokens", { token: bound.token });
		expect(seen.body.tokens.map((t) => t.id).sort()).toEqual([bound.id, onB.id].sort());
		for (const beyond of [onA, onAB, onEvery]) {
			const revoked = await call("DELETE", `/v0/tokens/${beyond.id}`, { token: bound.token });
			expect(revoked.status).toBe(404);
		}
		const mine = await call("DELETE", `/v0/tokens/${onB.id}`, { token: bound.token });
		expect(mine.status).toBe(204);
		expect((await call("GET", "/v0/tokens")).body.tokens).toHaveLength(4);
		expect((await call("DELETE", `/v0/tokens/${onA.id}`)).status).toBe(204);
	});

	it("serves a server SDK the flags of the project whose token it sends", async () => {
		const { call, issue } = deployment();
		await call("POST", "/v0/flags", { project: "b", body: { key: "beta", filters: OFF } });
		const onA = await issue({ projects: ["a"], scopes: ["feature_flag:read"] });
		const ask = (token: string, bearer = ADMIN) =>
			call("GET", `/posthog/flags/definitions?token=${token}&v=2`, { token: bearer });
		const b = await ask("phc_b");
		expect(b.status).toBe(200);
		expect(b.body.flags.map((flag) => flag.key)).toEqual(["beta"]);
		expect((await ask("phc_a")).body.flags).toEqual([]);
		expect((await ask("phc_z")).status).toBe(403);
		const refused = await ask("phc_b", onA.token);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("wrong_project");
	});

	it("refuses everything to someone signed in who acts on no project", async () => {
		const { call } = deployment({
			id: "oauth:p",
			label: "OAuth",
			scopes: ["query:read"],
			projects: [],
		});
		const root = await call("GET", "/v0");
		expect(root.status).toBe(403);
		expect(root.body.detail).toContain("acts on no project");
		expect((await call("GET", "/v0", { project: "a" })).status).toBe(403);
	});
});

describe("a deployment of one project", () => {
	it("issues tokens for it, and for no other", async () => {
		const tokens = new MemoryTokenStore();
		const call = async (body: Record<string, unknown>) => {
			const response = await handleApi(
				new Request("https://example.com/v0/tokens", {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({ label: "t", scopes: ["query:read"], ...body }),
				}),
				ENV,
				{ tokens, now: () => NOW },
			);
			return {
				status: response?.status,
				body: (await response?.json()) as { projects: string[] },
			};
		};
		expect((await call({})).body.projects).toEqual(["a"]);
		expect((await call({ projects: ["*"] })).body.projects).toEqual(["*"]);
		expect((await call({ projects: ["b"] })).status).toBe(400);
	});

	it("takes its one project named, and no other", async () => {
		const root = (query: string) =>
			handleApi(
				new Request(`https://example.com/v0${query}`, {
					headers: { authorization: `Bearer ${ADMIN}` },
				}),
				ENV,
				{ tokens: new MemoryTokenStore(), now: () => NOW },
			);
		expect((await root("?project=a"))?.status).toBe(200);
		expect((await root("?project=b"))?.status).toBe(404);
	});
});
