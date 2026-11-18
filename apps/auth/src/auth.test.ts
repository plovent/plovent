/**
 * The authorization an MCP client drives, end to end against the Worker on
 * D1: register, send the person to sign in — by account or by API token —
 * consent, redeem the code with PKCE, and get a token the MCP endpoint can
 * check; and every limit on what the token may carry.
 */

import { PRESETS, OAUTH_WRITES, READ_SCOPES } from "@plovent/api/scopes";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import type { Auth } from "./auth.ts";
import { beforeAll, describe, expect, it, vi } from "vitest";

declare global {
	namespace Cloudflare {
		interface Env {
			AUTH_DB: D1Database;
			TOKENS: Fetcher;
			TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
			EMAIL?: SendEmail;
		}
	}
}

const AUTH = "https://auth.test";
const RESOURCE = "https://mcp.test/mcp";
const REDIRECT = "https://client.test/callback";

beforeAll(async () => {
	await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

type Handle = (request: Request) => Promise<Response>;

/** A browser, as far as the flow needs one: its cookies, and redirects left to the test. */
function browser(
	handle: Handle = (request) => SELF.fetch(request),
	jar = new Map<string, string>(),
) {
	const go = async (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		if (jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
		headers.set("origin", AUTH);
		const response = await handle(
			new Request(new URL(path, AUTH), { ...init, headers, redirect: "manual" }),
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const [name, ...value] = (pair as string).split("=");
			jar.set(name as string, value.join("="));
		}
		return response;
	};
	/** The same browser, cookies and all, at another instance of the server. */
	go.at = (other: Handle) => browser(other, jar);
	return go;
}

/** The signed part of a page's query, as the provider's own client passes it on. */
function signedQuery(location: string): string {
	const params = new URL(location, AUTH).searchParams;
	const names = new Set(params.getAll("ba_param"));
	const out = new URLSearchParams();
	for (const [k, v] of params)
		if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
	return out.toString();
}

const b64u = (bytes: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function pkce() {
	const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)).buffer);
	const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	return { verifier, challenge };
}

const json = (body: unknown) => ({
	method: "POST",
	headers: { "content-type": "application/json", accept: "application/json" },
	body: JSON.stringify(body),
});

async function register(scope: string): Promise<string> {
	const response = await SELF.fetch(
		`${AUTH}/api/auth/oauth2/register`,
		json({
			client_name: "Test client",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			scope,
		}),
	);
	const body = (await response.json()) as { client_id?: string };
	expect(response.status, JSON.stringify(body)).toBeLessThan(300);
	return body.client_id as string;
}

/** Signs in one way or another mid-authorization, consents, and redeems the code. */
async function authorize(options: {
	scope: string;
	signIn: (go: ReturnType<typeof browser>, oauth_query: string) => Promise<Response>;
	grant?: string;
}) {
	const go = browser();
	const clientId = await register(options.scope);
	const { verifier, challenge } = await pkce();
	const authorizeUrl = `/api/auth/oauth2/authorize?${new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope: options.scope,
		state: "s-1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: RESOURCE,
	})}`;
	const toSignIn = await go(authorizeUrl);
	expect(toSignIn.status, await toSignIn.clone().text()).toBe(302);
	const signInLocation = toSignIn.headers.get("location") as string;
	expect(new URL(signInLocation, AUTH).pathname).toBe("/sign-in");
	const signedIn = await options.signIn(go, signedQuery(signInLocation));
	// A sign-in the page posts answers where to go next; one that comes back
	// from an identity provider redirects there.
	let consentLocation = signedIn.headers.get("location") ?? "";
	if (!consentLocation) {
		const next = (await signedIn.json()) as { url?: string; redirect_uri?: string };
		expect(signedIn.status, JSON.stringify(next)).toBe(200);
		consentLocation = next.url ?? next.redirect_uri ?? "";
	}
	expect(new URL(consentLocation, AUTH).pathname, consentLocation).toBe("/consent");
	const page = await go(consentLocation);
	expect(page.status).toBe(200);
	const consented = await go(
		"/api/auth/oauth2/consent",
		json({
			accept: true,
			scope: options.grant ?? options.scope,
			oauth_query: signedQuery(consentLocation),
		}),
	);
	const redirected = (await consented.json()) as { redirect_uri?: string; url?: string };
	expect(consented.status, JSON.stringify(redirected)).toBe(200);
	const back = new URL(redirected.redirect_uri ?? redirected.url ?? "");
	expect(back.origin + back.pathname).toBe(REDIRECT);
	expect(back.searchParams.get("state")).toBe("s-1");
	const token = await SELF.fetch(`${AUTH}/api/auth/oauth2/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: back.searchParams.get("code") ?? "",
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: verifier,
			resource: RESOURCE,
		}),
	});
	return {
		status: token.status,
		body: (await token.json()) as Record<string, unknown>,
		consentPage: await page.text(),
		clientId,
	};
}

async function claims(accessToken: string) {
	const jwks = (await (await SELF.fetch(`${AUTH}/api/auth/jwks`)).json()) as { keys: never[] };
	return (
		await jwtVerify(accessToken, createLocalJWKSet(jwks), {
			issuer: `${AUTH}/api/auth`,
			audience: RESOURCE,
		})
	).payload;
}

describe("the authorization server", () => {
	it("publishes its metadata where RFC 8414 puts it, PKCE and client metadata documents among it", async () => {
		const response = await SELF.fetch(`${AUTH}/.well-known/oauth-authorization-server/api/auth`);
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as Record<string, unknown>;
		expect(metadata).toMatchObject({
			issuer: `${AUTH}/api/auth`,
			authorization_endpoint: `${AUTH}/api/auth/oauth2/authorize`,
			token_endpoint: `${AUTH}/api/auth/oauth2/token`,
			code_challenge_methods_supported: expect.arrayContaining(["S256"]),
		});
		expect(metadata.client_id_metadata_document_supported).toBe(true);
		// Which version answered, where it is bound: what a deploy's checks ask first (scripts/smoke.ts).
		const version = (env as { CF_VERSION_METADATA?: { id: string } }).CF_VERSION_METADATA?.id;
		expect(version).toEqual(expect.any(String));
		expect(response.headers.get("x-plovent-version")).toBe(version);
	});

	it("ticks the viewer's reads and recordings on the consent page, and leaves the rest of people's data to be ticked", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "consent@example.com",
				name: "C",
				password: "a-long-password-1",
				scopes: ["analyst"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage } = await authorize({
			scope: "query:read dashboard:read event:read session_recording:read",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "consent@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		const box = (scope: string) =>
			new RegExp(`value="${scope}" ?([a-z]*)>`).exec(consentPage)?.[1] ?? "missing";
		expect(box("query:read")).toBe("checked");
		expect(box("dashboard:read")).toBe("checked");
		expect(box("event:read")).toBe("");
		// The agent template's since 2026-10-16: what a visit was, to diagnose it (API.md §3.2).
		expect(box("session_recording:read")).toBe("checked");
		expect(consentPage).toContain("People's data");
		expect(consentPage).not.toMatch(
			/People's data<\/strong><br><small class="muted">[^<]*recordings/,
		);
		// The setup page starts at the viewer's too.
		const setup = await (await SELF.fetch(`${AUTH}/setup`)).text();
		expect(setup).toMatch(/value="query:read" checked>/);
		expect(setup).toMatch(/value="person:read" >/);
	});

	it("ticks the agent template, within the person's cap, and offers full access unticked to a person with it", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "writes@example.com",
				name: "W",
				password: "a-long-password-1",
				scopes: ["editor"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage } = await authorize({
			scope:
				"query:read activity_log:read feature_flag:write experiment:write annotation:write event_definition:write property_definition:write llm_skill:write hog_function:write insight:write alert:write event:read full_access",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "writes@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		const box = (scope: string) =>
			new RegExp(`value="${scope}" ?([a-z]*)>`).exec(consentPage)?.[1] ?? "missing";
		// The main feature, the `agent` template: changing flags, experiments and annotations within
		// the project's limits, and their record (API.md §3.2, §5.45).
		expect(box("feature_flag:write")).toBe("checked");
		expect(box("experiment:write")).toBe("checked");
		expect(box("activity_log:read")).toBe("checked");
		expect(box("annotation:write")).toBe("checked");
		// Since 2026-10-21: context for the next agent, its skill waiting for a person's approval.
		expect(box("event_definition:write")).toBe("checked");
		expect(box("property_definition:write")).toBe("checked");
		expect(box("llm_skill:write")).toBe("checked");
		// Beyond the editor this person is, so theirs to grant only were their role an admin's.
		expect(box("hog_function:write")).toBe("disabled");
		// Since 2026-10-21: an agent sets up its own alerts; where they send waits for a person.
		expect(box("insight:write")).toBe("checked");
		expect(box("alert:write")).toBe("checked");
		expect(consentPage).toContain("waits for a person with full access to approve it");
		expect(consentPage).toContain("and so does a destination it proposes");
		expect(box("event:read")).toBe("");
		// An editor has full access to grant: offered, never ticked unasked, and said plainly.
		expect(box("full_access")).toBe("");
		expect(consentPage).toContain("skip this project's limits and automatic rollback");
		expect(consentPage).toContain("Changes it may make");
		expect(consentPage).toContain("make the changes you allow below");
		expect(consentPage).not.toContain("It can only read");
	});

	it("never offers an assistant the app's own writes, a cap's for proxy secrets alone", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "app-writes@example.com",
				name: "A",
				password: "a-long-password-1",
				scopes: ["admin"],
			}),
		);
		expect(made.status).toBe(200);
		// No client may ask for them, though this admin's cap holds both.
		for (const scope of ["token:write", "project:write"]) {
			const registered = await SELF.fetch(
				`${AUTH}/api/auth/oauth2/register`,
				json({
					client_name: "Test client",
					redirect_uris: [REDIRECT],
					token_endpoint_auth_method: "none",
					grant_types: ["authorization_code"],
					response_types: ["code"],
					scope: `query:read ${scope}`,
				}),
			);
			expect(registered.status, scope).toBe(400);
			expect(await registered.json()).toMatchObject({ error: "invalid_scope" });
		}
		// And what one is granted carries neither.
		const { status, body } = await authorize({
			scope: "query:read",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "app-writes@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		expect(status).toBe(200);
		expect(String((await claims(body.access_token as string)).scope).split(" ")).toEqual([
			"query:read",
		]);
	});

	it("never lets a person grant a write beyond their cap", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "reader@example.com",
				name: "R",
				password: "a-long-password-1",
				scopes: ["analyst"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage } = await authorize({
			scope: "query:read feature_flag:write",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "reader@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		expect(consentPage).toMatch(/value="feature_flag:write" disabled>/);
	});

	it("never offers full access to a person whose own role lacks it", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "agentish@example.com",
				name: "A",
				password: "a-long-password-1",
				scopes: ["agent"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage } = await authorize({
			scope: "query:read feature_flag:write full_access",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "agentish@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		expect(consentPage).toMatch(/value="feature_flag:write" checked>/);
		expect(consentPage).not.toContain('value="full_access"');
	});

	it("offers surveys', early access features' and cohorts' writes unticked, outside the agent template, a parked product's not at all", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "owners@example.com",
				name: "O",
				password: "a-long-password-1",
				scopes: ["editor"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage, status, body } = await authorize({
			scope:
				"query:read feature_flag:write cohort:write early_access_feature:write survey:write survey:read",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "owners@example.com", password: "a-long-password-1", oauth_query }),
				),
			// What a person ticks: one of them.
			grant: "query:read feature_flag:write cohort:write",
		});
		const box = (scope: string) =>
			new RegExp(`value="${scope}" ?([a-z]*)>`).exec(consentPage)?.[1] ?? "missing";
		expect(box("feature_flag:write")).toBe("checked");
		// Offered within the person's cap, never ticked unasked (API.md §9).
		expect(box("cohort:write")).toBe("");
		expect(box("early_access_feature:write")).toBe("");
		expect(consentPage).toContain("Surveys, early access features and cohorts");
		expect(consentPage).toContain("to a person to approve where it has none");
		// The stand-in's deployment parks surveys: their scopes are shown, and not grantable.
		expect(box("survey:write")).toBe("disabled");
		expect(box("survey:read")).toBe("disabled");
		expect(consentPage).toContain("this deployment parks it");
		expect(status, JSON.stringify(body)).toBe(200);
		expect(String((await claims(body.access_token as string)).scope).split(" ")).toContain(
			"cohort:write",
		);
	});

	it("never lets a person on the agent template grant surveys', features' or cohorts' writes", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "agent-owners@example.com",
				name: "A",
				password: "a-long-password-1",
				scopes: ["agent"],
			}),
		);
		expect(made.status).toBe(200);
		const { consentPage } = await authorize({
			scope: "query:read cohort:write early_access_feature:write",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "agent-owners@example.com", password: "a-long-password-1", oauth_query }),
				),
			grant: "query:read",
		});
		expect(consentPage).toMatch(/value="cohort:write" disabled>/);
		expect(consentPage).toMatch(/value="early_access_feature:write" disabled>/);
		expect(consentPage).toContain("your sign-in may not grant this");
	});

	it("gives an editor's and an admin's cap every write OAuth offers, and the agent template's none of surveys', features' or cohorts'", async () => {
		const scopesOf = async (email: string, scopes: string[]) => {
			const made = await SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				json({ token: "owner-token", email, name: "P", password: "a-long-password-1", scopes }),
			);
			expect(made.status, await made.clone().text()).toBe(200);
			const row = await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE email = ?")
				.bind(email)
				.first();
			return String(row?.scopes).split(" ");
		};
		const owners = ["survey:write", "early_access_feature:write", "cohort:write"];
		const editor = await scopesOf("cap-editor@example.com", ["editor"]);
		const admin = await scopesOf("cap-admin@example.com", ["admin"]);
		for (const scope of [...OAUTH_WRITES, "full_access"]) expect(admin, scope).toContain(scope);
		// Destinations send data out, which is beyond an editor: an admin decides an agent's.
		for (const scope of [...OAUTH_WRITES, "full_access"])
			if (scope === "hog_function:write") expect(editor, scope).not.toContain(scope);
			else expect(editor, scope).toContain(scope);
		const agent = await scopesOf("cap-agent@example.com", ["agent"]);
		for (const scope of owners) expect(agent, scope).not.toContain(scope);
		expect(agent).toContain("feature_flag:write");
		for (const scope of [
			"event_definition:write",
			"property_definition:write",
			"llm_skill:write",
			"hog_function:write",
		])
			expect(agent, scope).toContain(scope);
		expect(PRESETS.agent).not.toContain("cohort:write");
		expect(PRESETS.agent).not.toContain("project:write");
	});

	it("gives full access to an account only from a token that has it", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "site-admin-token",
				email: "editor-b@example.com",
				name: "E",
				password: "a-long-password-1",
				scopes: ["editor"],
				projects: ["site-b"],
			}),
		);
		expect(made.status).toBe(403);
		expect(await made.text()).toContain("cannot give full access");
	});

	it("makes an account from presets, as the reads they cover, and refuses a name that is neither", async () => {
		const account = (email: string, scopes: string[]) =>
			SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				json({ token: "owner-token", email, name: "P", password: "a-long-password-1", scopes }),
			);
		const scopesOf = async (email: string) =>
			(await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE email = ?").bind(email).first())
				?.scopes;
		expect((await account("viewer@example.com", ["viewer"])).status).toBe(200);
		const viewer = READ_SCOPES.filter((scope) =>
			(PRESETS.viewer as readonly string[]).includes(scope),
		);
		expect(await scopesOf("viewer@example.com")).toBe([...viewer, "offline_access"].join(" "));
		expect((await account("editor@example.com", ["editor"])).status).toBe(200);
		// An editor's adds the writes OAuth offers but destinations', which send data out and are
		// beyond an editor, and full access to grant (API.md §3.2, §5.45).
		expect(await scopesOf("editor@example.com")).toBe(
			[
				...READ_SCOPES,
				...OAUTH_WRITES.filter((scope) => scope !== "hog_function:write"),
				// The props editor, the editor's as the marketer's (§5.67).
				"slot_draft:write",
				"full_access",
				"offline_access",
			].join(" "),
		);
		// The agent template's: limited, so no full access to grant.
		expect((await account("agent@example.com", ["agent"])).status).toBe(200);
		expect(String(await scopesOf("agent@example.com")).split(" ")).not.toContain("full_access");
		// A write preset gives the reads its writes hold, and those writes OAuth offers:
		// error tracking's since 2026-11-09, the agent template's.
		expect((await account("maps@example.com", ["source_map_upload"])).status).toBe(200);
		expect(await scopesOf("maps@example.com")).toBe(
			"error_tracking:read error_tracking:write offline_access",
		);
		const unknown = await account("nope@example.com", ["nope"]);
		expect(unknown.status).toBe(400);
		expect(await unknown.text()).toContain("nope: not one of");
	});

	it("makes accounts only for a token that may manage tokens", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "reader-token",
				email: "no@example.com",
				name: "No",
				password: "a-long-password-1",
				scopes: ["query:read"],
			}),
		);
		expect(made.status).toBe(403);
	});

	it("gives an account no scope its maker's token does not hold itself, as the API issues no token more than its issuer has", async () => {
		const account = (email: string, scopes: string[]) =>
			SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				json({
					token: "flag-manager-token",
					email,
					name: "F",
					password: "a-long-password-1",
					scopes,
				}),
			);
		// It manages tokens and changes flags: no read of people's data is its to give, named or by a preset.
		for (const scopes of [["query:read"], ["analyst"], ["feature_flag:write", "person:read"]]) {
			const refused = await account("beyond@example.com", scopes);
			expect(refused.status, scopes.join(" ")).toBe(403);
			expect(await refused.text(), scopes.join(" ")).toContain("That token does not hold");
		}
		const named = await account("beyond@example.com", [
			"feature_flag:read",
			"query:read",
			"event:read",
		]);
		expect(((await named.json()) as { message: string }).message).toBe(
			"That token does not hold query:read, event:read, so cannot give them.",
		);
		expect(await capOf("beyond@example.com")).toBeUndefined();
		// What it holds it gives, and the read its write holds.
		expect((await account("flags@example.com", ["feature_flag:write"])).status).toBe(200);
		expect(await capOf("flags@example.com")).toBe(
			"feature_flag:read feature_flag:write offline_access",
		);
		expect((await account("flag-reader@example.com", ["feature_flag:read"])).status).toBe(200);
		expect(await capOf("flag-reader@example.com")).toBe("feature_flag:read offline_access");
	});

	it("issues a token bound to the MCP endpoint to an account, carrying what it consented to", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "ada@example.com",
				name: "Ada",
				password: "a-long-password-1",
				scopes: ["query:read", "event:read"],
			}),
		);
		expect(made.status, await made.clone().text()).toBe(200);
		const { status, body, consentPage } = await authorize({
			scope: "query:read event:read offline_access",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "ada@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		expect(consentPage).toContain("Allow Test client?");
		// Whatever a client calls itself, the page says where the grant goes.
		expect(consentPage).toContain("access goes to <strong>client.test</strong>");
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body.token_type).toMatch(/bearer/i);
		expect(typeof body.refresh_token).toBe("string");
		const payload = await claims(body.access_token as string);
		expect(String(payload.scope).split(" ").sort()).toEqual([
			"event:read",
			"offline_access",
			"query:read",
		]);
	});

	it("refuses a token for more than the person may grant, whatever the consent sent", async () => {
		const { status, body } = await authorize({
			scope: "query:read sql:read",
			signIn: (go, oauth_query) =>
				go(
					"/api/auth/sign-in/email",
					json({ email: "ada@example.com", password: "a-long-password-1", oauth_query }),
				),
		});
		expect(status).not.toBe(200);
		expect(JSON.stringify(body)).toContain("may not grant sql:read");
	});

	it("refuses a token for more than a person given full access and the app's own writes was named: they are not everything, which `admin` is by its name", async () => {
		const account = (email: string, scopes: string[]) =>
			SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				json({ token: "owner-token", email, name: "T", password: "a-long-password-1", scopes }),
			);
		const as = (email: string) => (go: ReturnType<typeof browser>, oauth_query: string) =>
			go("/api/auth/sign-in/email", json({ email, password: "a-long-password-1", oauth_query }));
		// The three a cap was read as everything by, until 2026-11-12, beside one read.
		const three = ["query:read", "full_access", "token:write", "project:write"];
		expect((await account("three@example.com", three)).status).toBe(200);
		expect(await capOf("three@example.com")).toBe(
			"query:read project:read full_access token:write project:write offline_access",
		);
		const beyond = await authorize({
			scope: "query:read sql:read",
			signIn: as("three@example.com"),
		});
		expect(beyond.status).not.toBe(200);
		expect(JSON.stringify(beyond.body)).toContain("may not grant sql:read");
		const within = await authorize({
			scope: "query:read full_access",
			signIn: as("three@example.com"),
		});
		expect(within.status, JSON.stringify(within.body)).toBe(200);
		// Signed in as an API token that holds the three, and not everything: the same.
		const token = await authorize({
			scope: "query:read sql:read",
			signIn: (go, oauth_query) =>
				go("/api/auth/sign-in/api-token", json({ token: "secrets-manager-token", oauth_query })),
		});
		expect(token.status).not.toBe(200);
		expect(JSON.stringify(token.body)).toContain("may not grant sql:read");

		// Everything, named by a token that holds it: stored marked, and any scope OAuth offers.
		expect((await account("everything@example.com", ["admin"])).status).toBe(200);
		expect(
			String(await capOf("everything@example.com"))
				.split(" ")
				.slice(-2),
		).toEqual(["*", "offline_access"]);
		const any = await authorize({
			scope: "query:read sql:read error_tracking:write",
			signIn: as("everything@example.com"),
		});
		expect(any.status, JSON.stringify(any.body)).toBe(200);
		// The mark is no scope: none is asked for by it, or carried.
		expect(
			String((await claims(any.body.access_token as string)).scope)
				.split(" ")
				.sort(),
		).toEqual(["error_tracking:write", "query:read", "sql:read"]);
	});

	it("signs a person in as an API token, capped at what it holds and with no refresh", async () => {
		const { status, body } = await authorize({
			scope: "query:read",
			signIn: (go, oauth_query) =>
				go("/api/auth/sign-in/api-token", json({ token: "reader-token", oauth_query })),
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect((await claims(body.access_token as string)).scope).toBe("query:read");
		const beyond = await authorize({
			scope: "query:read offline_access",
			signIn: (go, oauth_query) =>
				go("/api/auth/sign-in/api-token", json({ token: "reader-token", oauth_query })),
		});
		expect(beyond.status).not.toBe(200);
		expect(JSON.stringify(beyond.body)).toContain("may not grant offline_access");
		// Nor of a token that holds everything: every scope is its person's, and no refresh.
		const all = (scope: string) =>
			authorize({
				scope,
				signIn: (go, oauth_query) =>
					go("/api/auth/sign-in/api-token", json({ token: "owner-token", oauth_query })),
			});
		const every = await all("query:read sql:read error_tracking:write");
		expect(every.status, JSON.stringify(every.body)).toBe(200);
		expect(every.body.refresh_token).toBeUndefined();
		const kept = await all("query:read offline_access");
		expect(kept.status).not.toBe(200);
		expect(JSON.stringify(kept.body)).toContain("may not grant offline_access");
	});

	it("carries the projects of the token a person signed in as into every token issued them", async () => {
		const { status, body } = await authorize({
			scope: "query:read",
			signIn: (go, oauth_query) =>
				go("/api/auth/sign-in/api-token", json({ token: "reader-token", oauth_query })),
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect((await claims(body.access_token as string)).projects).toEqual(["site-a"]);
	});

	it("makes an account for the maker's projects, or some within their reach, and no other", async () => {
		const account = (token: string, email: string, projects?: string[]) =>
			SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				json({
					token,
					email,
					name: "Site",
					password: "a-long-password-1",
					scopes: ["query:read"],
					...(projects === undefined ? {} : { projects }),
				}),
			);
		const every = await account("site-admin-token", "every@example.com", ["*"]);
		expect(every.status).toBe(403);
		expect(await every.text()).toContain(
			"acts on the projects “site-b” and “site-c”, so cannot give every project",
		);
		expect((await account("site-admin-token", "a@example.com", ["site-a"])).status).toBe(403);
		expect((await account("site-admin-token", "ab@example.com", ["site-b", "site-a"])).status).toBe(
			403,
		);
		expect((await account("owner-token", "z@example.com", ["site-z"])).status).toBe(200);
		const projectsOf = async (email: string) => {
			const { status, body } = await authorize({
				scope: "query:read",
				signIn: (go, oauth_query) =>
					go(
						"/api/auth/sign-in/email",
						json({ email, password: "a-long-password-1", oauth_query }),
					),
			});
			expect(status, JSON.stringify(body)).toBe(200);
			return (await claims(body.access_token as string)).projects;
		};
		// Named none: one, as a token the API issues, not all the maker's.
		expect((await account("site-admin-token", "b@example.com")).status).toBe(200);
		expect(await projectsOf("b@example.com")).toEqual(["site-b"]);
		expect((await account("owner-token", "default@example.com")).status).toBe(200);
		expect(await projectsOf("default@example.com")).toEqual(["default"]);
		expect((await account("site-admin-token", "bc@example.com", ["site-b", "site-c"])).status).toBe(
			200,
		);
		expect(await projectsOf("bc@example.com")).toEqual(["site-b", "site-c"]);
		expect((await account("site-admin-token", "c@example.com", ["site-c"])).status).toBe(200);
		expect(await projectsOf("c@example.com")).toEqual(["site-c"]);
	});

	it("refuses a token it does not know", async () => {
		const go = browser();
		const response = await go("/api/auth/sign-in/api-token", json({ token: "nope" }));
		expect(response.status).toBe(401);
	});

	it("refuses ADMIN_TOKEN, to sign in and to make accounts: it issues a token, and that does", async () => {
		const signIn = await browser()("/api/auth/sign-in/api-token", json({ token: "admin-token" }));
		expect(signIn.status).toBe(403);
		expect(await signIn.text()).toContain("break-glass");
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "admin-token",
				email: "glass@example.com",
				name: "G",
				password: "a-long-password-1",
				scopes: ["query:read"],
			}),
		);
		expect(made.status).toBe(403);
		expect(await made.text()).toContain("POST /v0/tokens");
		expect(await capOf("glass@example.com")).toBeUndefined();
	});

	it("makes no account under the address a token's person has, which would be taken for them", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "token-tok_d02@tokens.invalid",
				name: "Not a token",
				password: "a-long-password-1",
				scopes: ["query:read"],
			}),
		);
		expect(made.status).toBe(400);
		expect(await made.text()).toContain("kept for people signed in as API tokens");
	});
});

// ---------------------------------------------------------------------------
// A token sign-in lasts only while its token does: the API is asked again, by
// the token's id through its `Tokens` entrypoint, before anything is granted.

/** Revokes a token, as `DELETE /v0/tokens/{id}` would: the stand-in's lever. */
const revoke = (id: string) =>
	env.TOKENS.fetch(`https://tokens.internal/_test/revoke/${id}`, { method: "POST" });

/** Signs in as an API token mid-authorization, up to the consent page: where each test goes on from. */
async function upToConsent(token: string, scope = "query:read") {
	const go = browser();
	const clientId = await register(scope);
	const { verifier, challenge } = await pkce();
	const toSignIn = await go(
		`/api/auth/oauth2/authorize?${new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: REDIRECT,
			scope,
			state: "s-1",
			code_challenge: challenge,
			code_challenge_method: "S256",
			resource: RESOURCE,
		})}`,
	);
	const signedIn = await go(
		"/api/auth/sign-in/api-token",
		json({ token, oauth_query: signedQuery(toSignIn.headers.get("location") as string) }),
	);
	expect(signedIn.status, await signedIn.clone().text()).toBe(200);
	const next = (await signedIn.json()) as { url?: string; redirect_uri?: string };
	const consentLocation = next.url ?? next.redirect_uri ?? "";
	const consent = () =>
		go(
			"/api/auth/oauth2/consent",
			json({ accept: true, scope, oauth_query: signedQuery(consentLocation) }),
		);
	const redeem = (code: string) =>
		SELF.fetch(`${AUTH}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: REDIRECT,
				client_id: clientId,
				code_verifier: verifier,
				resource: RESOURCE,
			}),
		});
	return { go, consentLocation, consent, redeem };
}

const tokenPerson = (id: string) =>
	env.AUTH_DB.prepare("SELECT id FROM user WHERE email = ?")
		.bind(`token-${id}@tokens.invalid`)
		.first();

describe("a person signed in as an API token", () => {
	it("is refused consent once the token is revoked, and their person and sessions go with it", async () => {
		const { go, consentLocation, consent } = await upToConsent("doomed-consent-token");
		expect((await go(consentLocation)).status).toBe(200);
		expect(await tokenPerson("tok_d01")).not.toBeNull();
		await revoke("tok_d01");
		const refused = await consent();
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("revoked or has expired");
		expect(await tokenPerson("tok_d01")).toBeNull();
		// Its session went with it: the consent page sends them to sign in again.
		const page = await go(consentLocation);
		expect(page.status).toBe(302);
		expect(new URL(page.headers.get("location") as string, AUTH).pathname).toBe("/sign-in");
		// And signing in again with it is refused: it is no token now.
		expect(
			(await go("/api/auth/sign-in/api-token", json({ token: "doomed-consent-token" }))).status,
		).toBe(401);
	});

	it("counts the agents a person consented to, for the app's first steps", async () => {
		const { go, consent } = await upToConsent("agent-count-token");
		const agents = async () =>
			((await (await go("/api/auth/agents")).json()) as { connected: number }).connected;
		expect(await agents()).toBe(0);
		expect((await consent()).status).toBe(200);
		expect(await agents()).toBe(1);
		expect((await browser()("/api/auth/agents")).status).toBe(401);
	});

	it("is issued no token once the token is revoked, though it consented before", async () => {
		const { consent, redeem } = await upToConsent("doomed-issue-token");
		const consented = await consent();
		expect(consented.status).toBe(200);
		const back = new URL(
			((await consented.json()) as { url?: string; redirect_uri?: string }).url ?? "",
		);
		await revoke("tok_d02");
		const token = await redeem(back.searchParams.get("code") ?? "");
		expect(token.status).not.toBe(200);
		expect(await token.text()).toContain("revoked or has expired");
		expect(await tokenPerson("tok_d02")).toBeNull();
	});

	it("is refused for now, and kept, where the API cannot say whether the token lasts", async () => {
		const { consent } = await upToConsent("unanswered-token");
		const refused = await consent();
		expect(refused.status).toBe(503);
		expect(await refused.text()).toContain("temporarily_unavailable");
		expect(await tokenPerson("tok_5e3")).not.toBeNull();
	});

	it("is not let in where the Worker cannot ask again: no TOKENS binding", async () => {
		const { createAuth } = await import("./auth.ts");
		const auth = createAuth({
			...(env as unknown as import("./env.ts").Env),
			TOKENS: undefined,
		});
		const response = await auth.handler(
			new Request(`${AUTH}/api/auth/sign-in/api-token`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: AUTH },
				body: JSON.stringify({ token: "reader-token" }),
			}),
		);
		expect(response.status).toBe(503);
		expect(await response.text()).toContain("TOKENS binding");
	});
});

// ---------------------------------------------------------------------------
// Rate limits, by the address Cloudflare saw (cf-connecting-ip), counted in D1.

/** A request from an address: each test its own, so their counts never meet. */
const from = (address: string, init: RequestInit) => ({
	...init,
	headers: { ...(init.headers as Record<string, string>), "cf-connecting-ip": address },
});

describe("rate limits", () => {
	it("let an address sign in three times in ten seconds, and another address on", async () => {
		const attempt = (address: string) =>
			SELF.fetch(
				`${AUTH}/api/auth/sign-in/email`,
				from(address, json({ email: "nobody@example.com", password: "a-wrong-password" })),
			);
		for (let i = 0; i < 3; i++) expect((await attempt("203.0.113.7")).status).toBe(401);
		const limited = await attempt("203.0.113.7");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("x-retry-after"))).toBeGreaterThan(0);
		expect((await attempt("203.0.113.8")).status).toBe(401);
		// Kept in D1, so every isolate counts the same, by address and path.
		const row = await env.AUTH_DB.prepare('SELECT count FROM "rateLimit" WHERE key = ?')
			.bind("203.0.113.7|/sign-in/email")
			.first<{ count: number }>();
		expect(row?.count).toBe(3);
	});

	it("let an address register ten clients an hour, as dynamic registration has no other bound", async () => {
		const registration = (address: string) =>
			SELF.fetch(
				`${AUTH}/api/auth/oauth2/register`,
				from(
					address,
					json({
						client_name: "Test client",
						redirect_uris: [REDIRECT],
						token_endpoint_auth_method: "none",
						grant_types: ["authorization_code"],
						response_types: ["code"],
						scope: "query:read",
					}),
				),
			);
		for (let i = 0; i < 10; i++)
			expect((await registration("198.51.100.9")).status, `registration ${i + 1}`).toBeLessThan(
				300,
			);
		expect((await registration("198.51.100.9")).status).toBe(429);
		expect((await registration("198.51.100.10")).status).toBeLessThan(300);
	});

	it("count an IPv6 address by its /64, so rotating within it does not reset the count", async () => {
		const attempt = (address: string) =>
			SELF.fetch(`${AUTH}/api/auth/sign-in/api-token`, from(address, json({ token: "nope" })));
		for (const host of ["1", "2", "3"])
			expect((await attempt(`2001:db8:5:6::${host}`)).status).toBe(401);
		expect((await attempt("2001:db8:5:6::4")).status).toBe(429);
	});

	it("leave alone what comes without an address: the deployment's own Worker, through its binding", async () => {
		for (let i = 0; i < 5; i++) {
			const response = await SELF.fetch(
				`${AUTH}/api/auth/sign-in/api-token`,
				json({ token: "nope" }),
			);
			expect(response.status).toBe(401);
		}
		expect((await SELF.fetch(`${AUTH}/api/auth/jwks`)).status).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// Cloudflare Access, as far as an OIDC client sees it: the discovery document
// an Access for SaaS application publishes, its token endpoint (client secret
// and PKCE checked, refresh tokens that rotate), RS256 ID tokens its key set
// verifies, and userinfo. Signing in at Access is the person's part: the test
// plays it, and the code it hands back says who signed in. After that, what
// Access says of someone is its directory's, which a test may change: their
// groups, and whether its policy still lets them in.

const ACCESS_CLIENT = "access-client-1";
const ACCESS_SECRET = "access-secret-1";
const ACCESS_BASE = `https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${ACCESS_CLIENT}`;

interface AccessPerson {
	sub: string;
	email: string;
	name?: string;
	/** As Access passes IdP groups on: names, or for some IdPs objects. */
	groups?: unknown[];
}

interface FakeAccess {
	/** What Access knows of each person now, and whether its policy lets them in. */
	directory: Map<string, AccessPerson & { allowed: boolean }>;
	/** Refreshes Access has answered. */
	refreshes: number;
	/** Every request Access was sent, by its path. */
	asked: string[];
	/** Whether Access answers at all. */
	up: boolean;
	/** Userinfo answering for someone else than the token's holder, as a broken Access might. */
	answerAs?: string;
	/** The next refresh loses a race: another has just spent the token, and kept the next. */
	raceNext?: boolean;
}

/** Runs `use` with the server set up for Access, and Access answering. */
async function withAccess<T>(
	use: (auth: Auth, access: FakeAccess, env: import("./env.ts").Env) => Promise<T>,
	config: Partial<import("./env.ts").Env> = {},
): Promise<T> {
	const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
	const jwk = { ...(await exportJWK(publicKey)), kid: "access-1", alg: "RS256", use: "sig" };
	const access: FakeAccess = { directory: new Map(), refreshes: 0, asked: [], up: true };
	/** Refresh tokens by person: only the latest works, as rotation has it. */
	const latest = new Map<string, string>();
	const tokensFor = (sub: string) => {
		const refresh_token = `refresh:${sub}:${crypto.randomUUID()}`;
		latest.set(sub, refresh_token);
		return { access_token: `access:${sub}`, token_type: "Bearer", expires_in: 300, refresh_token };
	};
	const real = globalThis.fetch;
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (!request.url.startsWith(`${ACCESS_BASE}/`)) return real(input, init);
		const path = request.url.slice(ACCESS_BASE.length);
		access.asked.push(path);
		if (!access.up && path !== "/.well-known/openid-configuration" && path !== "/jwks")
			return new Response("Unavailable", { status: 503 });
		switch (path) {
			case "/.well-known/openid-configuration":
				return Response.json({
					issuer: ACCESS_BASE,
					authorization_endpoint: `${ACCESS_BASE}/authorization`,
					token_endpoint: `${ACCESS_BASE}/token`,
					userinfo_endpoint: `${ACCESS_BASE}/userinfo`,
					jwks_uri: `${ACCESS_BASE}/jwks`,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
				});
			case "/jwks":
				return Response.json({ keys: [jwk] });
			case "/token": {
				const form = new URLSearchParams(await request.text());
				const basic = request.headers.get("authorization")?.match(/^Basic (.+)$/)?.[1];
				const [id, secret] = basic
					? atob(basic).split(":").map(decodeURIComponent)
					: [form.get("client_id"), form.get("client_secret")];
				if (id !== ACCESS_CLIENT || secret !== ACCESS_SECRET)
					return Response.json({ error: "invalid_client" }, { status: 401 });
				if (form.get("grant_type") === "refresh_token") {
					// Access checks the person against its policy before it answers.
					const given = form.get("refresh_token") ?? "";
					const sub = given.split(":")[1] ?? "";
					const person = access.directory.get(sub);
					if (access.raceNext) {
						access.raceNext = false;
						await env.AUTH_DB.prepare(
							"UPDATE account SET refreshToken = ? WHERE providerId = 'cloudflare-access' AND accountId = ?",
						)
							.bind(tokensFor(sub).refresh_token, sub)
							.run();
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					}
					if (latest.get(sub) !== given || !person?.allowed)
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					access.refreshes++;
					return Response.json(tokensFor(sub));
				}
				const said = JSON.parse(atob(form.get("code") ?? "")) as AccessPerson & {
					nonce: string | null;
					challenge: string;
				};
				const verifier = new TextEncoder().encode(form.get("code_verifier") ?? "");
				if (b64u(await crypto.subtle.digest("SHA-256", verifier)) !== said.challenge)
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				const { sub, challenge: _, nonce, ...claims } = said;
				access.directory.set(sub, { sub, ...claims, allowed: true });
				const id_token = await new SignJWT({ ...claims, ...(nonce ? { nonce } : {}) })
					.setProtectedHeader({ alg: "RS256", kid: "access-1" })
					.setIssuer(ACCESS_BASE)
					.setAudience(ACCESS_CLIENT)
					.setSubject(sub)
					.setIssuedAt()
					.setExpirationTime("5m")
					.sign(privateKey);
				return Response.json({ ...tokensFor(sub), id_token });
			}
			case "/userinfo": {
				const sub = request.headers.get("authorization")?.match(/^Bearer access:(.+)$/)?.[1];
				const person = sub ? access.directory.get(sub) : undefined;
				if (!person) return Response.json({ error: "invalid_token" }, { status: 401 });
				const { allowed: _, ...claims } = person;
				return Response.json({ ...claims, ...(access.answerAs ? { sub: access.answerAs } : {}) });
			}
			default:
				return new Response("Not found", { status: 404 });
		}
	};
	try {
		const { createAuth } = await import("./auth.ts");
		const { accessDiscovery, forgetAccessDiscovery } = await import("./access-discovery.ts");
		const accessEnv = {
			...(env as unknown as import("./env.ts").Env),
			ACCESS_DISCOVERY_URL: `${ACCESS_BASE}/.well-known/openid-configuration`,
			ACCESS_CLIENT_ID: ACCESS_CLIENT,
			ACCESS_CLIENT_SECRET: ACCESS_SECRET,
			...config,
		};
		// Built as a request's is, from the document kept as data: the ID token checked against its JWKS.
		forgetAccessDiscovery();
		const discovery = await accessDiscovery(accessEnv.ACCESS_DISCOVERY_URL);
		return await use(createAuth(accessEnv, discovery), access, accessEnv);
	} finally {
		globalThis.fetch = real;
	}
}

/** A refresh, as an MCP client makes one, at the server Access is set up on. */
async function refresh(auth: Auth, clientId: string, refreshToken: string) {
	const response = await auth.handler(
		new Request(`${AUTH}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: clientId,
				resource: RESOURCE,
			}),
		}),
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const capOf = async (email: string) =>
	(await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE email = ?").bind(email).first())
		?.scopes;

/** Access, having signed a person in: where it sends them back, with a code saying who. */
function backFromAccess(authorizationUrl: string, person: AccessPerson): string {
	const to = new URL(authorizationUrl);
	const code = btoa(
		JSON.stringify({
			...person,
			nonce: to.searchParams.get("nonce"),
			challenge: to.searchParams.get("code_challenge"),
		}),
	);
	const back = new URL(to.searchParams.get("redirect_uri") ?? "");
	back.search = new URLSearchParams({ code, state: to.searchParams.get("state") ?? "" }).toString();
	return back.toString();
}

/** Signs in through Access mid-authorization, as the sign-in page's button does. */
const throughAccess =
	(auth: Auth, person: AccessPerson) =>
	async (go: ReturnType<typeof browser>, oauth_query: string) => {
		const atServer = go.at((request) => auth.handler(request));
		const started = await atServer(
			"/api/auth/sign-in/social",
			json({ provider: "cloudflare-access", callbackURL: "/account", oauth_query }),
		);
		const { url } = (await started.json()) as { url: string };
		// Access sends the browser back: a navigation, as a browser makes one.
		return atServer(backFromAccess(url, person), {
			headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
		});
	};

describe("Cloudflare Access, as a way in", () => {
	it("sends a person to Access as an OIDC provider, with PKCE, when it is set up", async () => {
		await withAccess(async (auth) => {
			const response = await auth.handler(
				new Request(`${AUTH}/api/auth/sign-in/social`, {
					method: "POST",
					headers: { "content-type": "application/json", origin: AUTH },
					body: JSON.stringify({ provider: "cloudflare-access", callbackURL: "/account" }),
				}),
			);
			const body = (await response.json()) as { url?: string };
			expect(response.status, JSON.stringify(body)).toBe(200);
			const to = new URL(body.url as string);
			expect(to.origin + to.pathname).toBe(`${ACCESS_BASE}/authorization`);
			expect(to.searchParams.get("client_id")).toBe(ACCESS_CLIENT);
			expect(to.searchParams.get("code_challenge_method")).toBe("S256");
			// Groups, for scopes; offline_access, for a refresh token to ask again with.
			expect(to.searchParams.get("scope")).toBe("openid email profile groups offline_access");
			expect(to.searchParams.get("redirect_uri")).toBe(
				`${AUTH}/api/auth/callback/cloudflare-access`,
			);
		});
	});

	it("signs a person in mid-authorization, to a token no wider than ACCESS_SCOPES, though Access gives no name", async () => {
		await withAccess(async (auth) => {
			// One-time PIN proves an email address, and has no name to give.
			const lin = { sub: "access-lin", email: "lin@example.com" };
			const { status, body } = await authorize({
				scope: "query:read offline_access",
				signIn: throughAccess(auth, lin),
			});
			expect(status, JSON.stringify(body)).toBe(200);
			expect(typeof body.refresh_token).toBe("string");
			const payload = await claims(body.access_token as string);
			expect(String(payload.scope).split(" ").sort()).toEqual(["offline_access", "query:read"]);
			// No projects set for Access: none named, which the API reads as the default alone.
			expect(payload.projects).toBeUndefined();
			expect(
				await env.AUTH_DB.prepare("SELECT name, scopes FROM user WHERE email = ?")
					.bind(lin.email)
					.first(),
			).toEqual({ name: lin.email, scopes: "query:read offline_access" });
			// Signing in again finds the same person, and the same cap holds.
			const beyond = await authorize({
				scope: "query:read sql:read",
				signIn: throughAccess(auth, lin),
			});
			expect(beyond.status).not.toBe(200);
			expect(JSON.stringify(beyond.body)).toContain("may not grant sql:read");
		});
	});

	it("gives each person the projects their groups carry, and no token to one they carry none", async () => {
		await withAccess(
			async (auth) => {
				const shop = { sub: "access-sam", email: "sam@example.com", groups: ["shop-team"] };
				const got = await authorize({ scope: "query:read", signIn: throughAccess(auth, shop) });
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				expect((await claims(got.body.access_token as string)).projects).toEqual(["shop"]);
				const both = {
					sub: "access-ana",
					email: "ana@example.com",
					groups: ["shop-team", { id: "g-9", name: "agency" }],
				};
				const all = await authorize({ scope: "query:read", signIn: throughAccess(auth, both) });
				expect((await claims(all.body.access_token as string)).projects).toEqual(["shop", "blog"]);
				// No group gives them one, and ACCESS_PROJECTS gives no one any.
				const none = { sub: "access-nia", email: "nia@example.com", groups: ["staff"] };
				const refused = await authorize({ scope: "query:read", signIn: throughAccess(auth, none) });
				expect(refused.status).not.toBe(200);
				expect(JSON.stringify(refused.body)).toContain("acts on no project");
			},
			{ ACCESS_GROUP_PROJECTS: JSON.stringify({ "shop-team": "shop", agency: ["shop", "blog"] }) },
		);
	});

	it("gives each person the scopes their groups carry, as Access names the groups", async () => {
		await withAccess(
			async (auth) => {
				const mei = { sub: "access-mei", email: "mei@example.com", groups: ["analysts", "staff"] };
				const got = await authorize({
					scope: "query:read event:read offline_access",
					signIn: throughAccess(auth, mei),
				});
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				expect(await capOf(mei.email)).toBe("query:read event:read offline_access");
				// Some IdPs name a group with an object: its name or its id will do.
				const kai = {
					sub: "access-kai",
					email: "kai@example.com",
					groups: [{ id: "g-7", name: "admins" }],
				};
				const all = await authorize({
					scope: "query:read event:read person:read sql:read",
					signIn: throughAccess(auth, kai),
				});
				expect(all.status, JSON.stringify(all.body)).toBe(200);
				const beyond = await authorize({
					scope: "query:read sql:read",
					signIn: throughAccess(auth, mei),
				});
				expect(JSON.stringify(beyond.body)).toContain("may not grant sql:read");
			},
			{
				ACCESS_GROUP_SCOPES: JSON.stringify({
					analysts: "event:read",
					admins: ["event:read", "person:read", "sql:read"],
				}),
			},
		);
	});

	it("gives a person everything only where a group of theirs names it, never for what their groups come to together", async () => {
		await withAccess(
			async (auth) => {
				// An editor's full access and the app's own writes, from two groups: the three a
				// cap was read as everything by, until 2026-11-12. What the groups give, and no more.
				const noor = { sub: "access-noor", email: "noor@example.com", groups: ["editors", "keys"] };
				const got = await authorize({
					scope: "query:read full_access",
					signIn: throughAccess(auth, noor),
				});
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				expect(
					String(await capOf(noor.email))
						.split(" ")
						.slice(-5),
				).toEqual([
					"full_access",
					"offline_access",
					"token:write",
					"project:write",
					"slot_draft:write",
				]);
				// Destinations' write is beyond an editor, and so beyond them.
				const beyond = await authorize({
					scope: "query:read hog_function:write",
					signIn: throughAccess(auth, noor),
				});
				expect(beyond.status).not.toBe(200);
				expect(JSON.stringify(beyond.body)).toContain("may not grant hog_function:write");
				// A group that is `admin`: everything, stored marked.
				const olu = { sub: "access-olu", email: "olu@example.com", groups: ["owners"] };
				const all = await authorize({
					scope: "query:read hog_function:write",
					signIn: throughAccess(auth, olu),
				});
				expect(all.status, JSON.stringify(all.body)).toBe(200);
				expect(
					String(await capOf(olu.email))
						.split(" ")
						.at(-1),
				).toBe("*");
			},
			{
				ACCESS_GROUP_SCOPES: JSON.stringify({
					editors: "editor",
					keys: "token:write project:write",
					owners: "admin",
				}),
			},
		);
	});

	it("asks Access again at a refresh: its groups then, its refusal, and a refresh token kept through both", async () => {
		await withAccess(
			async (auth, access) => {
				const ola = { sub: "access-ola", email: "ola@example.com", groups: ["analysts"] };
				const granted = await authorize({
					scope: "query:read event:read offline_access",
					signIn: throughAccess(auth, ola),
				});
				expect(granted.status, JSON.stringify(granted.body)).toBe(200);
				const { clientId } = granted;
				let token = granted.body.refresh_token as string;

				// Every refresh asks Access: here it says what it said at sign-in.
				const soon = await refresh(auth, clientId, token);
				expect(soon.status, JSON.stringify(soon.body)).toBe(200);
				expect(access.refreshes).toBe(1);
				token = soon.body.refresh_token as string;

				// Out of the group at the IdP: the next refresh finds it, and may not
				// carry event:read any more. The client's refresh token is not spent.
				(access.directory.get(ola.sub) as AccessPerson).groups = [];
				const narrower = await refresh(auth, clientId, token);
				expect(narrower.status).toBe(403);
				expect(JSON.stringify(narrower.body)).toContain("may not grant event:read");
				expect(access.refreshes).toBe(2);
				expect(await capOf(ola.email)).toBe("query:read offline_access");

				// Back in the group: the same refresh token works.
				(access.directory.get(ola.sub) as AccessPerson).groups = ["analysts"];
				const again = await refresh(auth, clientId, token);
				expect(again.status, JSON.stringify(again.body)).toBe(200);
				token = again.body.refresh_token as string;

				// Access down: refused for now, the refresh token kept.
				access.up = false;
				const down = await refresh(auth, clientId, token);
				expect(down.status).toBe(503);
				expect(JSON.stringify(down.body)).toContain("temporarily_unavailable");
				access.up = true;

				// Access's policy no longer lets them in: refused, and signing in again is the way back.
				const entry = access.directory.get(ola.sub) as { allowed: boolean };
				entry.allowed = false;
				const out = await refresh(auth, clientId, token);
				expect(out.status).toBe(400);
				expect(out.body).toMatchObject({ error: "invalid_grant" });
				expect(String(out.body.error_description)).toContain("no longer lets this person in");
				entry.allowed = true;

				// Access answering for someone else is not taken as an answer.
				access.answerAs = "access-someone-else";
				const other = await refresh(auth, clientId, token);
				expect(other.status).toBe(400);
				expect(String(other.body.error_description)).toContain("answered for someone else");
				access.answerAs = undefined;
				// Access's new tokens were kept all the same: the next refresh asks with them.
				const next = await refresh(auth, clientId, token);
				expect(next.status, JSON.stringify(next.body)).toBe(200);
				token = next.body.refresh_token as string;

				// Another refresh has just spent Access's token and kept the next: its answer stands.
				access.raceNext = true;
				const raced = await refresh(auth, clientId, token);
				expect(raced.status, JSON.stringify(raced.body)).toBe(200);
				token = raced.body.refresh_token as string;

				const back = await refresh(auth, clientId, token);
				expect(back.status, JSON.stringify(back.body)).toBe(200);
				const payload = await claims(back.body.access_token as string);
				expect(String(payload.scope).split(" ").sort()).toEqual([
					"event:read",
					"offline_access",
					"query:read",
				]);
			},
			{ ACCESS_GROUP_SCOPES: JSON.stringify({ analysts: "event:read" }) },
		);
	});

	it("links an account whose email Access vouches for, and takes its scopes from Access from then on", async () => {
		await withAccess(async (auth) => {
			// Ada's account, made with a token earlier, may grant event:read.
			expect(await capOf("ada@example.com")).toBe("query:read event:read offline_access");
			const ada = { sub: "access-ada", email: "ada@example.com" };
			const got = await authorize({
				scope: "query:read offline_access",
				signIn: throughAccess(auth, ada),
			});
			expect(got.status, JSON.stringify(got.body)).toBe(200);
			expect(await capOf(ada.email)).toBe("query:read offline_access");
			const accounts = await env.AUTH_DB.prepare(
				"SELECT providerId FROM account WHERE userId = (SELECT id FROM user WHERE email = ?) ORDER BY providerId",
			)
				.bind(ada.email)
				.all();
			expect(accounts.results.map((a) => a.providerId)).toEqual([
				"cloudflare-access",
				"credential",
			]);
		});
	});

	it("is built for each request, so none waits on another's I/O, and reads Access's discovery document as the isolate keeps it", async () => {
		const { authForRequest } = await import("./auth.ts");
		const { forgetAccessDiscovery } = await import("./access-discovery.ts");
		const discovery = `${ACCESS_BASE}/.well-known/openid-configuration`;
		let asked = 0;
		let up = false;
		const real = globalThis.fetch;
		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			if (new Request(input, init).url !== discovery) return real(input, init);
			asked++;
			return up
				? Response.json({
						issuer: ACCESS_BASE,
						authorization_endpoint: `${ACCESS_BASE}/authorization`,
						token_endpoint: "token",
						jwks_uri: `${ACCESS_BASE}/jwks`,
						id_token_signing_alg_values_supported: ["RS256"],
					})
				: new Response("Unavailable", { status: 503 });
		};
		const realNow = Date.now;
		let now = realNow();
		Date.now = () => now;
		try {
			forgetAccessDiscovery();
			const accessEnv = {
				...(env as unknown as import("./env.ts").Env),
				ACCESS_DISCOVERY_URL: discovery,
				ACCESS_CLIENT_ID: ACCESS_CLIENT,
				ACCESS_CLIENT_SECRET: ACCESS_SECRET,
			};
			const has = async (auth: Awaited<ReturnType<typeof authForRequest>>) =>
				(await auth.$context).socialProviders.some((p) => p.id === "cloudflare-access");
			// Access is down: it is left out, and asked again only after half a minute.
			expect(await has(await authForRequest(accessEnv))).toBe(false);
			expect(await has(await authForRequest(accessEnv))).toBe(false);
			expect(asked).toBe(1);
			up = true;
			now += 31_000;
			const first = await authForRequest(accessEnv);
			expect(await has(first)).toBe(true);
			expect(asked).toBe(2);
			// Every request's own build, from the document kept: Access is not asked again within the hour.
			const second = await authForRequest(accessEnv);
			expect(second).not.toBe(first);
			expect(await has(second)).toBe(true);
			now += 59 * 60_000;
			await (
				await authForRequest(accessEnv)
			).$context;
			expect(asked).toBe(2);
			// Its endpoints made absolute, the sign-in starts at Access's.
			const started = await second.handler(
				new Request(`${AUTH}/api/auth/sign-in/social`, {
					method: "POST",
					headers: { "content-type": "application/json", origin: AUTH },
					body: JSON.stringify({ provider: "cloudflare-access", callbackURL: "/account" }),
				}),
			);
			expect(started.status).toBe(200);
			const to = new URL(((await started.json()) as { url: string }).url);
			expect(to.origin + to.pathname).toBe(`${ACCESS_BASE}/authorization`);
			// After the hour, Access is asked again.
			now += 2 * 60_000;
			await (
				await authForRequest(accessEnv)
			).$context;
			expect(asked).toBe(3);
		} finally {
			globalThis.fetch = real;
			Date.now = realNow;
			forgetAccessDiscovery();
		}
	});
});

// ---------------------------------------------------------------------------
// Passkeys, with a software authenticator: a real P-256 key, and the bytes a
// security key sends — attestation "none", as most passkeys give — so the
// plugin's registration and assertion checks run for real.

/** CBOR, as much as WebAuthn needs: integers, byte and text strings, maps. */
function cbor(value: unknown): Uint8Array {
	const head = (major: number, n: number): number[] =>
		n < 24
			? [(major << 5) | n]
			: n < 256
				? [(major << 5) | 24, n]
				: [(major << 5) | 25, n >> 8, n & 255];
	if (typeof value === "number")
		return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
	if (value instanceof Uint8Array) return Uint8Array.from([...head(2, value.length), ...value]);
	if (typeof value === "string") {
		const bytes = new TextEncoder().encode(value);
		return Uint8Array.from([...head(3, bytes.length), ...bytes]);
	}
	const entries = value instanceof Map ? [...value] : Object.entries(value as object);
	return Uint8Array.from([
		...head(5, entries.length),
		...entries.flatMap(([k, v]) => [...cbor(k), ...cbor(v)]),
	]);
}

const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const sha256 = async (data: Uint8Array | string) =>
	new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			typeof data === "string" ? new TextEncoder().encode(data) : data,
		),
	);
const fromB64u = (s: string) =>
	Uint8Array.from(
		atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)),
		(c) => c.charCodeAt(0),
	);

/** An ECDSA signature as WebAuthn carries it: DER, where WebCrypto gives r ‖ s. */
function der(raw: Uint8Array): Uint8Array {
	const int = (bytes: Uint8Array) => {
		let i = 0;
		while (i < bytes.length - 1 && bytes[i] === 0) i++;
		const trimmed = bytes.slice(i);
		const padded = (trimmed[0] as number) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
		return concat(Uint8Array.of(0x02, padded.length), padded);
	};
	const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
	return concat(Uint8Array.of(0x30, body.length), body);
}

async function authenticator(rpId: string, origin: string) {
	const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
	const credentialId = crypto.getRandomValues(new Uint8Array(16));
	const id = b64u(credentialId.buffer);
	let counter = 0;
	let userHandle = "";
	const authData = async (flags: number, attested?: Uint8Array) =>
		concat(
			await sha256(rpId),
			Uint8Array.of(flags),
			Uint8Array.of(0, 0, 0, counter++),
			attested ?? new Uint8Array(),
		);
	return {
		async create(options: { challenge: string; user: { id: string } }) {
			userHandle = options.user.id;
			const clientData = JSON.stringify({
				type: "webauthn.create",
				challenge: options.challenge,
				origin,
				crossOrigin: false,
			});
			// COSE: EC2, ES256, P-256, and the point.
			const cose = cbor(
				new Map<number, unknown>([
					[1, 2],
					[3, -7],
					[-1, 1],
					[-2, fromB64u(jwk.x as string)],
					[-3, fromB64u(jwk.y as string)],
				]),
			);
			const attested = concat(
				new Uint8Array(16),
				Uint8Array.of(0, credentialId.length),
				credentialId,
				cose,
			);
			// User present and verified, with attested credential data.
			const authenticatorData = await authData(0x45, attested);
			return {
				id,
				rawId: id,
				type: "public-key",
				authenticatorAttachment: "platform",
				response: {
					clientDataJSON: b64u(new TextEncoder().encode(clientData)),
					attestationObject: b64u(cbor({ fmt: "none", attStmt: {}, authData: authenticatorData })),
					transports: ["internal"],
				},
			};
		},
		async get(options: { challenge: string }) {
			const clientData = new TextEncoder().encode(
				JSON.stringify({
					type: "webauthn.get",
					challenge: options.challenge,
					origin,
					crossOrigin: false,
				}),
			);
			const authenticatorData = await authData(0x05);
			const signed = concat(authenticatorData, await sha256(clientData));
			const raw = new Uint8Array(
				await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed),
			);
			return {
				id,
				rawId: id,
				type: "public-key",
				authenticatorAttachment: "platform",
				response: {
					clientDataJSON: b64u(clientData),
					authenticatorData: b64u(authenticatorData),
					signature: b64u(der(raw)),
					userHandle,
				},
			};
		},
	};
}

describe("passkeys", () => {
	it("registers one to an account, and signs in with it mid-authorization, to a token", async () => {
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "grace@example.com",
				name: "Grace",
				password: "another-long-password",
				scopes: ["query:read"],
			}),
		);
		expect(made.status, await made.clone().text()).toBe(200);
		const device = await authenticator("auth.test", AUTH);

		// Signed in with the password, a passkey is added to the account.
		const account = browser();
		const signedIn = await account(
			"/api/auth/sign-in/email",
			json({ email: "grace@example.com", password: "another-long-password" }),
		);
		expect(signedIn.status).toBe(200);
		const registering = (await (
			await account("/api/auth/passkey/generate-register-options")
		).json()) as {
			challenge: string;
			rp: { id: string };
			user: { id: string };
		};
		expect(registering.rp.id).toBe("auth.test");
		const registered = await account(
			"/api/auth/passkey/verify-registration",
			json({ response: await device.create(registering), name: "Test device" }),
		);
		expect(registered.status, await registered.clone().text()).toBe(200);

		// Later, an MCP client sends Grace to sign in: with the passkey, not the password.
		const { status, body } = await authorize({
			scope: "query:read",
			signIn: async (go, oauth_query) => {
				const options = (await (
					await go("/api/auth/passkey/generate-authenticate-options")
				).json()) as {
					challenge: string;
				};
				return go(
					"/api/auth/passkey/verify-authentication",
					json({ response: await device.get(options), oauth_query }),
				);
			},
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect((await claims(body.access_token as string)).scope).toBe("query:read");
	});

	it("refuses an assertion signed by a key the account never registered", async () => {
		const stranger = await authenticator("auth.test", AUTH);
		const go = browser();
		const options = (await (
			await go("/api/auth/passkey/generate-authenticate-options")
		).json()) as { challenge: string };
		const refused = await go(
			"/api/auth/passkey/verify-authentication",
			json({ response: await stranger.get(options) }),
		);
		expect(refused.status).not.toBe(200);
	});

	it("registers none to a person signed in as an API token, who is offered none: it would outlast the token", async () => {
		const go = browser();
		const signedIn = await go("/api/auth/sign-in/api-token", json({ token: "reader-token" }));
		expect(signedIn.status, await signedIn.clone().text()).toBe(200);
		// Refused as a password is, and in its words.
		const options = await go("/api/auth/passkey/generate-register-options");
		expect(options.status).toBe(403);
		expect(((await options.json()) as { message: string }).message).toBe(
			"Signed in as an API token, you sign in with the token.",
		);
		const device = await authenticator("auth.test", AUTH);
		const registered = await go(
			"/api/auth/passkey/verify-registration",
			json({
				response: await device.create({ challenge: "none-was-given", user: { id: "none" } }),
				name: "Test device",
			}),
		);
		expect(registered.status).toBe(403);
		expect((await go("/api/auth/password", json({ password: "a-long-password-1" }))).status).toBe(
			403,
		);
		expect(
			await env.AUTH_DB.prepare(
				"SELECT count(*) AS kept FROM passkey WHERE userId IN (SELECT id FROM user WHERE email = ?)",
			)
				.bind("token-t-reader@tokens.invalid")
				.first("kept"),
		).toBe(0);
		// Their account page offers neither, and its script looks for neither: signing out still works.
		const theirs = await (await go("/account")).text();
		expect(theirs).toContain("Signed in as an API token");
		expect(theirs).not.toContain('id="add-passkey"');
		expect(theirs).not.toContain('id="set-password"');
		expect(theirs).not.toContain('getElementById("add-passkey")');
		expect(theirs).toContain('getElementById("sign-out")');

		// An account's person is offered one as ever, and its registration begins.
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email: "offered@example.com",
				name: "Offered",
				password: "another-long-password",
				scopes: ["query:read"],
			}),
		);
		expect(made.status, await made.clone().text()).toBe(200);
		const account = browser();
		await account(
			"/api/auth/sign-in/email",
			json({ email: "offered@example.com", password: "another-long-password" }),
		);
		const own = await (await account("/account")).text();
		expect(own).toContain('id="add-passkey"');
		expect(own).toContain('getElementById("add-passkey")');
		expect((await account("/api/auth/passkey/generate-register-options")).status).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// Better Auth's own routes this Worker leaves out.

describe("unlinking an account", () => {
	it("is not offered: unlinked from Access, someone it let in would be asked of it no more", async () => {
		const email = "linked@example.com";
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({
				token: "owner-token",
				email,
				name: "Linked",
				password: "another-long-password",
				scopes: ["query:read"],
			}),
		);
		expect(made.status, await made.clone().text()).toBe(200);
		const { user } = (await made.json()) as { user: { id: string } };
		const go = browser();
		const signedIn = await go(
			"/api/auth/sign-in/email",
			json({ email, password: "another-long-password" }),
		);
		expect(signedIn.status).toBe(200);
		// Access's link beside their password, as someone Access vouched for who set one has.
		const now = new Date().toISOString();
		await env.AUTH_DB.prepare(
			"INSERT INTO account (id, accountId, providerId, userId, refreshToken, createdAt, updatedAt) VALUES (?, ?, 'cloudflare-access', ?, ?, ?, ?)",
		)
			.bind("account-access-1", "access-sub-1", user.id, "refresh:access-sub-1", now, now)
			.run();
		const providers = async () =>
			((await (await go("/api/auth/list-accounts")).json()) as { providerId: string }[])
				.map((account) => account.providerId)
				.sort();
		expect(await providers()).toEqual(["cloudflare-access", "credential"]);

		for (const path of ["/api/auth/unlink-account", "/api/auth/unlink-account/"]) {
			const refused = await go(path, json({ accountId: "account-access-1" }));
			expect(refused.status, path).toBe(404);
		}
		// Linked still, and the rest of their account as it was.
		expect(await providers()).toEqual(["cloudflare-access", "credential"]);
	});
});

// ---------------------------------------------------------------------------
// Getting back in ends what the account's assistants were granted: whoever
// knew the password forgotten may have let one in, and a refresh token renews
// with no session.

describe("a password replaced to get back in", () => {
	it("ends its assistants' consents and tokens, so none goes on renewing, and nothing before it is replaced", async () => {
		const email = "recovered@example.com";
		const password = "another-long-password";
		const made = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			json({ token: "owner-token", email, name: "Recovered", password, scopes: ["query:read"] }),
		);
		expect(made.status, await made.clone().text()).toBe(200);
		const { user } = (await made.json()) as { user: { id: string } };
		// An assistant let in, staying connected.
		const { status, body, clientId } = await authorize({
			scope: "query:read offline_access",
			signIn: (go, oauth_query) =>
				go("/api/auth/sign-in/email", json({ email, password, oauth_query })),
		});
		expect(status, JSON.stringify(body)).toBe(200);
		const renew = async (refreshToken: string) => {
			const response = await SELF.fetch(`${AUTH}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: refreshToken,
					client_id: clientId,
					resource: RESOURCE,
				}),
			});
			return { status: response.status, body: (await response.json()) as Record<string, unknown> };
		};
		const kept = async () => {
			const count = (table: string) =>
				env.AUTH_DB.prepare(`SELECT count(*) AS kept FROM ${table} WHERE userId = ?`)
					.bind(user.id)
					.first("kept");
			return {
				consents: await count("oauthConsent"),
				refreshTokens: await count("oauthRefreshToken"),
				accessTokens: await count("oauthAccessToken"),
			};
		};
		const first = await renew(body.refresh_token as string);
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(await kept()).toMatchObject({ consents: 1 });

		// A recovery link, where email is off: the link is the answer.
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const binding = env.EMAIL;
		env.EMAIL = undefined;
		let code = "";
		try {
			const asked = await SELF.fetch(
				`${AUTH}/api/auth/recovery-link`,
				json({ token: "admin-token", email }),
			);
			expect(asked.status, await asked.clone().text()).toBe(200);
			const { url } = (await asked.json()) as { url: string };
			code = url.slice(url.indexOf("#") + 1);
		} finally {
			env.EMAIL = binding;
			errors.mockRestore();
		}
		const go = browser();
		expect((await go("/api/auth/sign-in/owner-link", json({ code }))).status).toBe(200);
		// Signed in to recover ends nothing by itself: the assistant renews still.
		const second = await renew(first.body.refresh_token as string);
		expect(second.status, JSON.stringify(second.body)).toBe(200);

		const replaced = await go("/api/auth/password", json({ password: "a-new-long-password-1" }));
		expect(await replaced.json()).toMatchObject({ replaced: true });
		expect(await kept()).toEqual({ consents: 0, refreshTokens: 0, accessTokens: 0 });
		const refused = await renew(second.body.refresh_token as string);
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ error: "invalid_grant" });
		expect(await (await go("/api/auth/agents")).json()).toEqual({ connected: 0 });
	});
});

// ---------------------------------------------------------------------------
// An account Access let in signs in through Access, and only through it, while
// Access is set up; and its sessions last twelve hours from sign-in, never
// longer for being used. An account Access never let in is as it was.

const HOUR_MS = 3_600_000;
const THROUGH_ACCESS = "Let in by Cloudflare Access, you sign in through Access.";

/** A browser signed in through Access, at the server Access is set up on. */
async function signedInThroughAccess(auth: Auth, person: AccessPerson) {
	const go = browser((request) => auth.handler(request));
	const started = await go(
		"/api/auth/sign-in/social",
		json({ provider: "cloudflare-access", callbackURL: "/account" }),
	);
	const { url } = (await started.json()) as { url: string };
	const back = await go(backFromAccess(url, person), {
		headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
	});
	expect(back.status, await back.clone().text()).toBe(302);
	return go;
}

type Times = { id: string; createdAt: string | number; expiresAt: string | number };

/** An account's sessions, oldest first: when each began and when it ends. */
const sessionsOf = async (email: string) =>
	(
		await env.AUTH_DB.prepare(
			"SELECT id, createdAt, expiresAt FROM session WHERE userId = (SELECT id FROM user WHERE email = ?) ORDER BY createdAt",
		)
			.bind(email)
			.all<Times>()
	).results.map((row) => ({
		id: row.id,
		began: new Date(row.createdAt).getTime(),
		ends: new Date(row.expiresAt).getTime(),
		as: row,
	}));

/** A session's times set, as its row keeps them: as if it had begun and would end then. */
const retime = (session: { id: string; as: Times }, began: number, ends: number) => {
	const kept = (ms: number) =>
		typeof session.as.createdAt === "number" ? ms : new Date(ms).toISOString();
	return env.AUTH_DB.prepare("UPDATE session SET createdAt = ?, expiresAt = ? WHERE id = ?")
		.bind(kept(began), kept(ends), session.id)
		.run();
};

const account = (email: string, password: string) =>
	SELF.fetch(
		`${AUTH}/api/auth/accounts`,
		json({ token: "owner-token", email, name: "Sol", password, scopes: ["query:read"] }),
	);

describe("an account Cloudflare Access let in", () => {
	const PASSWORD = "another-long-password";
	const messageOf = async (response: Response) =>
		((await response.json()) as { message?: string }).message;

	it("signs in through Access alone, twelve hours a session: its password and passkey refused, none added, no link emailed", async () => {
		const email = "sso@example.com";
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockResolvedValue({ messageId: "test" } as never);
		try {
			await withAccess(async (auth, _access, accessEnv) => {
				const { account: accountPage } = await import("./pages.ts");
				const { app } = await import("./app.ts");
				const at = (request: Request) => auth.handler(request);
				// An account with a password and a passkey, from before Access first let it in: its
				// own ways in work, Access set up or not.
				expect((await account(email, PASSWORD)).status).toBe(200);
				const earlier = browser(at);
				expect(
					(await earlier("/api/auth/sign-in/email", json({ email, password: PASSWORD }))).status,
				).toBe(200);
				const device = await authenticator("auth.test", AUTH);
				const registering = (await (
					await earlier("/api/auth/passkey/generate-register-options")
				).json()) as { challenge: string; user: { id: string } };
				const registered = await earlier(
					"/api/auth/passkey/verify-registration",
					json({ response: await device.create(registering), name: "Test device" }),
				);
				expect(registered.status, await registered.clone().text()).toBe(200);

				// Access lets them in: the same person, by their email, and Access's from then on.
				const go = await signedInThroughAccess(auth, { sub: "access-sso", email });
				const [, session] = await sessionsOf(email);
				expect(session).toBeDefined();
				const made = session as NonNullable<typeof session>;
				expect(Math.abs(made.ends - made.began - 12 * HOUR_MS)).toBeLessThan(5_000);
				// Used, by a page, a call and Better Auth's own routes, it ends no later.
				expect((await go("/api/auth/get-session")).status).toBe(200);
				expect((await go("/api/auth/ways-in")).status).toBe(200);
				expect((await go.at((request) => app(request, accessEnv, auth))("/install")).status).toBe(
					200,
				);
				expect((await sessionsOf(email))[1]?.ends).toBe(made.ends);

				// Their password and their passkey sign them in no more, each checked first.
				const wrong = await browser(at)(
					"/api/auth/sign-in/email",
					json({ email, password: "not-their-password" }),
				);
				expect(wrong.status).toBe(401);
				const byPassword = await browser(at)(
					"/api/auth/sign-in/email",
					json({ email, password: PASSWORD }),
				);
				expect(byPassword.status).toBe(403);
				expect(await messageOf(byPassword)).toBe(THROUGH_ACCESS);
				const other = browser(at);
				const options = (await (
					await other("/api/auth/passkey/generate-authenticate-options")
				).json()) as { challenge: string };
				const byPasskey = await other(
					"/api/auth/passkey/verify-authentication",
					json({ response: await device.get(options) }),
				);
				expect(byPasskey.status).toBe(403);
				expect(await messageOf(byPasskey)).toBe(THROUGH_ACCESS);
				expect(await sessionsOf(email)).toHaveLength(2);

				// Nor is one added: no password set, replaced or changed, no passkey registered.
				for (const [path, body] of [
					["/api/auth/password", { password: "a-new-long-password-1" }],
					[
						"/api/auth/change-password",
						{ currentPassword: PASSWORD, newPassword: "a-new-long-password-1" },
					],
					["/api/auth/passkey/verify-registration", { response: {}, name: "Another" }],
				] as const) {
					const refused = await go(path, json(body));
					expect(refused.status, path).toBe(403);
					expect(await messageOf(refused), path).toBe(THROUGH_ACCESS);
				}
				const adding = await go("/api/auth/passkey/generate-register-options");
				expect(adding.status).toBe(403);
				expect(await messageOf(adding)).toBe(THROUGH_ACCESS);
				// Their account page says how they sign in, and offers nothing else.
				const page = await (
					await go.at((request) => accountPage(request, accessEnv, auth))("/account")
				).text();
				expect(page).toContain("Signed in through Cloudflare Access");
				expect(page).not.toContain('id="add-passkey"');
				expect(page).not.toContain('id="set-password"');
				expect(page).not.toContain('getElementById("add-passkey")');
				expect(page).toContain('getElementById("sign-out")');

				// No sign-in link is emailed them: answered as an address with no account is.
				for (const to of [email, "nobody@example.com"]) {
					const asked = await at(
						new Request(`${AUTH}/api/auth/sign-in/email-link`, json({ email: to })),
					);
					expect(asked.status, to).toBe(200);
					expect(await asked.json(), to).toEqual({ sent: true });
				}
				expect(sent).not.toHaveBeenCalled();

				// The session they began before Access let them in ends at its cap too, from its next
				// keeping on: at once, where that is past.
				const [old] = await sessionsOf(email);
				const before = old as NonNullable<typeof old>;
				const now = Date.now();
				await retime(before, now - 13 * HOUR_MS, now + 5 * 24 * HOUR_MS);
				expect(await (await earlier("/api/auth/get-session")).json()).not.toBeNull();
				expect((await sessionsOf(email))[0]?.ends).toBe(now - HOUR_MS);
				expect(await (await earlier("/api/auth/get-session")).json()).toBeNull();

				// Twelve hours from sign-in, the session is over: back through Access.
				await retime(made, made.began - 12 * HOUR_MS - 60_000, made.ends - 12 * HOUR_MS - 60_000);
				const over = await go.at((request) => app(request, accessEnv, auth))("/install");
				expect(over.status).toBe(302);
				expect(new URL(over.headers.get("location") as string).pathname).toBe("/sign-in");
				expect(await (await go("/api/auth/get-session")).json()).toBeNull();
			});

			// Where Access is not set up, its own ways in are its ways in again: a session as any other's.
			const local = browser();
			const signedIn = await local("/api/auth/sign-in/email", json({ email, password: PASSWORD }));
			expect(signedIn.status, await signedIn.clone().text()).toBe(200);
			const [latest] = (await sessionsOf(email)).slice(-1);
			expect((latest?.ends ?? 0) - (latest?.began ?? 0)).toBeGreaterThan(6 * 24 * HOUR_MS);
			const page = await (await local("/account")).text();
			expect(page).toContain('id="add-passkey"');
			expect(page).not.toContain("Signed in through Cloudflare Access");
			expect((await local("/api/auth/passkey/generate-register-options")).status).toBe(200);
		} finally {
			sent.mockRestore();
		}
	});

	it("is let in once by ADMIN_TOKEN's recovery link, the break-glass: for a session's length, with no way in to add", async () => {
		const email = "glass-sso@example.com";
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockResolvedValue({ messageId: "test" } as never);
		try {
			await withAccess(async (auth, access, accessEnv) => {
				const { app } = await import("./app.ts");
				const at = (request: Request) => auth.handler(request);
				await signedInThroughAccess(auth, { sub: "access-glass", email });
				// Access itself broken, or its policy no longer theirs: the link asks it nothing.
				access.up = false;
				const asked = access.asked.length;
				const made = await at(
					new Request(`${AUTH}/api/auth/recovery-link`, json({ token: "admin-token", email })),
				);
				expect(made.status, await made.clone().text()).toBe(200);
				const mailed = (sent.mock.calls[0]?.[0] as unknown as { text: string } | undefined) ?? {
					text: "",
				};
				const code = /\/welcome#(\S+)/.exec(mailed.text)?.[1] as string;
				const go = browser(at);
				const signedIn = await go("/api/auth/sign-in/owner-link", json({ code }));
				expect(signedIn.status, await signedIn.clone().text()).toBe(200);
				// The welcome page is told there is nothing to add.
				expect(await signedIn.json()).toMatchObject({ through_access: true });
				expect(access.asked).toHaveLength(asked);
				// Once.
				expect((await browser(at)("/api/auth/sign-in/owner-link", json({ code }))).status).toBe(
					401,
				);
				// It opens the app, for a session's length as any of the account's.
				expect((await go.at((request) => app(request, accessEnv, auth))("/install")).status).toBe(
					200,
				);
				const [latest] = (await sessionsOf(email)).slice(-1);
				expect(Math.abs((latest?.ends ?? 0) - (latest?.began ?? 0) - 12 * HOUR_MS)).toBeLessThan(
					5_000,
				);
				// And gives no lasting way in: no password, no passkey.
				const password = await go("/api/auth/password", json({ password: "a-long-password-1" }));
				expect(password.status).toBe(403);
				expect(await messageOf(password)).toBe(THROUGH_ACCESS);
				expect((await go("/api/auth/passkey/generate-register-options")).status).toBe(403);
			});
		} finally {
			errors.mockRestore();
			sent.mockRestore();
		}
	});

	it("writes no session row for a capped session's reads, its cap holding, where any other account's is kept on as before", async () => {
		// The database as the server asks it, each statement that writes a session's row kept.
		const written: string[] = [];
		const counted = new Proxy(env.AUTH_DB, {
			get(database, key) {
				const value = Reflect.get(database, key) as unknown;
				if (key === "prepare") {
					return (sql: string) => {
						if (/^\s*(update|insert into|delete from)\s+"?session"?\b/i.test(sql))
							written.push(sql);
						return database.prepare(sql);
					};
				}
				return typeof value === "function" ? value.bind(database) : value;
			},
		});
		await withAccess(
			async (auth, _access, accessEnv) => {
				const { app } = await import("./app.ts");
				const at = (request: Request) => auth.handler(request);
				const email = "reads-sso@example.com";
				const go = await signedInThroughAccess(auth, { sub: "access-reads", email });
				expect(written.some((sql) => /^\s*insert into/i.test(sql))).toBe(true);
				const [made] = await sessionsOf(email);
				written.length = 0;
				// A dozen reads, as a page of the app makes them: Better Auth's own routes, and its calls.
				for (let read = 0; read < 4; read++) {
					expect(await (await go("/api/auth/get-session")).json()).not.toBeNull();
					expect((await go("/api/auth/ways-in")).status).toBe(200);
					const call = await go.at((request) => app(request, accessEnv, auth))("/v0", {
						headers: { "sec-fetch-site": "same-origin" },
					});
					expect(call.status).toBe(200);
				}
				expect(written).toEqual([]);
				// Its cap as it was made, and over when it comes.
				const [kept] = await sessionsOf(email);
				expect(kept?.ends).toBe(made?.ends);
				expect((kept?.ends ?? 0) - (kept?.began ?? 0)).toBe(12 * HOUR_MS);
				const capped = kept as NonNullable<typeof kept>;
				await retime(
					capped,
					capped.began - 12 * HOUR_MS - 60_000,
					capped.ends - 12 * HOUR_MS - 60_000,
				);
				written.length = 0;
				expect(await (await go("/api/auth/get-session")).json()).toBeNull();

				// An account Access never let in: its session kept on by its use, a day after it last was.
				const local = "reads-local@example.com";
				expect((await account(local, PASSWORD)).status).toBe(200);
				const own = browser(at);
				expect(
					(await own("/api/auth/sign-in/email", json({ email: local, password: PASSWORD }))).status,
				).toBe(200);
				const [session] = await sessionsOf(local);
				written.length = 0;
				// Read within the day, nothing is written; a day on, once, and it ends seven days from then.
				expect(await (await own("/api/auth/get-session")).json()).not.toBeNull();
				expect(written).toEqual([]);
				const now = Date.now();
				const begun = session as NonNullable<typeof session>;
				await retime(begun, begun.began, now + 5 * 24 * HOUR_MS);
				expect(await (await own("/api/auth/get-session")).json()).not.toBeNull();
				expect(written).toHaveLength(1);
				expect(written[0]).toMatch(/^\s*update\s+"?session"?/i);
				const [slid] = await sessionsOf(local);
				expect(Math.abs((slid?.ends ?? 0) - now - 7 * 24 * HOUR_MS)).toBeLessThan(60_000);
			},
			{ AUTH_DB: counted },
		);
	});

	it("leaves an account Access never let in as it was, and asks Access nothing of it", async () => {
		const email = "local@example.com";
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockResolvedValue({ messageId: "test" } as never);
		try {
			await withAccess(async (auth, access, accessEnv) => {
				const { account: accountPage } = await import("./pages.ts");
				const at = (request: Request) => auth.handler(request);
				expect((await account(email, PASSWORD)).status).toBe(200);
				const asked = access.asked.length;
				// Its password signs it in, to a session as ever: seven days, and kept on by its use.
				const go = browser(at);
				expect(
					(await go("/api/auth/sign-in/email", json({ email, password: PASSWORD }))).status,
				).toBe(200);
				const [session] = await sessionsOf(email);
				const made = session as NonNullable<typeof session>;
				expect(Math.abs(made.ends - made.began - 7 * 24 * HOUR_MS)).toBeLessThan(5_000);
				const now = Date.now();
				await retime(made, made.began, now + 5 * 24 * HOUR_MS);
				expect(await (await go("/api/auth/get-session")).json()).not.toBeNull();
				const [kept] = await sessionsOf(email);
				expect(Math.abs((kept?.ends ?? 0) - now - 7 * 24 * HOUR_MS)).toBeLessThan(60_000);
				// Its own ways in are its to add and to use: a passkey, and a link emailed to it.
				const page = await (
					await go.at((request) => accountPage(request, accessEnv, auth))("/account")
				).text();
				expect(page).toContain('id="add-passkey"');
				expect(page).not.toContain("Signed in through Cloudflare Access");
				expect((await go("/api/auth/passkey/generate-register-options")).status).toBe(200);
				const link = await at(new Request(`${AUTH}/api/auth/sign-in/email-link`, json({ email })));
				expect(await link.json()).toEqual({ sent: true });
				expect(sent).toHaveBeenCalledTimes(1);
				const mailed = (sent.mock.calls[0]?.[0] as unknown as { text: string } | undefined) ?? {
					text: "",
				};
				const code = /\/welcome#(\S+)/.exec(mailed.text)?.[1] as string;
				const byLink = await browser(at)("/api/auth/sign-in/owner-link", json({ code }));
				expect(byLink.status, await byLink.clone().text()).toBe(200);
				expect(await byLink.json()).not.toHaveProperty("through_access");
				// Access was asked nothing for any of it.
				expect(access.asked).toHaveLength(asked);
			});
		} finally {
			sent.mockRestore();
		}
	});
});
