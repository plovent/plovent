/**
 * The app's token, as the API takes it: only the auth Worker's, made for
 * `/v0` with `purpose: "app"`, and then reading alone, whatever else it
 * claims; never an access token, the recordings pages' or the approval
 * page's. Checked with a real key pair, and through the API itself for what
 * the person it names may ask. And which requests the auth Worker answers at
 * this Worker's address: a person's pages, never an SDK's, a token's or a
 * script's.
 */

import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { handleApi } from "@plovent/api";
import type { OAuthResource } from "@plovent/mcp";
import { appViewerOf, forApp, forAuthWorker } from "./app-page.ts";

const ISSUER = "https://auth.example.test/api/auth";
const RESOURCE = "https://plovent.example.test/v0/mcp";
const API = "https://plovent.example.test/v0";

const keys = await generateKeyPair("ES256", { extractable: true });
const other = await generateKeyPair("ES256", { extractable: true });
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256" };

const oauth: OAuthResource = {
	resource: RESOURCE,
	issuer: ISSUER,
	keys: async () => ({ keys: [jwk] }),
	scopes: [],
};

async function token(
	claims: JWTPayload,
	{ audience = API, issuer = ISSUER, key = keys.privateKey, seconds = 300 } = {},
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "ES256", kid: "k1" })
		.setSubject("u1")
		.setIssuer(issuer)
		.setAudience(audience)
		.setIssuedAt(now - 10)
		.setExpirationTime(now + seconds)
		.sign(key);
}

const asked = (bearer: string) =>
	new Request(`${API}/query`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } });

const APP = { purpose: "app", name: "Ada", scope: "query:read person:read" };

describe("the app's token", () => {
	it("is a person reading, limited, in their projects", async () => {
		expect(await appViewerOf(asked(await token({ ...APP, projects: ["shop", 7] })), oauth)).toEqual(
			{
				id: "oauth:u1",
				label: "Ada",
				scopes: ["query:read", "person:read"],
				template: "custom",
				limited: true,
				projects: ["shop"],
			},
		);
	});

	it("reads alone, whatever else it claims", async () => {
		const claimed = await token({
			...APP,
			scope: "query:read feature_flag:write token:write full_access *",
		});
		expect((await appViewerOf(asked(claimed), oauth))?.scopes).toEqual(["query:read"]);
	});

	it("is no other token: an access token, a page's, or one not the auth Worker's", async () => {
		const refused = [
			await token({ scope: "query:read" }, { audience: RESOURCE }),
			await token({ ...APP, purpose: "recordings" }),
			await token({ ...APP, purpose: "approval" }),
			await token(APP, { audience: `${API}/recordings` }),
			await token({ scope: "query:read" }),
			await token(APP, { issuer: "https://elsewhere.example.test/api/auth" }),
			await token(APP, { key: other.privateKey }),
			await token(APP, { seconds: -60 }),
			"phx_not_a_jwt",
		];
		for (const bearer of refused) expect(await appViewerOf(asked(bearer), oauth)).toBeNull();
		expect(await appViewerOf(new Request(API), oauth)).toBeNull();
	});

	it("is taken on discovery, the questions and reading flags and experiments, and nowhere else", () => {
		for (const [method, path] of [
			["GET", "/v0"],
			["POST", "/v0/query"],
			["GET", "/v0/flags"],
			["GET", "/v0/flags/new-checkout"],
			["GET", "/v0/flags/new-checkout/activity"],
			["GET", "/v0/experiments"],
			["GET", "/v0/experiments/12"],
			["GET", "/v0/experiments/12/results"],
		] as const) {
			expect(forApp(method, path), `${method} ${path}`).toBe(true);
		}
		for (const [method, path] of [
			["POST", "/v0"],
			["GET", "/v0/query"],
			["POST", "/v0/flags"],
			["PATCH", "/v0/flags/new-checkout"],
			["POST", "/v0/flags/new-checkout/enable"],
			["GET", "/v0/flags/new-checkout/blast_radius"],
			["GET", "/v0/flags/local"],
			["GET", "/v0/flags/local/activity"],
			["POST", "/v0/experiments/12/launch"],
			["GET", "/v0/experiments/12/timeseries"],
			["POST", "/v0/tokens"],
			["POST", "/v0/sql"],
			["POST", "/v0/mcp"],
			["GET", "/v0/recordings/s1"],
			["POST", "/v0/query/x"],
		] as const) {
			expect(forApp(method, path), `${method} ${path}`).toBe(false);
		}
	});

	it("asks the API what its reads allow, and nothing past them", async () => {
		const caller = await appViewerOf(asked(await token({ ...APP, scope: "query:read" })), oauth);
		const ask = async (question: Record<string, unknown>) =>
			(await handleApi(
				new Request(`${API}/query`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(question),
				}),
				{ ADMIN_TOKEN: "admin-for-tests", PROJECT_ID: "p1" },
				{ caller: caller ?? undefined },
			)) as Response;
		const persons = await ask({ kind: "persons" });
		expect(persons.status).toBe(403);
		expect(((await persons.json()) as { code: string }).code).toBe("missing_scope");
		// Its own questions pass the scope check.
		const trend = await ask({ kind: "trend", series: [{ event: "$pageview" }] });
		expect(trend.status).not.toBe(403);
	});
});

describe("a person's side, at this Worker's address", () => {
	const ask = (path: string, headers: Record<string, string> = {}, method = "GET") =>
		forAuthWorker(new Request(`https://plovent.example.test${path}`, { method, headers }), path);
	const page = { "sec-fetch-dest": "document", accept: "text/html" };

	it("is the auth Worker's pages, routes and files", () => {
		for (const path of [
			"/sign-in",
			"/account",
			"/welcome",
			"/approve",
			"/recordings/abc",
			"/api/auth/get-session",
			"/.well-known/oauth-authorization-server/api/auth",
			"/_app/index-abc.js",
			"/assets/player.js",
			"/mark.png",
		]) {
			expect(ask(path), path).toBe(true);
		}
	});

	it("is the app, opened in a browser, at any of its routes, and the health for anything else at /", () => {
		expect(ask("/", page)).toBe(true);
		expect(ask("/install", page)).toBe(true);
		expect(ask("/", { accept: "text/html" })).toBe(true);
		expect(ask("/")).toBe(false);
		expect(ask("/", { accept: "application/json" })).toBe(false);
		expect(ask("/", { ...page }, "POST")).toBe(false);
		expect(ask("/v0", page)).toBe(false);
		expect(ask("/v0/docs", page)).toBe(false);
	});

	it("is the app's calls with the person's session, and never a token's", () => {
		const same = { "sec-fetch-site": "same-origin" };
		expect(ask("/v0", same)).toBe(true);
		expect(ask("/v0/query", same, "POST")).toBe(true);
		expect(ask("/v0", { cookie: "__Secure-better-auth.session_token=x" })).toBe(true);
		expect(ask("/v0", { ...same, authorization: "Bearer phx_x" })).toBe(false);
		expect(ask("/v0")).toBe(false);
		expect(ask("/v0/tokens", same)).toBe(false);
	});

	it("is never an SDK's: ingest, flags, posthog-js's scripts", () => {
		for (const path of [
			"/e/",
			"/i/v0/e/",
			"/flags",
			"/decide/",
			"/static/array.js",
			"/static/1.300.0/recorder.js",
		]) {
			expect(ask(path, {}, "POST"), path).toBe(false);
			expect(ask(path), path).toBe(false);
		}
	});
});
