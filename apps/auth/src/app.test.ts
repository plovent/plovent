/**
 * The app at the root (`app.ts`), in workerd on D1: a person not signed in is
 * sent to sign in and back; the page is the app's own, its meta tags filled
 * and under its CSP; and each call asks the API as the person, with a token
 * for the app alone carrying their reads and projects, from the page's own
 * origin and no other. The API is a stand-in (`vitest.config.ts`) that echoes
 * what it was sent.
 */

import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

declare global {
	namespace Cloudflare {
		interface Env {
			AUTH_DB: D1Database;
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
		expect((await go("/v0/tokens")).status).toBe(404);
		// Flags and experiments read, never written.
		expect((await go("/v0/flags/new-checkout/enable", post({}))).status).toBe(404);
		expect((await go("/v0/experiments/12/launch", post({}))).status).toBe(404);
		expect((await go("/v0/flags", post({}))).status).toBe(405);
		expect((await go("/v0/flags/local")).status).toBe(404);
		const flags = await go("/v0/flags/new-checkout/activity", {
			headers: { "sec-fetch-site": "same-origin" },
		});
		expect(((await flags.json()) as Echo).received).toMatchObject({
			method: "GET",
			path: "/v0/flags/new-checkout/activity",
		});
		expect((await go("/v0/query")).status).toBe(405);
		expect((await go("/v0", post({}))).status).toBe(405);
		const long = await go("/v0/query", post({ kind: "trend", pad: "x".repeat(70_000) }));
		expect(long.status).toBe(413);
	});
});
