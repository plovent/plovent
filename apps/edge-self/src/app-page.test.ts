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
import { handleApi, MemoryTokenStore } from "@plovent/api";
import type { OAuthResource } from "@plovent/mcp";
import {
	appChangerOf,
	appViewerOf,
	forApp,
	forAppChange,
	forAuthWorker,
	forProxySecrets,
	proxySecretKeeperOf,
} from "./app-page.ts";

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
const ISSUE = "0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b";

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
			["GET", "/v0/experiment_saved_metrics"],
			["GET", "/v0/experiment_saved_metrics/3"],
			["GET", "/v0/experiment_holdouts"],
			["GET", "/v0/experiment_holdouts/2"],
			["GET", `/v0/error_tracking/issues/${ISSUE}/diagnosis`],
			["GET", "/v0/events"],
			["GET", "/v0/annotations"],
			["GET", "/v0/bots"],
			["GET", "/v0/persons"],
			["GET", `/v0/persons/${ISSUE}`],
			["GET", "/v0/cohorts"],
			["GET", "/v0/cohorts/12"],
			["GET", "/v0/cohorts/12/persons"],
			["GET", "/v0/flags/new-checkout/guardrails"],
			["GET", "/v0/experiments/12/activity"],
			["GET", "/v0/experiments/12/guardrails"],
			["POST", "/v0/experiments/estimate"],
			["POST", "/v0/experiments/12/estimate"],
			["GET", "/v0/approvals"],
			["GET", "/v0/properties"],
			["POST", "/v0/sql"],
			["GET", "/v0/insights"],
			["GET", "/v0/insights/12"],
			["GET", "/v0/insights/Ab3dE6gH/answer"],
			["GET", "/v0/dashboards"],
			["GET", "/v0/dashboards/4"],
		] as const) {
			expect(forApp(method, path), `${method} ${path}`).toBe(true);
		}
		// Never erasure's reads, nor a person's events' route: the app asks the events question.
		for (const [method, path] of [
			["GET", "/v0/persons/erase"],
			["GET", `/v0/persons/${ISSUE}/events`],
			["GET", "/v0/erasures"],
			["POST", "/v0/cohorts"],
		] as const) {
			expect(forApp(method, path), `${method} ${path}`).toBe(false);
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
			["GET", "/v0/sql"],
			["POST", "/v0/mcp"],
			["GET", "/v0/recordings/s1"],
			["POST", "/v0/query/x"],
			["POST", "/v0/annotations"],
			["GET", "/v0/events/signed_up"],
			["GET", "/v0/properties/values"],
			["POST", "/v0/insights"],
			["GET", "/v0/insights/12/sharing"],
			["GET", "/v0/dashboards/4/answers"],
			["GET", "/v0/dashboards/4/sharing"],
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
		// And its proxy secrets' (§8), the same way.
		expect(ask("/v0/tokens", same)).toBe(true);
		expect(ask("/v0/tokens", same, "POST")).toBe(true);
		expect(ask("/v0/tokens/tok_0123456789abcdef0123", same, "DELETE")).toBe(true);
		expect(ask("/v0/tokens", { ...same, authorization: "Bearer prc_x" })).toBe(false);
		expect(ask("/v0/tokens", same, "PATCH")).toBe(false);
		expect(ask("/v0/tokens")).toBe(false);
		// And its changes, the same way.
		expect(ask(`/v0/error_tracking/issues/${ISSUE}`, same, "PATCH")).toBe(true);
		expect(ask("/v0/flags/new-checkout/enable", same, "POST")).toBe(true);
		expect(
			ask("/v0/flags/new-checkout/enable", { ...same, authorization: "Bearer phx_x" }, "POST"),
		).toBe(false);
		expect(ask(`/v0/error_tracking/issues/${ISSUE}`, {}, "PATCH")).toBe(false);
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

const KEEPER = { purpose: "proxy_secrets", name: "Ada", scope: "token:write project:write" };
const TOKENS_AUDIENCE = `${API}/tokens`;

describe("the app's token for proxy secrets", () => {
	const at = (bearer: string, method = "GET", path = "/v0/tokens") =>
		new Request(`https://plovent.example.test${path}`, {
			method,
			headers: { authorization: `Bearer ${bearer}` },
		});

	it("is a person managing proxy secrets alone, with those two scopes at most, in their projects", async () => {
		const claimed = await token(
			{
				...KEEPER,
				scope: "token:write project:write query:read full_access *",
				projects: ["shop"],
			},
			{ audience: TOKENS_AUDIENCE },
		);
		expect(await proxySecretKeeperOf(at(claimed), oauth)).toEqual({
			id: "oauth:u1",
			label: "Ada",
			scopes: ["token:write", "project:write"],
			template: "custom",
			limited: true,
			proxySecretsOnly: true,
			projects: ["shop"],
		});
	});

	it("is no other token: the app's reading one, an access token, or one for another audience", async () => {
		const refused = [
			await token(APP),
			await token(APP, { audience: TOKENS_AUDIENCE }),
			await token(KEEPER),
			await token({ scope: "token:write project:write" }, { audience: TOKENS_AUDIENCE }),
			await token(KEEPER, { audience: RESOURCE }),
			await token(KEEPER, { audience: TOKENS_AUDIENCE, key: other.privateKey }),
			await token(KEEPER, { audience: TOKENS_AUDIENCE, seconds: -60 }),
		];
		for (const bearer of refused) expect(await proxySecretKeeperOf(at(bearer), oauth)).toBeNull();
		// Nor is it the app's reading token.
		const keeper = await token(KEEPER, { audience: TOKENS_AUDIENCE });
		expect(await appViewerOf(asked(keeper), oauth)).toBeNull();
	});

	it("is taken on listing, issuing and revoking tokens, and nowhere else", () => {
		for (const [method, path] of [
			["GET", "/v0/tokens"],
			["POST", "/v0/tokens"],
			["DELETE", "/v0/tokens/tok_0123456789abcdef0123"],
		] as const) {
			expect(forProxySecrets(method, path), `${method} ${path}`).toBe(true);
		}
		for (const [method, path] of [
			["PATCH", "/v0/tokens"],
			["DELETE", "/v0/tokens"],
			["GET", "/v0/tokens/tok_0123456789abcdef0123"],
			["DELETE", "/v0/tokens/admin"],
			["DELETE", "/v0/tokens/tok_0123456789abcdef0123/x"],
			["GET", "/v0"],
			["POST", "/v0/query"],
		] as const) {
			expect(forProxySecrets(method, path), `${method} ${path}`).toBe(false);
		}
	});

	it("issues a proxy secret through the API, and nothing else", async () => {
		const tokens = new MemoryTokenStore();
		const caller = await proxySecretKeeperOf(
			at(await token(KEEPER, { audience: TOKENS_AUDIENCE })),
			oauth,
		);
		const ask = async (method: string, path: string, body?: unknown) =>
			(await handleApi(
				new Request(`https://plovent.example.test${path}`, {
					method,
					headers: { "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
				{ ADMIN_TOKEN: "admin-for-tests", PROJECT_ID: "p1" },
				{ caller: caller ?? undefined, tokens },
			)) as Response;
		const made = await ask("POST", "/v0/tokens", {
			label: "shop: Vercel",
			scopes: ["capture:proxy"],
		});
		expect(made.status).toBe(201);
		expect(await made.json()).toMatchObject({ created_by: "oauth:u1", expires_at: null });
		const other = await ask("POST", "/v0/tokens", { label: "t", scopes: ["token:write"] });
		expect(other.status).toBe(403);
		expect(((await other.json()) as { code: string }).code).toBe("proxy_secrets_only");
		expect((await ask("GET", "/v0")).status).toBe(403);
	});
});

const CHANGER = {
	purpose: "app_change",
	name: "Ada",
	scope: "error_tracking:write feature_flag:write",
};

describe("the app's token for changes", () => {
	const at = (bearer: string, method = "PATCH", path = `/v0/error_tracking/issues/${ISSUE}`) =>
		new Request(`https://plovent.example.test${path}`, {
			method,
			headers: { authorization: `Bearer ${bearer}` },
		});

	it("is a person changing issues and flags, held to the agent policy without full access", async () => {
		const claimed = await token({
			...CHANGER,
			scope:
				"error_tracking:write feature_flag:write experiment:write dashboard:write insight:write token:write query:read *",
			projects: ["shop", 7],
		});
		expect(await appChangerOf(at(claimed), oauth)).toEqual({
			id: "oauth:u1",
			label: "Ada",
			scopes: [
				"error_tracking:write",
				"feature_flag:write",
				"experiment:write",
				"insight:write",
				"dashboard:write",
			],
			template: "agent",
			limited: true,
			projects: ["shop"],
		});
		const full = await token({ ...CHANGER, scope: "feature_flag:write full_access" });
		expect(await appChangerOf(at(full), oauth)).toMatchObject({
			scopes: ["feature_flag:write"],
			template: "full_access",
			limited: false,
		});
	});

	it("carries an alert's question's reads on an alert's change alone (§5.29)", async () => {
		const alerter = await token({
			...CHANGER,
			scope: "alert:write hog_function:write query:read sql:read",
		});
		const ALERT = "0193a0a0-0000-7000-8000-000000000001";
		expect(await appChangerOf(at(alerter, "PATCH", `/v0/alerts/${ALERT}`), oauth)).toMatchObject({
			scopes: ["alert:write", "hog_function:write", "query:read", "sql:read"],
			template: "agent",
		});
		// On any other change, the reads are not there.
		expect(await appChangerOf(at(alerter), oauth)).toMatchObject({
			scopes: ["alert:write", "hog_function:write"],
		});
	});

	it("carries project:write, for the Install page's local development switch (§5.16)", async () => {
		const owner = await token({
			...CHANGER,
			scope: "project:write feature_flag:write full_access",
		});
		expect(await appChangerOf(at(owner, "PATCH", "/v0/project/settings"), oauth)).toMatchObject({
			scopes: ["feature_flag:write", "project:write"],
			template: "full_access",
		});
	});

	it("names the API token its person signed in as, where the auth Worker says one (§5.45)", async () => {
		const signedIn = await token({
			...CHANGER,
			scope: "feature_flag:write change_request:write",
			signed_in_as: "tok_0a1b2c",
		});
		expect(await appChangerOf(at(signedIn), oauth)).toMatchObject({
			id: "oauth:u1",
			signedInAs: "tok_0a1b2c",
		});
		// Nothing that is no token's id, and nothing for a person signed in another way.
		for (const claim of [7, "", "tok 1", ["tok_1"], "x".repeat(65)]) {
			const odd = await token({ ...CHANGER, signed_in_as: claim });
			expect(await appChangerOf(at(odd), oauth)).not.toHaveProperty("signedInAs");
		}
		expect(await appChangerOf(at(await token(CHANGER)), oauth)).not.toHaveProperty("signedInAs");
	});

	it("is a marketer editing slots' props as themselves, the props editor's alone (§5.67)", async () => {
		const marketer = await token({ ...CHANGER, scope: "slot_draft:write query:read" });
		expect(await appChangerOf(at(marketer, "POST", "/v0/slots/hero/drafts"), oauth)).toMatchObject({
			id: "oauth:u1",
			scopes: ["slot_draft:write"],
			template: "marketer",
			limited: true,
		});
		// With other writes, a person of their own: never the agent's template.
		const both = await token({ ...CHANGER, scope: "slot_draft:write feature_flag:write" });
		expect(await appChangerOf(at(both, "POST", "/v0/slots/hero/drafts"), oauth)).toMatchObject({
			template: "custom",
		});
	});

	it("is no other token: the app's reading one, proxy secrets', an access token's", async () => {
		const refused = [
			await token(APP),
			await token(KEEPER, { audience: `${API}/tokens` }),
			await token(CHANGER, { audience: RESOURCE }),
			await token(CHANGER, { audience: `${API}/tokens` }),
			await token({ ...CHANGER, purpose: "approval" }),
			await token(CHANGER, { key: other.privateKey }),
			await token(CHANGER, { seconds: -60 }),
		];
		for (const bearer of refused) expect(await appChangerOf(at(bearer), oauth)).toBeNull();
		// Nor is it the app's reading token.
		expect(await appViewerOf(asked(await token(CHANGER)), oauth)).toBeNull();
	});

	it("is taken on an issue's status, severity and diagnosis and a flag's on or off, and nowhere else", () => {
		for (const [method, path] of [
			["PATCH", `/v0/error_tracking/issues/${ISSUE}`],
			["POST", `/v0/error_tracking/issues/${ISSUE}/diagnosis`],
			["POST", "/v0/flags/new-checkout/enable"],
			["POST", "/v0/flags/new-checkout/disable"],
			["POST", "/v0/flags"],
			["PATCH", "/v0/flags/new-checkout"],
			["DELETE", "/v0/flags/new-checkout"],
			["POST", "/v0/flags/new-checkout/rollout"],
			["POST", "/v0/flags/new-checkout/guardrails"],
			["POST", "/v0/experiments"],
			["POST", "/v0/experiments/12/launch"],
			["POST", "/v0/experiments/12/pause"],
			["POST", "/v0/experiments/12/resume"],
			["POST", "/v0/experiments/12/end"],
			["POST", "/v0/experiments/12/ship_variant"],
			["POST", "/v0/experiments/12/rollout"],
			["POST", "/v0/experiments/12/guardrails"],
			["PATCH", "/v0/experiments/12"],
			["POST", "/v0/experiments/12/reset"],
			["POST", "/v0/experiments/12/duplicate"],
			["POST", "/v0/experiments/12/archive"],
			["POST", "/v0/experiments/12/unarchive"],
			["POST", "/v0/experiment_saved_metrics"],
			["PATCH", "/v0/experiment_saved_metrics/3"],
			["DELETE", "/v0/experiment_saved_metrics/3"],
			["POST", "/v0/experiment_holdouts"],
			["PATCH", "/v0/experiment_holdouts/2"],
			["DELETE", "/v0/experiment_holdouts/2"],
			["POST", "/v0/activity/40/revert"],
			["POST", "/v0/approvals/3/approve"],
			["POST", "/v0/approvals/3/deny"],
			["POST", "/v0/insights"],
			["PATCH", "/v0/insights/12"],
			["POST", "/v0/dashboards"],
			["PATCH", "/v0/dashboards/4"],
			["POST", "/v0/dashboards/4/create_insight_tile"],
			["POST", "/v0/dashboards/4/delete_tile"],
			["POST", "/v0/dashboards/4/create_text_tile"],
			["POST", "/v0/dashboards/4/update_text_tile"],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(true);
		}
		for (const [method, path] of [
			["GET", `/v0/error_tracking/issues/${ISSUE}`],
			["DELETE", `/v0/error_tracking/issues/${ISSUE}`],
			["PATCH", "/v0/error_tracking/issues/not-an-id"],
			["POST", `/v0/error_tracking/issues/${ISSUE}/merge`],
			["POST", `/v0/error_tracking/issues/${ISSUE}/split`],
			["POST", "/v0/error_tracking/issues/bulk"],
			["GET", `/v0/error_tracking/issues/${ISSUE}/diagnosis`],
			["PATCH", "/v0/error_tracking/diagnosis_config"],
			["POST", "/v0/flags/local/enable"],
			["PATCH", "/v0/flags/local"],
			["DELETE", "/v0/flags/local"],
			["GET", "/v0/flags/new-checkout/enable"],
			["POST", "/v0/flags/new-checkout/blast_radius"],
			["DELETE", "/v0/experiments/12"],
			["PATCH", "/v0/experiments/estimate"],
			["GET", "/v0/experiments/12/archive"],
			["POST", "/v0/experiments/12/exposure_cohort"],
			["POST", "/v0/experiment_saved_metrics/3"],
			["GET", "/v0/experiment_holdouts/2/linked"],
			["POST", "/v0/experiments/estimate"],
			["POST", "/v0/activity/40"],
			["POST", "/v0/approvals/3"],
			["DELETE", "/v0/insights/12"],
			["POST", "/v0/insights/12/sharing"],
			["POST", "/v0/dashboards/4/move_tile"],
			["POST", "/v0/dashboards/4/reorder_tiles"],
			["DELETE", "/v0/dashboards/4"],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(false);
		}
	});

	it("is taken on error tracking's channels, threshold and spikes, never on another hog function (§5.22)", () => {
		const FN = "0193a0a0-0000-7000-8000-000000000001";
		for (const [method, path] of [
			["POST", "/v0/error_tracking/destinations"],
			["PATCH", `/v0/error_tracking/destinations/${FN}`],
			["DELETE", `/v0/error_tracking/destinations/${FN}`],
			["POST", `/v0/error_tracking/destinations/${FN}/test`],
			["PATCH", "/v0/error_tracking/threshold_config"],
			["PATCH", "/v0/error_tracking/spike_detection_config"],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(true);
		}
		for (const [method, path] of [
			["POST", "/v0/hog_functions"],
			["PATCH", `/v0/hog_functions/${FN}`],
			["POST", `/v0/hog_functions/${FN}/invocations`],
			["PATCH", "/v0/error_tracking/destinations/not-an-id"],
			["POST", `/v0/error_tracking/destinations/${FN}`],
			["POST", `/v0/error_tracking/destinations/${FN}/logs`],
			["GET", `/v0/error_tracking/destinations/${FN}/test`],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(false);
		}
		for (const path of [
			"/v0/error_tracking/destinations",
			"/v0/error_tracking/threshold_config",
			"/v0/error_tracking/spike_detection_config",
		]) {
			expect(forApp("GET", path), path).toBe(true);
		}
		expect(forApp("GET", "/v0/hog_functions")).toBe(false);
		expect(forApp("GET", `/v0/error_tracking/destinations/${FN}`)).toBe(false);
	});

	it("is taken on cohorts, a static one's people and erasing a person, carrying those writes", async () => {
		for (const [method, path] of [
			["POST", "/v0/cohorts"],
			["PATCH", "/v0/cohorts/12"],
			["DELETE", "/v0/cohorts/12"],
			["POST", "/v0/cohorts/12/persons"],
			["POST", "/v0/cohorts/12/persons/remove"],
			["POST", "/v0/persons/erase"],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(true);
		}
		for (const [method, path] of [
			["GET", "/v0/cohorts/12"],
			["POST", "/v0/cohorts/12"],
			["DELETE", "/v0/cohorts/0"],
			["POST", "/v0/cohorts/12/duplicate"],
			["DELETE", `/v0/persons/${ISSUE}`],
			["POST", "/v0/erasures/run"],
		] as const) {
			expect(forAppChange(method, path), `${method} ${path}`).toBe(false);
		}
		const claimed = await token({
			...CHANGER,
			scope: "cohort:write person:write token:write full_access",
		});
		expect(await appChangerOf(at(claimed, "DELETE", "/v0/cohorts/12"), oauth)).toMatchObject({
			scopes: ["cohort:write", "person:write"],
			template: "full_access",
		});
	});

	it("asks the API what the person's writes allow: a suppression held for a person, a flag write past its scope refused", async () => {
		const ask = async (claims: JWTPayload, method: string, path: string, body: unknown) => {
			const caller = await appChangerOf(at(await token(claims), method, path), oauth);
			return (await handleApi(
				new Request(`https://plovent.example.test${path}`, {
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
				{ ADMIN_TOKEN: "admin-for-tests", PROJECT_ID: "p1" },
				{ caller: caller ?? undefined },
			)) as Response;
		};
		const suppressed = await ask(CHANGER, "PATCH", `/v0/error_tracking/issues/${ISSUE}`, {
			status: "suppressed",
		});
		expect(suppressed.status).toBe(403);
		expect(((await suppressed.json()) as { code: string }).code).not.toBe("missing_scope");
		const flag = await ask(
			{ ...CHANGER, scope: "error_tracking:write" },
			"POST",
			"/v0/flags/new-checkout/enable",
			{},
		);
		expect(flag.status).toBe(403);
		expect(((await flag.json()) as { code: string }).code).toBe("missing_scope");
	});
});
