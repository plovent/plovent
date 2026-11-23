/**
 * The Access setup against an account held in memory: Cloudflare's Access
 * API as far as the script uses it, Access's per-application discovery
 * documents, the auth Worker's sign-in, and wrangler's secrets. What the
 * script sends is held to Cloudflare's API schema (its OpenAPI document, read
 * 2026-09-28): the fields each object has, and the values their enums allow.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	cloudflare,
	CloudflareError,
	type Io,
	type Options,
	parseJsonc,
	Refusal,
	setUpAccess,
	workerOf,
} from "./setup-access.ts";

const ACCOUNT = "account-1";
const TOKEN = "cf-token";
const AUTH = "https://auth.example.com";
const WORKER = "plovent-auth";
const TEAM = "team.cloudflareaccess.com";
const CALLBACK = `${AUTH}/api/auth/callback/cloudflare-access`;

// From Cloudflare's API schema: `access_saas_props` and the embedded policies,
// `access_oidc_saas_app`, `access_policy_req`, and the rules the script writes.
const APP_FIELDS = new Set([
	"allowed_idps",
	"app_launcher_visible",
	"auto_redirect_to_identity",
	"custom_pages",
	"logo_url",
	"name",
	"policies",
	"saas_app",
	"scim_config",
	"tags",
	"type",
]);
const OIDC_FIELDS = new Set([
	"access_token_lifetime",
	"allow_pkce_without_client_secret",
	"app_launcher_url",
	"auth_type",
	"client_id",
	"client_secret",
	"custom_claims",
	"grant_types",
	"group_filter_regex",
	"hybrid_and_implicit_options",
	"public_key",
	"redirect_uris",
	"refresh_token_options",
	"scopes",
]);
const GRANT_TYPES = new Set([
	"authorization_code",
	"authorization_code_with_pkce",
	"refresh_tokens",
	"hybrid",
	"implicit",
]);
const OIDC_SCOPES = new Set(["openid", "groups", "email", "profile"]);
const POLICY_FIELDS = new Set([
	"approval_groups",
	"approval_required",
	"connection_rules",
	"decision",
	"exclude",
	"include",
	"isolation_required",
	"mfa_config",
	"name",
	"purpose_justification_prompt",
	"purpose_justification_required",
	"require",
	"session_duration",
]);
const DECISIONS = new Set(["allow", "deny", "non_identity", "bypass"]);

function conforms(body: Record<string, unknown>, fields: Set<string>, what: string) {
	for (const key of Object.keys(body))
		expect(fields.has(key), `${what} has no field ${key}`).toBe(true);
}

function checkApp(body: Record<string, unknown>) {
	conforms(body, APP_FIELDS, "an application");
	expect(body.type).toBe("saas");
	const saas = body.saas_app as Record<string, unknown>;
	conforms(saas, OIDC_FIELDS, "an OIDC SaaS application");
	expect(saas.auth_type).toBe("oidc");
	for (const grant of saas.grant_types as string[])
		expect(GRANT_TYPES.has(grant), grant).toBe(true);
	for (const scope of saas.scopes as string[]) expect(OIDC_SCOPES.has(scope), scope).toBe(true);
	for (const link of body.policies as Array<Record<string, unknown>>)
		conforms(link, new Set(["id", "precedence"]), "a policy link");
}

function checkPolicy(body: Record<string, unknown>) {
	conforms(body, POLICY_FIELDS, "a policy");
	for (const required of ["name", "decision", "include"]) expect(body).toHaveProperty(required);
	expect(DECISIONS.has(body.decision as string)).toBe(true);
	for (const rule of body.include as Array<Record<string, Record<string, string>>>) {
		const [kind, ...more] = Object.keys(rule);
		expect(more).toEqual([]);
		if (kind === "email") expect(Object.keys(rule.email ?? {})).toEqual(["email"]);
		else if (kind === "email_domain")
			expect(Object.keys(rule.email_domain ?? {})).toEqual(["domain"]);
		else throw new Error(`a rule the script does not write: ${kind}`);
	}
}

interface App {
	id: string;
	name: string;
	type: string;
	saas_app: Record<string, unknown> & { client_id: string; redirect_uris: string[] };
	policies: Array<{ id: string; precedence?: number }>;
}

/** An account: Zero Trust on or not, with some login methods, and the Worker's secrets. */
function account(start: { organization?: boolean; methods?: number } = {}) {
	let made = 0;
	const next = (kind: string) => `${kind}-${++made}`;
	const secretOf = (clientId: string) => `secret-of-${clientId}`;
	const state = {
		organization: start.organization ?? true,
		methods: Array.from({ length: start.methods ?? 1 }, (_, i) => ({
			id: `idp-${i}`,
			name: "One-time PIN",
			type: "onetimepin",
		})) as Array<Record<string, unknown>>,
		policies: [] as Array<Record<string, unknown> & { id: string }>,
		apps: [] as App[],
		secrets: new Map<string, string>([["BETTER_AUTH_SECRET", "better-auth-secret"]]),
		/** Every change asked of Cloudflare, in order. */
		writes: [] as string[],
		/** Wrangler fails to put secrets. */
		wranglerFails: false,
		secretOf,
	};
	const ok = (result: unknown, info?: Record<string, number>) =>
		Response.json({ success: true, errors: [], messages: [], result, result_info: info });
	const refuse = (status: number, code: number, message: string) =>
		Response.json(
			{ success: false, errors: [{ code, message }], messages: [], result: null },
			{ status },
		);
	/** A list, paged as Cloudflare pages it. */
	const listed = (all: unknown[], url: URL) => {
		const page = Number(url.searchParams.get("page") ?? 1);
		const per = Number(url.searchParams.get("per_page") ?? 25);
		return ok(all.slice((page - 1) * per, page * per), {
			page,
			per_page: per,
			total_count: all.length,
			total_pages: Math.max(1, Math.ceil(all.length / per)),
		});
	};
	const fetcher = async (
		input: string | URL | Request,
		init: RequestInit = {},
	): Promise<Response> => {
		const url = new URL(String(input));
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

		// Each application's OIDC configuration, as Access publishes it.
		if (url.host === TEAM) {
			const app = state.apps.find(
				(a) =>
					url.pathname ===
					`/cdn-cgi/access/sso/oidc/${a.saas_app.client_id}/.well-known/openid-configuration`,
			);
			if (!app) return new Response("Not found", { status: 404 });
			const issuer = `https://${TEAM}/cdn-cgi/access/sso/oidc/${app.saas_app.client_id}`;
			return Response.json({ issuer, authorization_endpoint: `${issuer}/authorization` });
		}
		// The auth Worker: its Access sign-in, as Better Auth answers it, from its secrets.
		if (url.origin === AUTH) {
			expect(url.pathname).toBe("/api/auth/sign-in/social");
			const discovery = state.secrets.get("ACCESS_DISCOVERY_URL");
			const clientId = state.secrets.get("ACCESS_CLIENT_ID");
			const found =
				discovery && state.secrets.has("ACCESS_CLIENT_SECRET") ? await fetcher(discovery) : null;
			if (!found?.ok) return Response.json({ message: "Provider not found" }, { status: 404 });
			const { authorization_endpoint } = (await found.json()) as { authorization_endpoint: string };
			return Response.json({
				url: `${authorization_endpoint}?client_id=${clientId}`,
				redirect: true,
			});
		}

		expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
		const prefix = `/client/v4/accounts/${ACCOUNT}/access`;
		expect(url.origin + url.pathname.slice(0, prefix.length)).toBe(
			`https://api.cloudflare.com${prefix}`,
		);
		const path = url.pathname.slice(prefix.length);
		if (method !== "GET") state.writes.push(`${method} ${path}`);
		const [, kind, id] = path.split("/");

		if (kind === "organizations") {
			return state.organization
				? ok({ auth_domain: TEAM, name: "Team" })
				: refuse(404, 12130, "access.api.error.not_found");
		}
		if (kind === "identity_providers") {
			if (method === "GET") return listed(state.methods, url);
			expect(body).toEqual({ name: "One-time PIN", type: "onetimepin", config: {} });
			const method_ = { id: next("idp"), ...body };
			state.methods.push(method_);
			return ok(method_);
		}
		if (kind === "policies") {
			if (method === "GET" && !id) return listed(state.policies, url);
			const at = state.policies.findIndex((p) => p.id === id);
			if (method === "POST") {
				checkPolicy(body);
				const policy = { id: next("policy"), ...body };
				state.policies.push(policy);
				return ok(policy);
			}
			if (at < 0) return refuse(404, 12130, "access.api.error.not_found");
			if (method === "PUT") {
				checkPolicy(body);
				state.policies[at] = { id: id as string, ...body };
				return ok(state.policies[at]);
			}
			if (method === "DELETE") {
				if (state.apps.some((a) => a.policies.some((p) => p.id === id)))
					return refuse(400, 12130, "policy is in use by an application");
				state.policies.splice(at, 1);
				return ok({ id });
			}
		}
		if (kind === "apps") {
			// Listed, an application's secret is not there: only its making returns it.
			const shown = (a: App) => ({ ...a, saas_app: { ...a.saas_app, client_secret: undefined } });
			if (method === "GET" && !id) return listed(state.apps.map(shown), url);
			if (method === "POST") {
				checkApp(body);
				const clientId = next("client");
				const app = {
					...(body as unknown as App),
					id: next("app"),
					saas_app: { ...(body.saas_app as App["saas_app"]), client_id: clientId },
				};
				state.apps.push(app);
				return ok({ ...app, saas_app: { ...app.saas_app, client_secret: secretOf(clientId) } });
			}
			const at = state.apps.findIndex((a) => a.id === id);
			if (method === "DELETE" && at >= 0) {
				state.apps.splice(at, 1);
				return ok({ id });
			}
			return refuse(404, 12130, "access.api.error.not_found");
		}
		throw new Error(`the fake does not know ${method} ${path}`);
	};
	const lines: string[] = [];
	const io: Io = {
		cf: cloudflare(ACCOUNT, TOKEN, fetcher as typeof fetch),
		fetch: fetcher as typeof fetch,
		secrets: {
			names: async () => [...state.secrets.keys()],
			put: async (values) => {
				if (state.wranglerFails) throw new Error("not signed in");
				for (const [name, value] of Object.entries(values)) {
					if (value === null) state.secrets.delete(name);
					else state.secrets.set(name, value);
				}
			},
		},
		log: (line) => lines.push(line),
		wait: async () => {},
	};
	return { state, io, lines };
}

const run = (io: Io, options: Partial<Options> = {}) =>
	setUpAccess({ worker: WORKER, authUrl: AUTH, emails: [], domains: [], ...options }, io);

const refusal = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(Refusal);
	return (error as Refusal).message;
};

describe("setting up Cloudflare Access", () => {
	it("sets up an account that has Zero Trust and nothing else, and says no secret", async () => {
		const { state, io, lines } = account({ methods: 0 });
		await run(io, { emails: ["ada@example.com"], domains: ["example.org"] });
		expect(state.writes).toEqual(["POST /identity_providers", "POST /policies", "POST /apps"]);
		const [policy] = state.policies;
		expect(policy).toMatchObject({
			name: `plovent: ${WORKER}`,
			decision: "allow",
			include: [
				{ email: { email: "ada@example.com" } },
				{ email_domain: { domain: "example.org" } },
			],
		});
		const [app] = state.apps;
		expect(app).toMatchObject({
			name: "plovent (auth.example.com)",
			saas_app: {
				redirect_uris: [CALLBACK],
				grant_types: ["authorization_code_with_pkce", "refresh_tokens"],
				scopes: ["openid", "email", "profile", "groups"],
				refresh_token_options: { lifetime: "30d" },
			},
			policies: [{ id: policy?.id }],
		});
		const clientId = app?.saas_app.client_id as string;
		expect(Object.fromEntries(state.secrets)).toEqual({
			BETTER_AUTH_SECRET: "better-auth-secret",
			ACCESS_DISCOVERY_URL: `https://${TEAM}/cdn-cgi/access/sso/oidc/${clientId}/.well-known/openid-configuration`,
			ACCESS_CLIENT_ID: clientId,
			ACCESS_CLIENT_SECRET: state.secretOf(clientId),
		});
		expect(lines.at(-1)).toBe(`${WORKER} sends people to it. Sign in at ${AUTH}/sign-in`);
		expect(lines.join("\n")).not.toContain(state.secretOf(clientId));
	});

	it("changes nothing when run again, and only who may sign in when that changes", async () => {
		const { state, io } = account();
		await run(io, { emails: ["ada@example.com"] });
		expect(state.writes).toEqual(["POST /policies", "POST /apps"]);
		await run(io, { emails: ["ada@example.com"] });
		await run(io);
		expect(state.writes).toHaveLength(2);
		// Settings made in the dashboard stay when the list changes.
		const [policy] = state.policies as Array<Record<string, unknown>>;
		Object.assign(policy as object, {
			session_duration: "12h",
			require: [{ email_domain: { domain: "example.com" } }],
		});
		await run(io, { emails: ["ada@example.com", "grace@example.com"] });
		expect(state.writes.slice(2)).toEqual([`PUT /policies/${policy?.id}`]);
		expect(state.policies[0]).toMatchObject({
			session_duration: "12h",
			require: [{ email_domain: { domain: "example.com" } }],
			include: [{ email: { email: "ada@example.com" } }, { email: { email: "grace@example.com" } }],
		});
	});

	it("replaces an application whose secret the Worker lacks only when asked, and then wholly", async () => {
		const { state, io } = account();
		await run(io, { emails: ["ada@example.com"] });
		const old = state.apps[0] as App;
		for (const name of ["ACCESS_DISCOVERY_URL", "ACCESS_CLIENT_ID", "ACCESS_CLIENT_SECRET"])
			state.secrets.delete(name);
		const message = await refusal(run(io));
		expect(message).toContain(
			`${WORKER} is not set up for Access (it answered 404: Provider not found)`,
		);
		expect(message).toContain("--recreate");
		expect(state.writes).toHaveLength(2);
		await run(io, { recreate: true });
		expect(state.writes.slice(2)).toEqual([`DELETE /apps/${old.id}`, "POST /apps"]);
		const now = state.apps[0] as App;
		expect(now.saas_app.client_id).not.toBe(old.saas_app.client_id);
		expect(state.secrets.get("ACCESS_CLIENT_ID")).toBe(now.saas_app.client_id);
		expect(state.secrets.get("ACCESS_CLIENT_SECRET")).toBe(state.secretOf(now.saas_app.client_id));
	});

	it("refuses, changing nothing, what is the operator's to settle", async () => {
		const noZeroTrust = account({ organization: false });
		expect(await refusal(run(noZeroTrust.io, { emails: ["ada@example.com"] }))).toContain(
			"no Zero Trust organization",
		);
		expect(noZeroTrust.state.writes).toEqual([]);

		const nobody = account();
		expect(await refusal(run(nobody.io))).toContain("Say who may sign in");
		expect(nobody.state.writes).toEqual([]);

		const changed = account();
		await run(changed.io, { emails: ["ada@example.com"] });
		(changed.state.apps[0] as App).saas_app.grant_types = ["authorization_code"];
		expect(await refusal(run(changed.io, { emails: ["grace@example.com"] }))).toContain(
			"its grant types lack authorization_code_with_pkce",
		);
		expect(changed.state.writes).toHaveLength(2);

		const two = account();
		await run(two.io, { emails: ["ada@example.com"] });
		two.state.apps.push({ ...(two.state.apps[0] as App), id: "app-copy", name: "copy" });
		expect(await refusal(run(two.io))).toContain("2 Access applications send people back to");
		expect(two.state.writes).toHaveLength(2);
	});

	it("says what it would do on a dry run, and does none of it", async () => {
		const { state, io, lines } = account({ methods: 0 });
		await run(io, { emails: ["ada@example.com"], dryRun: true });
		expect(state.writes).toEqual([]);
		expect([...state.secrets.keys()]).toEqual(["BETTER_AUTH_SECRET"]);
		expect(lines.filter((l) => l.startsWith("would "))).toHaveLength(4);
	});

	it("takes the application back when wrangler cannot put its secret, so a second run starts clean", async () => {
		const { state, io } = account();
		state.wranglerFails = true;
		expect(await refusal(run(io, { emails: ["ada@example.com"] }))).toContain("not signed in");
		expect(state.apps).toEqual([]);
		state.wranglerFails = false;
		await run(io);
		expect(state.apps).toHaveLength(1);
		expect(state.secrets.get("ACCESS_CLIENT_ID")).toBe(state.apps[0]?.saas_app.client_id);
	});

	it("removes the application, the policy and the Worker's three secrets, and nothing else", async () => {
		const { state, io } = account();
		await run(io, { emails: ["ada@example.com"] });
		const app = state.apps[0] as App;
		const policy = state.policies[0] as { id: string };
		await run(io, { remove: true });
		expect(state.writes.slice(2)).toEqual([
			`DELETE /apps/${app.id}`,
			`DELETE /policies/${policy.id}`,
		]);
		expect([...state.secrets.keys()]).toEqual(["BETTER_AUTH_SECRET"]);
		expect(state.methods).toHaveLength(1);
	});
});

describe("the script's reading", () => {
	it("reads the auth Worker's wrangler config, comments and trailing commas and all", () => {
		const config = readFileSync(
			// The example: a deployment's own config is untracked (`pnpm configure` writes it).
			fileURLToPath(new URL("../apps/auth/wrangler.example.jsonc", import.meta.url)),
			"utf8",
		);
		expect(workerOf(config)).toEqual({ worker: "{{name}}-auth", authUrl: "{{auth_url}}" });
		expect(
			parseJsonc(`{
				// a comment, "with quotes"
				"a": "https://x.test/y", /* and, a block */
				"b": ["//not a comment", ",}", "a \\" quote",],
				"c": { "d": 1, /* last */ },
			}`),
		).toEqual({ a: "https://x.test/y", b: ["//not a comment", ",}", 'a " quote'], c: { d: 1 } });
	});

	it("pages through Cloudflare's lists, and names the error without the token", async () => {
		const pages = [[{ id: "a" }, { id: "b" }], [{ id: "c" }]];
		const cf = cloudflare(ACCOUNT, TOKEN, (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith("/apps")) {
				const page = Number(url.searchParams.get("page"));
				return Response.json({
					success: true,
					errors: [],
					result: pages[page - 1],
					result_info: { total_pages: 2 },
				});
			}
			return Response.json(
				{
					success: false,
					errors: [{ code: 10000, message: "Authentication error" }],
					result: null,
				},
				{ status: 403 },
			);
		}) as typeof fetch);
		expect(await cf.list("/apps")).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
		const error = await cf.get("/organizations").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CloudflareError);
		expect((error as CloudflareError).status).toBe(403);
		expect(String((error as Error).message)).toContain("10000 Authentication error");
		expect(String((error as Error).message)).not.toContain(TOKEN);
	});
});
