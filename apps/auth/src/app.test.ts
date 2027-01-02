/**
 * The app at the root (`app.ts`), in workerd on D1: a person not signed in is
 * sent to sign in and back; the page is the app's own, its meta tags filled
 * and under its CSP; and each call asks the API as the person, with a token
 * for the app alone carrying their reads and projects, from the page's own
 * origin and no other. The API is a stand-in (`vitest.config.ts`) that echoes
 * what it was sent.
 */

import { READ_SCOPES } from "@plovent/api/scopes";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

declare global {
	namespace Cloudflare {
		interface Env {
			AUTH_DB: D1Database;
			TOKENS: Fetcher;
			TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
		}
	}
}

const AUTH = "https://auth.test";

beforeAll(async () => {
	await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

/** A browser: its cookies, and redirects left to the test. */
function browser() {
	const jar = new Map<string, string>();
	return async (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		if (jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
		if (!headers.has("origin")) headers.set("origin", AUTH);
		const response = await SELF.fetch(
			new Request(new URL(path, AUTH), { ...init, headers, redirect: "manual" }),
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const [name, ...value] = (pair as string).split("=");
			jar.set(name as string, value.join("="));
		}
		return response;
	};
}

const post = (body: unknown, headers: Record<string, string> = {}) => ({
	method: "POST",
	headers: { "content-type": "application/json", accept: "application/json", ...headers },
	body: JSON.stringify(body),
});

let accounts = 0;

/** An account, made with a token on the `admin` template, and a browser signed in to it. */
async function signedIn(scopes: string[], projects: string[] = ["*"]) {
	const email = `app${++accounts}@example.com`;
	const made = await SELF.fetch(
		`${AUTH}/api/auth/accounts`,
		post({
			token: "owner-token",
			email,
			name: `Ada ${accounts}`,
			password: "a-password-of-twelve",
			scopes,
			projects,
		}),
	);
	expect(made.status, await made.clone().text()).toBe(200);
	const user = ((await made.json()) as { user: { id: string } }).user;
	const go = browser();
	const signed = await go(
		"/api/auth/sign-in/email",
		post({ email, password: "a-password-of-twelve" }),
	);
	expect(signed.status, await signed.clone().text()).toBe(200);
	return { go, user };
}

async function verified(token: string) {
	const jwks = (await (await SELF.fetch(`${AUTH}/api/auth/jwks`)).json()) as { keys: never[] };
	return (
		await jwtVerify(token, createLocalJWKSet(jwks), {
			issuer: `${AUTH}/api/auth`,
			audience: "https://mcp.test/v0",
		})
	).payload;
}

type Echo = {
	received: {
		token: string;
		project: string | null;
		type: string | null;
		method: string;
		path: string;
		body: string | null;
	};
};

describe("the app's page", () => {
	it("sends a person to sign in first, to come back where they were", async () => {
		const go = browser();
		const page = await go("/install?project=shop");
		expect(page.status).toBe(302);
		const location = new URL(page.headers.get("location") as string);
		expect(location.pathname).toBe("/sign-in");
		expect(location.searchParams.get("next")).toBe("/install?project=shop");
		// Its calls are refused, not redirected: the page sends the person on itself.
		const call = await go("/v0");
		expect(call.status).toBe(401);
		expect(((await call.json()) as { detail: string }).detail).toBe("Sign in again");
	});

	it("is the app's own page, at every route, its meta tags filled, under its CSP", async () => {
		const { go } = await signedIn(["query:read"]);
		for (const path of ["/", "/install", "/insights/new?range=30d"]) {
			const page = await go(path);
			expect(page.status, path).toBe(200);
			const html = await page.text();
			expect(html).toContain('<meta name="plovent-api" content="" />');
			expect(html).toContain('<meta name="plovent-deployment" content="https://mcp.test" />');
			expect(html).toContain('<meta name="plovent-sign-in" content="/sign-in" />');
			expect(html).toContain('<meta name="plovent-account" content="/account" />');
			expect(html).toContain('<div id="app">');
			expect(page.headers.get("cache-control")).toBe("no-store");
			expect(page.headers.get("x-frame-options")).toBe("DENY");
			const csp = page.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("script-src 'self'");
			expect(csp).toContain("connect-src 'self'");
			expect(csp).toContain("frame-ancestors 'none'");
			// The props editor frames the project's site (§5.67): any https page, or this machine's.
			expect(csp).toContain("frame-src https: http://localhost:* http://127.0.0.1:*");
		}
		// The Worker's own pages stay its own, and a file's name is no route.
		expect(await (await go("/setup")).text()).not.toContain('<div id="app">');
		expect((await go("/favicon.ico")).status).toBe(404);
	});

	it("is at the deployment's address: this Worker's own sends people there", async () => {
		const own = await SELF.fetch("https://auth-worker.example.test/install?project=shop", {
			redirect: "manual",
		});
		expect(own.status).toBe(308);
		expect(own.headers.get("location")).toBe(`${AUTH}/install?project=shop`);
	});

	it("sends them to the deployment's address alone, whatever host the path would name", async () => {
		// A path that begins `//`, resolved against the address, would be another site's.
		for (const path of ["//evil.example/x?y=1", "/\\evil.example/x", "///evil.example"]) {
			const own = await SELF.fetch(`https://auth-worker.example.test${path}`, {
				redirect: "manual",
			});
			expect(own.status, path).toBe(308);
			const to = own.headers.get("location") as string;
			expect(new URL(to).origin, to).toBe(AUTH);
		}
		const own = await SELF.fetch("https://auth-worker.example.test//evil.example/x?y=1", {
			redirect: "manual",
		});
		expect(own.headers.get("location")).toBe(`${AUTH}//evil.example/x?y=1`);
		// Which is no page of the deployment's, and sends no one on.
		expect((await SELF.fetch(`${AUTH}//evil.example/x?y=1`, { redirect: "manual" })).status).toBe(
			404,
		);
	});

	it("is where signing in lands", async () => {
		const signIn = await (await SELF.fetch(`${AUTH}/sign-in`)).text();
		expect(signIn).toContain('fallback = "/"');
	});
});

describe("the app's calls", () => {
	it("ask the API as the person: their reads and projects, for the app alone", async () => {
		const { go, user } = await signedIn(
			["query:read", "person:read", "feature_flag:write"],
			["shop"],
		);
		const discovery = await go("/v0", { headers: { "sec-fetch-site": "same-origin" } });
		expect(discovery.status).toBe(200);
		const { received } = (await discovery.json()) as Echo;
		expect(received).toMatchObject({ method: "GET", path: "/v0", project: null, body: null });
		const claims = await verified(received.token);
		expect(claims).toMatchObject({
			sub: user.id,
			purpose: "app",
			name: expect.stringMatching(/^Ada \d+$/),
			projects: ["shop"],
		});
		// Reads alone, whatever else the person may grant: a write's read, not the write.
		expect(String(claims.scope).split(" ").sort()).toEqual([
			"feature_flag:read",
			"person:read",
			"query:read",
		]);
		expect((claims.exp as number) - (claims.iat as number)).toBe(300);

		const question = { kind: "web_overview", window: { from: "-7d" } };
		const asked = await go(
			"/v0/query",
			post(question, { "x-plovent-project": "shop", "sec-fetch-site": "same-origin" }),
		);
		expect(asked.status).toBe(200);
		expect(asked.headers.get("cache-control")).toBe("no-store");
		// Nothing the API sets reaches the page's origin but its answer.
		expect(asked.headers.getSetCookie()).toEqual([]);
		expect(((await asked.json()) as Echo).received).toMatchObject({
			method: "POST",
			path: "/v0/query",
			project: "shop",
			type: "application/json",
			body: JSON.stringify(question),
		});
	});

	it("pass on the API's refusals as it says them", async () => {
		const { go } = await signedIn(["query:read"]);
		const busy = await go("/v0/query", post({ kind: "busy" }));
		expect(busy.status).toBe(503);
		expect(busy.headers.get("retry-after")).toBe("2");
	});

	it("come from the app's own page, and ask only what it asks", async () => {
		const { go } = await signedIn(["query:read"]);
		// Another site's page, by what the browser says of it.
		const elsewhere = await go("/v0/query", post({}, { "sec-fetch-site": "cross-site" }));
		expect(elsewhere.status).toBe(403);
		// A form's body, which any page can send.
		const form = await go("/v0/query", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "kind=trend",
		});
		expect(form.status).toBe(415);
		// Tokens: proxy secrets alone, and only for a person who may manage them (below).
		expect((await go("/v0/tokens")).status).toBe(403);
		expect((await go("/v0/tokens/tok_0123456789abcdef0123/x")).status).toBe(404);
		// Flags and experiments read, and changed only as the app changes them (below).
		expect((await go("/v0/flags/new-checkout/blast_radius", post({}))).status).toBe(404);
		expect((await go("/v0/experiments/12/exposure_cohort", post({}))).status).toBe(404);
		expect((await go("/v0/experiments/12/timeseries")).status).toBe(404);
		expect((await go("/v0/flags/local")).status).toBe(404);
		const flags = await go("/v0/flags/new-checkout/activity", {
			headers: { "sec-fetch-site": "same-origin" },
		});
		expect(((await flags.json()) as Echo).received).toMatchObject({
			method: "GET",
			path: "/v0/flags/new-checkout/activity",
		});
		// An issue's diagnosis, read.
		const diagnosis = await go(
			"/v0/error_tracking/issues/0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b/diagnosis",
			{ headers: { "sec-fetch-site": "same-origin" } },
		);
		expect(((await diagnosis.json()) as Echo).received).toMatchObject({ method: "GET" });
		// The pickers' event names, the charts' annotations and the bot audit, their questions kept.
		for (const path of [
			"/v0/events?exclude_hidden=true&limit=500",
			"/v0/annotations?date_from=2026-11-01",
			"/v0/bots?date_from=2026-11-01",
		]) {
			const read = await go(path, { headers: { "sec-fetch-site": "same-origin" } });
			expect(((await read.json()) as Echo).received, path).toMatchObject({
				method: "GET",
				path,
			});
		}
		expect((await go("/v0/annotations", post({ content: "x" }))).status).toBe(405);
		expect((await go("/v0/query")).status).toBe(405);
		expect((await go("/v0", post({}))).status).toBe(405);
		const long = await go("/v0/query", post({ kind: "trend", pad: "x".repeat(70_000) }));
		expect(long.status).toBe(413);
	});
});

// ---------------------------------------------------------------------------
// A person signed in as an API token has the app only while the token lasts:
// the API is asked again, by the token's id through its `Tokens` entrypoint,
// at the page and at each of its calls; of anyone else, never.

describe("a person signed in as an API token, in the app", () => {
	const same = { "sec-fetch-site": "same-origin" };
	const question = { kind: "web_overview", window: { from: "-7d" } };

	/** Revokes a token, as `DELETE /v0/tokens/{id}` would: the stand-in's lever. */
	const revoke = (id: string) =>
		env.TOKENS.fetch(`https://tokens.internal/_test/revoke/${id}`, { method: "POST" });

	const tokenPerson = (id: string) =>
		env.AUTH_DB.prepare("SELECT id FROM user WHERE email = ?")
			.bind(`token-${id}@tokens.invalid`)
			.first();

	/** A browser signed in as an API token. */
	async function asToken(token: string) {
		const go = browser();
		const signed = await go("/api/auth/sign-in/api-token", post({ token }));
		expect(signed.status, await signed.clone().text()).toBe(200);
		return go;
	}

	/** The `Tokens` entrypoint as the Worker asks it, what it was asked kept, until `restore`. */
	function watched() {
		const real = env.TOKENS;
		const asked: string[] = [];
		env.TOKENS = {
			fetch: (input: RequestInfo | URL, init?: RequestInit) => {
				asked.push(input instanceof Request ? input.url : String(input));
				return real.fetch(input, init);
			},
		} as Fetcher;
		return {
			asked,
			restore: () => {
				env.TOKENS = real;
			},
		};
	}

	it("reads while the token lasts, the API asked again each time, and of an account's person never", async () => {
		const tokens = watched();
		try {
			// An account's person: nothing of theirs is the API's to say, and it is not asked.
			const account = await signedIn(["query:read"]);
			expect((await account.go("/install")).status).toBe(200);
			expect((await account.go("/v0", { headers: same })).status).toBe(200);
			expect((await account.go("/v0/query", post(question, same))).status).toBe(200);
			expect(tokens.asked).toEqual([]);

			// A token's person: the page, and each call, while the API still has the token.
			const go = await asToken("reader-token");
			expect(tokens.asked).toEqual([]);
			expect((await go("/install")).status).toBe(200);
			const read = await go("/v0", { headers: same });
			expect(read.status).toBe(200);
			expect(((await read.json()) as Echo).received).toMatchObject({ method: "GET", path: "/v0" });
			const asked = await go("/v0/query", post(question, same));
			expect(asked.status).toBe(200);
			expect(tokens.asked).toEqual(Array(3).fill("https://tokens.internal/t-reader"));
		} finally {
			tokens.restore();
		}
	});

	it("is sent from the page to sign in again once the token is revoked, their person gone", async () => {
		const go = await asToken("doomed-page-token");
		expect((await go("/install?project=shop")).status).toBe(200);
		await revoke("tok_d04");
		const page = await go("/install?project=shop");
		expect(page.status).toBe(302);
		const location = new URL(page.headers.get("location") as string);
		expect(location.pathname).toBe("/sign-in");
		expect(location.searchParams.get("next")).toBe("/install?project=shop");
		expect(await tokenPerson("tok_d04")).toBeNull();
	});

	it("reads nothing more once the token is revoked: refused as signed out, their person and session gone", async () => {
		const go = await asToken("doomed-read-token");
		expect((await go("/v0/query", post(question, same))).status).toBe(200);
		await revoke("tok_d05");
		const refused = await go("/v0/query", post(question, same));
		expect(refused.status).toBe(401);
		// As the app reads a sign-in that lapsed (`not_signed_in`), and sends them to sign in.
		expect(await refused.json()).toMatchObject({
			code: "not_signed_in",
			detail: expect.stringContaining("revoked or has expired"),
		});
		expect(await tokenPerson("tok_d05")).toBeNull();
		const after = await go("/v0", { headers: same });
		expect(after.status).toBe(401);
		expect(((await after.json()) as { detail: string }).detail).toBe("Sign in again");
	});

	it("reads nothing for now, and is kept, where the API cannot say whether the token lasts", async () => {
		const go = await asToken("unanswered-token");
		const refused = await go("/v0", { headers: same });
		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("5");
		expect(await refused.json()).toMatchObject({ code: "temporarily_unavailable" });
		expect(await tokenPerson("tok_5e3")).not.toBeNull();
		// The page holds nothing of the project's: served, its calls refused till the API answers.
		expect((await go("/install")).status).toBe(200);
		expect((await go("/v0/query", post(question, same))).status).toBe(503);
	});
});

describe("the app's proxy secrets", () => {
	const KEEPER = ["query:read", "token:write", "project:write"];
	const same = { "sec-fetch-site": "same-origin", "x-plovent-project": "shop" };
	const ID = "tok_0123456789abcdef0123";

	it("are listed, issued and revoked as the person, with a token for them alone", async () => {
		const { go, user } = await signedIn(KEEPER, ["shop"]);
		const listed = await go("/v0/tokens", { headers: same });
		expect(listed.status).toBe(200);
		expect(listed.headers.get("cache-control")).toBe("no-store");
		expect(listed.headers.getSetCookie()).toEqual([]);
		const { received } = (await listed.json()) as Echo;
		expect(received).toMatchObject({ method: "GET", path: "/v0/tokens", project: "shop" });
		const jwks = (await (await SELF.fetch(`${AUTH}/api/auth/jwks`)).json()) as { keys: never[] };
		const { payload: claims } = await jwtVerify(received.token, createLocalJWKSet(jwks), {
			issuer: `${AUTH}/api/auth`,
			audience: "https://mcp.test/v0/tokens",
		});
		expect(claims).toMatchObject({
			sub: user.id,
			purpose: "proxy_secrets",
			scope: "token:write project:write",
			projects: ["shop"],
		});
		expect((claims.exp as number) - (claims.iat as number)).toBe(300);

		// Issued from a label, and when it expires where it says, sent on as a proxy secret and nothing else.
		const at = "2027-01-01T00:00:00.000Z";
		for (const [body, sent] of [
			[{ label: " shop: Vercel " }, { label: "shop: Vercel", scopes: ["capture:proxy"] }],
			[
				{ label: "shop: Vercel", scopes: ["capture:proxy"] },
				{ label: "shop: Vercel", scopes: ["capture:proxy"] },
			],
			[
				{ label: "shop: Vercel", expires_at: null },
				{ label: "shop: Vercel", scopes: ["capture:proxy"] },
			],
			[
				{ label: "shop: Vercel", expires_at: at },
				{ label: "shop: Vercel", expires_at: at, scopes: ["capture:proxy"] },
			],
		] as const) {
			const made = await go("/v0/tokens", post(body, same));
			expect(made.status, JSON.stringify(body)).toBe(201);
			expect(((await made.json()) as Echo).received).toMatchObject({
				method: "POST",
				project: "shop",
				type: "application/json",
				body: JSON.stringify(sent),
			});
		}
		const revoked = await go(`/v0/tokens/${ID}`, { method: "DELETE", headers: same });
		expect(revoked.status).toBe(204);
	});

	it("are a person's signed in as an API token only where it holds both", async () => {
		for (const [token, status] of [
			["owner-token", 200],
			["site-admin-token", 403],
		] as const) {
			const go = browser();
			const signed = await go("/api/auth/sign-in/api-token", post({ token }));
			expect(signed.status, await signed.clone().text()).toBe(200);
			expect((await go("/v0/tokens", { headers: same })).status, token).toBe(status);
		}
	});

	it("are refused to a person whose scopes lack token:write or project:write, no token made", async () => {
		for (const scopes of [["query:read"], ["query:read", "token:write"]]) {
			const { go } = await signedIn(scopes);
			for (const [path, init] of [
				["/v0/tokens", { headers: same }],
				["/v0/tokens", post({ label: "p" }, same)],
				[`/v0/tokens/${ID}`, { method: "DELETE", headers: same }],
			] as const) {
				const refused = await go(path, init);
				expect(refused.status, `${scopes.join(" ")} ${path}`).toBe(403);
				expect(await refused.json()).toMatchObject({ code: "missing_scope" });
			}
		}
	});

	it("issue nothing but a proxy secret, and only from the app's own page", async () => {
		const { go } = await signedIn(KEEPER);
		for (const body of [
			{ label: "t", scopes: ["query:read"] },
			{ label: "t", scopes: ["capture:proxy", "token:write"] },
			{ label: "t", full_access: true },
			{ label: "t", expires_at: "soon" },
			{ label: "t", expires_at: 1_800_000_000 },
			{ label: "t", projects: ["*"] },
			{ label: "  " },
			{ scopes: ["capture:proxy"] },
			["capture:proxy"],
		]) {
			const refused = await go("/v0/tokens", post(body, same));
			expect(refused.status, JSON.stringify(body)).toBe(400);
		}
		// A form's body, which any page can send.
		const form = await go("/v0/tokens", {
			method: "POST",
			headers: { ...same, "content-type": "application/x-www-form-urlencoded" },
			body: "label=x",
		});
		expect(form.status).toBe(415);
		// Another site's page, by what the browser says of it or by its origin.
		const elsewhere = await go("/v0/tokens", { headers: { "sec-fetch-site": "cross-site" } });
		expect(elsewhere.status).toBe(403);
		for (const origin of ["https://elsewhere.example", "null"]) {
			const issued = await go("/v0/tokens", post({ label: "p" }, { ...same, origin }));
			expect(issued.status, origin).toBe(403);
			const revoked = await go(`/v0/tokens/${ID}`, {
				method: "DELETE",
				headers: { ...same, origin },
			});
			expect(revoked.status, origin).toBe(403);
		}
		// Only the three routes, each by its method.
		expect((await go("/v0/tokens", { method: "PATCH", headers: same })).status).toBe(405);
		expect((await go(`/v0/tokens/${ID}`, { headers: same })).status).toBe(405);
		expect((await go("/v0/tokens/admin", { method: "DELETE", headers: same })).status).toBe(404);
		// Signed out, sent to sign in.
		const signedOut = await browser()("/v0/tokens", { headers: same });
		expect(signedOut.status).toBe(401);
	});
});

describe("the app's changes", () => {
	const ISSUE = "0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b";
	const same = { "sec-fetch-site": "same-origin", "x-plovent-project": "shop" };
	const patch = (body: unknown, headers: Record<string, string> = same) => ({
		...post(body, headers),
		method: "PATCH",
	});

	it("keeps the product dashboard within the signed-in person's scope and its declared fields", async () => {
		const { go } = await signedIn(["survey:write", "survey:read"], ["shop"]);
		const made = await go(
			"/v0/surveys",
			post({ name: "Feedback", type: "popover", questions: [] }, same),
		);
		expect(made.status).toBe(200);
		const claims = await verified(((await made.json()) as Echo).received.token);
		expect(claims.scope).toBe("survey:write");
		expect((await go("/v0/surveys", post({ start_date: "2027-01-02" }, same))).status).toBe(400);
		expect((await go("/v0/evaluations", post({ enabled: true }, same))).status).toBe(400);
		expect(
			(
				await go(
					"/v0/notebooks",
					post({ markdown: "Test" }, { ...same, "sec-fetch-site": "cross-site" }),
				)
			).status,
		).toBe(403);
	});

	it("ask the API as the person, with their writes of the app's and full access where held", async () => {
		const { go, user } = await signedIn(
			["query:read", "error_tracking:write", "feature_flag:write", "token:write"],
			["shop"],
		);
		const changed = await go(`/v0/error_tracking/issues/${ISSUE}`, patch({ status: "resolved" }));
		expect(changed.status).toBe(200);
		expect(changed.headers.get("cache-control")).toBe("no-store");
		expect(changed.headers.getSetCookie()).toEqual([]);
		const { received } = (await changed.json()) as Echo;
		expect(received).toMatchObject({
			method: "PATCH",
			path: `/v0/error_tracking/issues/${ISSUE}`,
			project: "shop",
			type: "application/json",
			body: JSON.stringify({ status: "resolved" }),
		});
		const claims = await verified(received.token);
		expect(claims).toMatchObject({
			sub: user.id,
			purpose: "app_change",
			scope: "error_tracking:write feature_flag:write",
			projects: ["shop"],
		});
		expect((claims.exp as number) - (claims.iat as number)).toBe(300);
		for (const [path, body] of [
			[`/v0/error_tracking/issues/${ISSUE}/diagnosis`, {}],
			["/v0/flags/new-checkout/enable", { expected_version: 3 }],
			["/v0/flags/new-checkout/disable", { reason: "it broke checkout" }],
		] as const) {
			const sent = await go(path, post(body, same));
			expect(sent.status, path).toBe(200);
			expect(((await sent.json()) as Echo).received).toMatchObject({
				method: "POST",
				path,
				body: JSON.stringify(body),
			});
		}
		// Full access goes where the person's role has it.
		const owner = await signedIn(["admin"]);
		const full = await owner.go("/v0/flags/new-checkout/enable", post({}, same));
		const scope = String((await verified(((await full.json()) as Echo).received.token)).scope);
		// And erasure only where it holds everything, as `admin` does.
		expect(scope.split(" ").sort()).toEqual([
			// Reading the record and deciding change requests: a comment, an approval (§5.45).
			"activity_log:read",
			// A live alert made, any alert changed or deleted from the Alerts page (§5.29).
			"alert:write",
			"batch_export:write",
			"change_request:write",
			"cohort:write",
			"dashboard:write",
			"early_access_feature:write",
			"endpoint:write",
			"error_tracking:write",
			"evaluation:write",
			"experiment:write",
			"feature_flag:write",
			// One of the site's forms made or changed from the Forms page (§5.65).
			"form:write",
			"full_access",
			// An alert's own destination made from the Alerts page (§5.29).
			"hog_function:write",
			"insight:write",
			// A campaign link made or changed from the Links page (§5.71).
			"link:write",
			"llm_prompt:write",
			"notebook:write",
			"person:write",
			// Local development counted or left out (§5.16), one of the app's own writes.
			"project:write",
			// The props editor, which `admin` holds as everything does (§5.67).
			"slot_draft:write",
			"subscription:write",
			"survey:write",
			"warehouse_view:write",
		]);
	});

	it("name the API token their person signed in as, so the API holds what they decide as its own", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "deciding-writer-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		const sent = await go("/v0/flags/new-checkout/enable", post({}, same));
		expect(sent.status, await sent.clone().text()).toBe(200);
		const claims = await verified(((await sent.json()) as Echo).received.token);
		expect(claims).toMatchObject({ purpose: "app_change", signed_in_as: "tok_1a2" });
		// An account's person is no token's.
		const account = await signedIn(["query:read", "feature_flag:write"], ["shop"]);
		const theirs = await account.go("/v0/flags/new-checkout/enable", post({}, same));
		expect(await verified(((await theirs.json()) as Echo).received.token)).not.toHaveProperty(
			"signed_in_as",
		);
	});

	it("carry what the token holds now for a person signed in as one, whatever their cap was stored with", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "held-everything-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		const email = "token-tok_1a1@tokens.invalid";
		const stored = async () =>
			(
				await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE email = ?")
					.bind(email)
					.first<{ scopes: string }>()
			)?.scopes as string;
		const held = await stored();
		expect(held.split(" ")).not.toContain("change_request:write");
		// As a sign-in before 2026-11-25 stored it: `*`, limited, read as deciding.
		const before = () =>
			env.AUTH_DB.prepare("UPDATE user SET scopes = ? WHERE email = ?")
				.bind(`${held} change_request:write`, email)
				.run();
		await before();
		const sent = await go("/v0/flags/new-checkout/enable", post({}, same));
		expect(sent.status, await sent.clone().text()).toBe(200);
		const claims = await verified(((await sent.json()) as Echo).received.token);
		expect(String(claims.scope).split(" ")).not.toContain("change_request:write");
		expect(String(claims.scope).split(" ")).toContain("feature_flag:write");
		expect(await stored()).toBe(held);
		// The page offers no deciding either.
		await before();
		const page = await (await go("/")).text();
		expect(/<meta name="plovent-changes" content="([^"]*)"/.exec(page)?.[1]).not.toContain(
			"change_request:write",
		);
		expect(await stored()).toBe(held);
	});

	it("make the props editor's changes as a marketer, an image's longer body only where it is one", async () => {
		const { go, user } = await signedIn(["marketer"], ["shop"]);
		const opened = await go(
			"/v0/slots/edit_sessions",
			post({ url: "https://shop.example/", slot: "hero" }, same),
		);
		expect(opened.status).toBe(200);
		const claims = await verified(((await opened.json()) as Echo).received.token);
		expect(claims).toMatchObject({
			sub: user.id,
			purpose: "app_change",
			scope: "slot_draft:write",
		});
		for (const [path, body] of [
			["/v0/slots/hero/drafts", { props: { headline: "Hi" }, page: "https://shop.example/" }],
			["/v0/slots/hero/drafts/submit", { note: "For the sale" }],
			["/v0/slots/requests", { slot: "hero", note: "A price beside the button" }],
		] as const) {
			const sent = await go(path, post(body, same));
			expect(sent.status, path).toBe(200);
		}
		// Nothing but the fields each takes.
		expect(
			(await go("/v0/slots/hero/drafts", post({ props: {}, launch: true }, same))).status,
		).toBe(400);
		// An image is longer than any other change, and still has its own limit.
		const image = "A".repeat(200_000);
		const put = await go(
			"/v0/slots/drafts/assets",
			post({ data: image, alt: "The team", source: "uploaded" }, same),
		);
		expect(put.status).toBe(200);
		expect(
			(await go("/v0/slots/hero/drafts", post({ props: { headline: image } }, same))).status,
		).toBe(413);
		expect(
			(
				await go(
					"/v0/slots/drafts/assets",
					post({ data: "A".repeat(3_000_000), alt: "x", source: "uploaded" }, same),
				)
			).status,
		).toBe(413);
	});

	it("make, change and delete cohorts and a static one's people, each by its method, and erase a person", async () => {
		const { go } = await signedIn(["query:read", "cohort:write"], ["shop"]);
		const del = (headers: Record<string, string> = same) => ({
			...post({}, headers),
			method: "DELETE",
		});
		for (const [path, init, method] of [
			["/v0/cohorts", post({ name: "Pro", filters: null, is_static: true }, same), "POST"],
			["/v0/cohorts/12", patch({ name: "Pro customers", description: "" }), "PATCH"],
			["/v0/cohorts/12", del(), "DELETE"],
			["/v0/cohorts/12/persons", post({ distinct_ids: ["anon-1"] }, same), "POST"],
			["/v0/cohorts/12/persons/remove", post({ person_ids: [ISSUE] }, same), "POST"],
			["/v0/persons/erase", post({ distinct_id: "anon-1" }, same), "POST"],
		] as const) {
			const sent = await go(path, init);
			expect(sent.status, `${method} ${path}`).toBe(200);
			const { received } = (await sent.json()) as Echo;
			expect(received).toMatchObject({ method, path });
			// The person's cohort write, and no erasure: their cap doesn't hold everything.
			expect((await verified(received.token)).scope, path).toBe("cohort:write");
		}
		// Nothing else of a cohort or a person.
		expect((await go("/v0/cohorts", post({ name: "Pro", count: 3 }, same))).status).toBe(400);
		expect((await go("/v0/cohorts/12", patch({ is_static: true }))).status).toBe(400);
		expect((await go("/v0/cohorts/12/duplicate", post({}, same))).status).toBe(404);
		expect((await go("/v0/cohorts/12/persons", patch({}))).status).toBe(405);
		expect((await go("/v0/persons/erase", post({ person_id: ISSUE }, same))).status).toBe(400);
	});

	it("make, change, roll out and put back flags and experiments, and decide change requests, each with its own fields", async () => {
		const { go } = await signedIn(["query:read", "feature_flag:write", "experiment:write"]);
		for (const [method, path, body] of [
			["POST", "/v0/flags", { key: "new-checkout", name: "New checkout", active: false }],
			["PATCH", "/v0/flags/new-checkout", { name: "Checkout", expected_version: 2 }],
			["DELETE", "/v0/flags/new-checkout", {}],
			["POST", "/v0/flags/new-checkout/rollout", { rollout_percentage: 5, dry_run: true }],
			["POST", "/v0/flags/new-checkout/guardrails", { exceptions: true }],
			["POST", "/v0/experiments", { name: "Checkout", feature_flag_key: "checkout-test" }],
			["POST", "/v0/experiments/12/launch", { dry_run: true }],
			["POST", "/v0/experiments/12/pause", { expected_version: 1 }],
			["POST", "/v0/experiments/12/end", { conclusion: "inconclusive" }],
			["POST", "/v0/experiments/12/ship_variant", { variant_key: "test" }],
			["POST", "/v0/experiments/12/rollout", { rollout_percentage: 10 }],
			["PATCH", "/v0/experiments/12", { name: "Checkout v3", max_duration_days: 42, version: 4 }],
			["PATCH", "/v0/experiments/12", { deleted: true, version: 5 }],
			["POST", "/v0/experiments/12/reset", {}],
			[
				"POST",
				"/v0/experiments/12/duplicate",
				{ name: "Checkout (Copy)", feature_flag_key: "checkout-v3" },
			],
			["POST", "/v0/experiments/12/archive", { disable_feature_flag: true }],
			["POST", "/v0/experiments/12/unarchive", {}],
			[
				"PATCH",
				"/v0/experiments/12",
				{
					saved_metrics: [{ id: 3, type: "secondary" }],
					holdout_id: 2,
					stats: { method: "frequentist", alpha: 0.1 },
					baseline: "test",
					version: 6,
				},
			],
			["POST", "/v0/experiment_saved_metrics", { name: "Purchases", metric: { type: "funnel" } }],
			["PATCH", "/v0/experiment_saved_metrics/3", { description: "Checkout's end" }],
			["DELETE", "/v0/experiment_saved_metrics/3", {}],
			["POST", "/v0/experiment_holdouts", { name: "Long-term", exclusion_percentage: 10 }],
			["PATCH", "/v0/experiment_holdouts/2", { exclusion_percentage: 5 }],
			["DELETE", "/v0/experiment_holdouts/2", {}],
			["POST", "/v0/activity/40/revert", { reason: "it broke checkout" }],
			["POST", "/v0/approvals/3/approve", { note: "fine" }],
			["POST", "/v0/approvals/3/deny", {}],
		] as const) {
			const sent = await go(path, { ...post(body, same), method });
			expect(sent.status, `${method} ${path}`).toBe(200);
			expect(((await sent.json()) as Echo).received).toMatchObject({
				method,
				path,
				body: JSON.stringify(body),
			});
		}
		// A field the change doesn't take; a method its path isn't changed by.
		expect((await go("/v0/flags", post({ key: "k", deleted: true }, same))).status).toBe(400);
		expect(
			(await go("/v0/experiments/12/launch", post({ start_date: "2026-01-01" }, same))).status,
		).toBe(400);
		expect(
			(await go("/v0/experiments/12", { ...post({ type: "web" }, same), method: "PATCH" })).status,
		).toBe(400);
		expect((await go("/v0/flags/new-checkout", post({}, same))).status).toBe(405);
		expect((await go("/v0/experiments/12", post({}, same))).status).toBe(405);
		expect((await go("/v0/experiments/12/exposure_cohort", post({}, same))).status).toBe(404);
		expect((await go("/v0/experiment_holdouts", post({ name: "H", tags: [] }, same))).status).toBe(
			400,
		);
		expect((await go("/v0/experiment_saved_metrics/3", post({}, same))).status).toBe(405);
		// An experiment's estimate is a question, asked with the person's reads.
		const estimate = await go("/v0/experiments/estimate", post({ metric: {} }, same));
		expect(estimate.status).toBe(200);
		const received = ((await estimate.json()) as Echo).received;
		expect(received).toMatchObject({ method: "POST", path: "/v0/experiments/estimate" });
		expect((await verified(received.token)).purpose).toBe("app");
	});

	it("save insights and keep dashboards, with the fields the pages send and no others", async () => {
		const { go } = await signedIn(["query:read", "insight:write", "dashboard:write"], ["shop"]);
		const question = { kind: "trend", series: [{ event: "$pageview", math: "dau" }] };
		for (const [method, path, body] of [
			["POST", "/v0/insights", { name: "Visitors", question, display: { chart: "ActionsBar" } }],
			["PATCH", "/v0/insights/12", { deleted: true }],
			["POST", "/v0/dashboards", { name: "Weekly" }],
			["PATCH", "/v0/dashboards/4", { name: "Weekly review" }],
			["POST", "/v0/dashboards/4/create_insight_tile", { insight: 12 }],
			["POST", "/v0/dashboards/4/delete_tile", { tile_id: 7 }],
			["POST", "/v0/dashboards", { name: "Weekly (Copy)", use_dashboard: 4 }],
			["PATCH", "/v0/dashboards/4", { filters: { window: { from: "-30d" } } }],
			[
				"PATCH",
				"/v0/dashboards/4",
				{ tiles: [{ id: 7, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } }] },
			],
			["POST", "/v0/dashboards/4/create_text_tile", { body: "Notes", layouts: {} }],
			["POST", "/v0/dashboards/4/update_text_tile", { tile_id: 8, body: "More notes" }],
		] as const) {
			const sent = await go(path, { ...post(body, same), method });
			expect(sent.status, path).toBe(200);
			const { received } = (await sent.json()) as Echo;
			expect(received, path).toMatchObject({ method, path, body: JSON.stringify(body) });
			expect(String((await verified(received.token)).scope)).toBe("insight:write dashboard:write");
		}
		for (const [method, path, body] of [
			["POST", "/v0/insights", { question, tags: ["x"] }],
			["PATCH", "/v0/dashboards/4", { pinned: true }],
			["POST", "/v0/dashboards/4/update_text_tile", { tile_id: 8, color: "blue" }],
			["POST", "/v0/dashboards/4/create_insight_tile", { insight: 12, filters_overrides: {} }],
		] as const) {
			expect((await go(path, { ...post(body, same), method })).status, path).toBe(400);
		}
		// Not a change the app makes: a tile moved, an insight's share link.
		expect((await go("/v0/dashboards/4/move_tile", post({}, same))).status).toBe(404);
	});

	it("binds Slack OAuth to the signed-in browser, project and alert", async () => {
		const { go } = await signedIn(
			["query:read", "alert:write", "hog_function:write", "full_access"],
			["shop"],
		);
		const alert = "0193a0a0-0000-7000-8000-000000000001";
		const path = "/slack/install?project=shop&alert=" + alert;
		expect((await go(path, post({}, { origin: "https://other.test" }))).status).toBe(403);
		const started = await go(path, post({}));
		expect(started.status, await started.clone().text()).toBe(200);
		const url = new URL(((await started.json()) as { url: string }).url);
		expect(url.origin).toBe("https://slack.com");
		expect(url.searchParams.get("scope")).toBe("incoming-webhook");
		expect(url.searchParams.get("redirect_uri")).toBe(AUTH + "/slack/callback");
		const finish = "/slack/callback?code=approved&state=";
		expect((await go(finish + "other")).status).toBe(403);
		const callback = finish + url.searchParams.get("state");
		const other = await signedIn(["query:read", "alert:write", "hog_function:write"], ["shop"]);
		expect((await other.go(path, post({}))).status).toBe(403);
		expect((await other.go(callback)).status).toBe(403);
		const result = await go(callback);
		expect(result.status, await result.clone().text()).toBe(303);
		expect(result.headers.get("location")).toBe(AUTH + "/alerts/" + alert + "?project=shop");
		expect((await go(callback)).status).toBe(403);
		expect(
			(await go("/v0/alerts/" + alert + "/destinations", post({ slack_code: "approved" }, same)))
				.status,
		).toBe(400);
	});

	it("make, change and delete alerts and their destinations, with their question's reads where held", async () => {
		const { go } = await signedIn(
			["query:read", "alert:write", "hog_function:write", "insight:write"],
			["shop"],
		);
		const ALERT = "0193a0a0-0000-7000-8000-000000000001";
		const live = {
			name: "Signups stopped",
			calculation_interval: "live",
			live: { event: "signed_up", condition: { kind: "stopped", window_minutes: 30 } },
		};
		for (const [method, path, body] of [
			["POST", "/v0/alerts", live],
			["PATCH", `/v0/alerts/${ALERT}`, { enabled: false }],
			["PATCH", `/v0/alerts/${ALERT}`, { snoozed_until: "2h" }],
			["DELETE", `/v0/alerts/${ALERT}`, {}],
			["POST", `/v0/alerts/${ALERT}/test-delivery`, {}],
			[
				"POST",
				`/v0/alerts/${ALERT}/destinations`,
				{ type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B0/x" },
			],
			["POST", `/v0/alerts/${ALERT}/destinations/delete`, { hog_function_ids: ["fn"] }],
		] as const) {
			const sent = await go(path, { ...post(body, same), method });
			expect(sent.status, `${method} ${path}`).toBe(200);
			const { received } = (await sent.json()) as Echo;
			expect(received, path).toMatchObject({ method, path });
			// The question's read it holds, for this change alone: never `sql:read`, which it doesn't.
			expect(String((await verified(received.token)).scope), path).toBe(
				"insight:write alert:write hog_function:write query:read",
			);
		}
		// An insight alert's own fields are the API's alone: the page makes live alerts.
		const refused = await go("/v0/alerts", post({ insight: 12, condition: {} }, same));
		expect(refused.status).toBe(400);
		// Any other change carries no read.
		const saved = await go("/v0/insights", post({ name: "Signups" }, same));
		expect(String((await verified(((await saved.json()) as Echo).received.token)).scope)).toBe(
			"insight:write alert:write hog_function:write",
		);
	});

	it("make, change, test and delete error tracking's channels, and change its threshold and spikes", async () => {
		const { go } = await signedIn(["error_tracking:write", "hog_function:write"], ["shop"]);
		const FN = "0193a0a0-0000-7000-8000-000000000001";
		for (const [method, path, body] of [
			[
				"POST",
				"/v0/error_tracking/destinations",
				{ type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B0/x" },
			],
			["PATCH", `/v0/error_tracking/destinations/${FN}`, { enabled: false, name: "Errors" }],
			["DELETE", `/v0/error_tracking/destinations/${FN}`, {}],
			["POST", `/v0/error_tracking/destinations/${FN}/test`, {}],
			["PATCH", "/v0/error_tracking/threshold_config", { occurrences: 10, visitors: 5 }],
			["PATCH", "/v0/error_tracking/spike_detection_config", { multiplier: 5 }],
		] as const) {
			const sent = await go(path, { ...post(body, same), method });
			expect(sent.status, `${method} ${path}`).toBe(200);
			const { received } = (await sent.json()) as Echo;
			expect(received, path).toMatchObject({ method, path });
			// No read rides on these: only an alert's change carries one.
			expect(String((await verified(received.token)).scope), path).toBe(
				"error_tracking:write hog_function:write",
			);
		}
		// A hog function's own fields are the API's alone: the page sends a channel's.
		const coded = await go(
			"/v0/error_tracking/destinations",
			post({ type: "webhook", webhook_url: "https://hooks.example/x", hog: "fetch('x')" }, same),
		);
		expect(coded.status).toBe(400);
		const filtered = await go(`/v0/error_tracking/destinations/${FN}`, {
			...post({ filters: { events: [{ id: "$pageview" }] } }, same),
			method: "PATCH",
		});
		expect(filtered.status).toBe(400);
		// Nor any other hog function: the generic routes are not the app's.
		expect((await go("/v0/hog_functions", post({ name: "x" }, same))).status).toBe(404);
		expect(
			(await go(`/v0/hog_functions/${FN}`, { ...post({ enabled: false }, same), method: "PATCH" }))
				.status,
		).toBe(404);
	});

	it("are offered on the page only where the person holds their scope", async () => {
		const reader = await signedIn(["query:read"]);
		expect(await (await reader.go("/")).text()).toContain(
			'<meta name="plovent-changes" content="none" />',
		);
		const triager = await signedIn(["query:read", "error_tracking:write"]);
		expect(await (await triager.go("/")).text()).toContain(
			'<meta name="plovent-changes" content="error_tracking:write" />',
		);
	});

	it("change an issue's status and severity, nothing else, and only from the app's own page", async () => {
		const { go } = await signedIn(["query:read", "error_tracking:write"]);
		for (const body of [
			{ name: "renamed" },
			{ status: "resolved", description: "x" },
			{ ids: [ISSUE] },
			["resolved"],
		]) {
			const refused = await go(`/v0/error_tracking/issues/${ISSUE}`, patch(body));
			expect(refused.status, JSON.stringify(body)).toBe(400);
		}
		const toggled = await go("/v0/flags/new-checkout/enable", post({ filters: {} }, same));
		expect(toggled.status).toBe(400);
		expect(
			(await go(`/v0/error_tracking/issues/${ISSUE}/diagnosis`, post({ a: 1 }, same))).status,
		).toBe(400);
		// Another site's page, by what the browser says or by its origin; a form's body.
		const elsewhere = await go(
			`/v0/error_tracking/issues/${ISSUE}`,
			patch({ status: "resolved" }, { "sec-fetch-site": "cross-site" }),
		);
		expect(elsewhere.status).toBe(403);
		for (const origin of ["https://elsewhere.example", "null"]) {
			const refused = await go("/v0/flags/new-checkout/enable", post({}, { ...same, origin }));
			expect(refused.status, origin).toBe(403);
		}
		const form = await go("/v0/flags/new-checkout/enable", {
			method: "POST",
			headers: { ...same, "content-type": "application/x-www-form-urlencoded" },
			body: "a=1",
		});
		expect(form.status).toBe(415);
		// Each by its method; nothing else of an issue or a flag.
		expect((await go(`/v0/error_tracking/issues/${ISSUE}`, post({}, same))).status).toBe(405);
		expect((await go(`/v0/error_tracking/issues/${ISSUE}/merge`, post({}, same))).status).toBe(404);
		expect((await go("/v0/flags/new-checkout", patch({ key: "renamed" }))).status).toBe(400);
		expect((await go("/v0/flags/local/enable", post({}, same))).status).toBe(404);
		// Signed out, told to sign in.
		const signedOut = await browser()("/v0/flags/new-checkout/enable", post({}, same));
		expect(signedOut.status).toBe(401);
	});
});

describe("an account's app writes", () => {
	const make = (token: string, scopes: string[], projects?: string[]) =>
		SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			post({
				token,
				email: `writes${++accounts}@example.com`,
				name: "Writes",
				password: "a-password-of-twelve",
				scopes,
				...(projects ? { projects } : {}),
			}),
		);

	it("are given by a token that holds them, `admin` among the names, and by no other", async () => {
		expect((await make("owner-token", ["admin"])).status).toBe(200);
		expect((await make("owner-token", ["viewer", "token:write", "project:write"])).status).toBe(
			200,
		);
		// This one holds `token:write`, not `project:write`.
		expect((await make("site-admin-token", ["query:read", "token:write"], ["site-b"])).status).toBe(
			200,
		);
		const refused = await make("site-admin-token", ["query:read", "project:write"], ["site-b"]);
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { message: string }).message).toContain("project:write");
	});

	it("let the person manage proxy secrets in the app, and are ticked on /setup only by hand", async () => {
		const { go } = await signedIn(["admin"]);
		expect((await go("/v0/tokens", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(
			200,
		);
		const account = await (await go("/account")).text();
		expect(account).toContain("<code>token:write</code>");
		expect(account).toContain("<code>project:write</code>");
		const setup = await (await SELF.fetch(`${AUTH}/setup`)).text();
		expect(setup).toMatch(/value="token:write" >/);
		expect(setup).toMatch(/value="project:write" >/);
	});
});

describe("a cap that holds everything, in the app", () => {
	const same = { "sec-fetch-site": "same-origin", "x-plovent-project": "shop" };
	const EVERY_CHANGE = [
		"activity_log:read",
		"alert:write",
		"batch_export:write",
		"change_request:write",
		"cohort:write",
		"dashboard:write",
		"early_access_feature:write",
		"endpoint:write",
		"error_tracking:write",
		"evaluation:write",
		"experiment:write",
		"feature_flag:write",
		"form:write",
		"full_access",
		"hog_function:write",
		"insight:write",
		"link:write",
		"llm_prompt:write",
		"notebook:write",
		"person:write",
		"project:write",
		"slot_draft:write",
		"subscription:write",
		"survey:write",
		"warehouse_view:write",
	];
	/** The three a cap was read as everything by, until 2026-11-12, beside a read and a write. */
	const THREE = ["query:read", "feature_flag:write", "full_access", "token:write", "project:write"];

	type Go = ReturnType<typeof browser>;
	/** What the token the app reads with carries, and the one it changes with. */
	const reads = async (go: Go) => {
		const read = await go("/v0", { headers: { "sec-fetch-site": "same-origin" } });
		expect(read.status, await read.clone().text()).toBe(200);
		const { token } = ((await read.json()) as Echo).received;
		return String((await verified(token)).scope)
			.split(" ")
			.sort();
	};
	const changes = async (go: Go) => {
		const changed = await go("/v0/persons/erase", post({ distinct_id: "anon-1" }, same));
		expect(changed.status, await changed.clone().text()).toBe(200);
		const { token } = ((await changed.json()) as Echo).received;
		return String((await verified(token)).scope)
			.split(" ")
			.sort();
	};
	/** A person's cap, as it is stored; and stored as a deployment left it. */
	const stored = async (where: string, value: string) =>
		(
			await env.AUTH_DB.prepare(`SELECT scopes FROM user WHERE ${where} = ?`)
				.bind(value)
				.first<{ scopes: string }>()
		)?.scopes;
	const store = (id: string, scopes: string) =>
		env.AUTH_DB.prepare("UPDATE user SET scopes = ? WHERE id = ?").bind(scopes, id).run();

	it("is not full access and the app's own writes: an account named them holds what it was named, in each token the app makes", async () => {
		const { go, user } = await signedIn(THREE, ["shop"]);
		expect(await stored("id", user.id)).toBe(
			"query:read feature_flag:read project:read feature_flag:write full_access token:write project:write offline_access",
		);
		// Each write's read with it, as the API reads a write, and no other.
		expect(await reads(go)).toEqual(["feature_flag:read", "project:read", "query:read"]);
		// No issue's write, which it was never given, and no erasure.
		expect(await changes(go)).toEqual(["feature_flag:write", "full_access", "project:write"]);
		expect(await (await go("/")).text()).toContain(
			'<meta name="plovent-changes" content="feature_flag:write full_access project:write" />',
		);
		// What the two are for is theirs still.
		expect((await go("/v0/tokens", { headers: same })).status).toBe(200);
		const account = await (await go("/account")).text();
		expect(account).toContain("May grant 7 scopes");
		expect(account).not.toContain("<code>person:write</code>");
	});

	it("is a person's signed in as an API token only where the token holds everything", async () => {
		// Full access and both of the app's writes, and not everything: what the token holds.
		const keeper = browser();
		const signed = await keeper(
			"/api/auth/sign-in/api-token",
			post({ token: "secrets-manager-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		expect(await stored("email", "token-t-secrets-manager@tokens.invalid")).toBe(
			"query:read feature_flag:read project:read feature_flag:write full_access token:write project:write",
		);
		expect(await reads(keeper)).toEqual(["feature_flag:read", "project:read", "query:read"]);
		expect(await changes(keeper)).toEqual(["feature_flag:write", "full_access", "project:write"]);
		expect((await keeper("/v0/tokens", { headers: same })).status).toBe(200);

		// A token on the `admin` template: everything, marked so.
		const owner = browser();
		expect(
			(await owner("/api/auth/sign-in/api-token", post({ token: "owner-token" }))).status,
		).toBe(200);
		expect((await stored("email", "token-tok_0e1@tokens.invalid"))?.split(" ").slice(-4)).toEqual([
			"full_access",
			"token:write",
			"project:write",
			"*",
		]);
		expect(await reads(owner)).toEqual([...READ_SCOPES].sort());
		expect(await changes(owner)).toEqual(EVERY_CHANGE);
	});

	it("is an account's where it is named, `admin`, by a token that holds everything, and no other's to give", async () => {
		const { go, user } = await signedIn(["admin"], ["shop"]);
		expect((await stored("id", user.id))?.split(" ").slice(-5)).toEqual([
			"full_access",
			"token:write",
			"project:write",
			"*",
			"offline_access",
		]);
		expect(await reads(go)).toEqual([...READ_SCOPES].sort());
		expect(await changes(go)).toEqual(EVERY_CHANGE);
		// The mark is shown nowhere: the scopes it stands for are.
		const account = await (await go("/account")).text();
		expect(account).toContain("<code>person:write</code>");
		expect(account).not.toContain("<code>*</code>");

		// A token with full access and the app's writes gives what it holds, and not everything.
		const make = (scopes: string[]) =>
			SELF.fetch(
				`${AUTH}/api/auth/accounts`,
				post({
					token: "secrets-manager-token",
					email: `everything${++accounts}@example.com`,
					name: "Everything",
					password: "a-password-of-twelve",
					scopes,
				}),
			);
		for (const scopes of [["admin"], ["all_access"], ["query:read", "admin"]]) {
			const refused = await make(scopes);
			expect(refused.status, scopes.join(" ")).toBe(403);
			expect(((await refused.json()) as { message: string }).message, scopes.join(" ")).toBe(
				"That token does not hold everything, so cannot give it: name the scopes it holds.",
			);
		}
		// Nor is the mark a name, whoever asks.
		expect((await make(["query:read", "*"])).status).toBe(400);
		const named = await make(THREE);
		expect(named.status, await named.clone().text()).toBe(200);
		const { id } = ((await named.json()) as { user: { id: string } }).user;
		expect((await stored("id", id))?.split(" ")).not.toContain("*");
		// `/setup` offers it by its name, unticked, beside the scopes.
		const setup = await (await SELF.fetch(`${AUTH}/setup`)).text();
		expect(setup).toContain('<input type="checkbox" name="scopes" value="admin">');
	});

	it("is kept by the owner and an `admin` stored before caps were marked, and by no one stored with less", async () => {
		// The owner's cap as the owner's link stored it on 2026-11-11, and `/setup` an `admin`'s:
		// every scope OAuth offered, the app's writes, full access after them.
		const BEFORE =
			"query:read event:read person:read sql:read feature_flag:read cohort:read action:read group:read session_recording:read project:read ingestion_warning:read heatmap:read survey:read early_access_feature:read experiment:read activity_log:read error_tracking:read llm_analytics:read evaluation:read llm_provider_key:read hog_function:read batch_export:read integration:read external_data_source:read insight:read dashboard:read alert:read subscription:read annotation:read notebook:read session_recording_playlist:read endpoint:read warehouse_view:read llm_skill:read llm_prompt:read annotation:write feature_flag:write experiment:write event_definition:write property_definition:write llm_skill:write hog_function:write insight:write alert:write survey:write early_access_feature:write cohort:write dashboard:write budget:write error_tracking:write token:write project:write full_access offline_access";
		const { go, user } = await signedIn(["query:read"], ["shop"]);
		await store(user.id, BEFORE);
		expect(await reads(go)).toEqual([...READ_SCOPES].sort());
		expect(await changes(go)).toEqual(EVERY_CHANGE);
		expect((await go("/v0/tokens", { headers: same })).status).toBe(200);

		// An editor's and the two, short of everything by destinations' write: no erasure, and no
		// deciding as an approver, which only everything or the approver's own scope holds.
		await store(user.id, BEFORE.replace(" hog_function:write", ""));
		// Nor the props editor, campaign links or forms, which a cap stored with less holds only where it
		// was given (§5.67, §5.71, §5.65); nor an alert's own destinations, destinations' write (§5.29).
		expect(await changes(go)).toEqual(
			EVERY_CHANGE.filter(
				(scope) =>
					scope !== "notebook:write" &&
					scope !== "llm_prompt:write" &&
					scope !== "evaluation:write" &&
					scope !== "warehouse_view:write" &&
					scope !== "endpoint:write" &&
					scope !== "subscription:write" &&
					scope !== "batch_export:write" &&
					scope !== "person:write" &&
					scope !== "change_request:write" &&
					scope !== "slot_draft:write" &&
					scope !== "link:write" &&
					scope !== "form:write" &&
					scope !== "hog_function:write",
			),
		);
		// A viewer's read and the three, as `/setup` stored them then: read as everything until
		// 2026-11-12, and now as what was given.
		const viewer = "query:read project:read token:write project:write full_access offline_access";
		await store(user.id, viewer);
		expect(await reads(go)).toEqual(["project:read", "query:read"]);
		expect(await changes(go)).toEqual(["full_access", "project:write"]);
		// And put right by whoever runs the deployment: the mark, added to what is stored, as
		// the README's statement adds it.
		await env.AUTH_DB.prepare("UPDATE user SET scopes = scopes || ' *' WHERE id = ?")
			.bind(user.id)
			.run();
		expect(await stored("id", user.id)).toBe(`${viewer} *`);
		expect(await reads(go)).toEqual([...READ_SCOPES].sort());
		expect(await changes(go)).toEqual(EVERY_CHANGE);
	});
});
