/**
 * The owner's way in (`owner-link.ts`), in workerd on D1: ADMIN_TOKEN makes
 * the first account and a link that signs in once, and nothing once anyone
 * has a way in; the link's code is spent by the first to ask; asked again
 * for an unclaimed account, a new link; and the person, signed in, sets a
 * password once, and signs in with it after; the account page says they
 * have no way back in until they do, and recovery codes, and holds them
 * there till then.
 */

import { applyD1Migrations, env, SELF } from "cloudflare:test";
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

const post = (body: unknown) => ({
	method: "POST",
	headers: { "content-type": "application/json", accept: "application/json" },
	body: JSON.stringify(body),
});

const link = (token: string, email: string, name = "Ada") =>
	SELF.fetch(`${AUTH}/api/auth/owner-link`, {
		...post({ token, email, name }),
		headers: { "content-type": "application/json", origin: AUTH },
	});

const codeOf = async (response: Response) => {
	expect(response.status, await response.clone().text()).toBe(200);
	const { url } = (await response.json()) as { url: string };
	expect(url.startsWith(`${AUTH}/welcome#`)).toBe(true);
	return url.slice(url.indexOf("#") + 1);
};

describe("the owner's link", () => {
	it("makes the first account with ADMIN_TOKEN, signing in once, holding everything", async () => {
		const first = await codeOf(await link("admin-token", "Ada@Example.com"));
		// Asked again before it is claimed: a new link, the same account.
		const code = await codeOf(await link("admin-token", "ada@example.com"));

		const go = browser();
		const signed = await go("/api/auth/sign-in/owner-link", post({ code }));
		expect(signed.status, await signed.clone().text()).toBe(200);
		const session = (await (await go("/api/auth/get-session")).json()) as {
			user: { email: string; name: string; scopes: string; projects: string };
		};
		expect(session.user).toMatchObject({ email: "ada@example.com", name: "Ada", projects: "*" });
		expect(session.user.scopes.split(" ")).toEqual(
			expect.arrayContaining(["query:read", "feature_flag:write", "full_access", "offline_access"]),
		);
		// Spent: not twice.
		const again = await browser()("/api/auth/sign-in/owner-link", post({ code }));
		expect(again.status).toBe(401);
		// The earlier link still signs in, until it is used or expires.
		expect((await browser()("/api/auth/sign-in/owner-link", post({ code: first }))).status).toBe(
			200,
		);

		// The account page warns there is no way back in, and offers a password.
		const before = await (await go("/account")).text();
		expect(before).toContain('id="no-way-in"');
		expect(before).toContain('id="set-password"');
		const none = async () =>
			((await (await go("/api/auth/ways-in")).json()) as { none: boolean }).none;
		expect(await none()).toBe(true);
		// Held there until they add one: the app, its calls, its proxy secrets and consenting.
		const page = { headers: { "sec-fetch-dest": "document", accept: "text/html" } };
		for (const path of ["/", "/overview", "/consent?client_id=x"]) {
			const held = await go(path, page);
			expect([held.status, held.headers.get("location")], path).toEqual([302, `${AUTH}/account`]);
		}
		const sameSite = { headers: { "sec-fetch-site": "same-origin" } };
		expect((await go("/v0", sameSite)).status).toBe(403);
		expect((await go("/v0/tokens", sameSite)).status).toBe(403);
		expect(before).toMatch(/<a id="open"[^>]* hidden>/);

		// A password, once, and signing in with it after.
		const set = await go("/api/auth/password", post({ password: "a-password-of-twelve" }));
		expect(set.status, await set.clone().text()).toBe(200);
		expect((await go("/api/auth/password", post({ password: "another-password!" }))).status).toBe(
			409,
		);
		// A way in, and still held until there are recovery codes.
		const coded = await (await go("/account")).text();
		expect(coded).toContain("Make recovery codes to go on");
		expect(coded).not.toContain('id="set-password"');
		expect(await none()).toBe(true);
		expect((await go("/", page)).headers.get("location")).toBe(`${AUTH}/account`);
		const made = await go("/api/auth/recovery-codes", post({}));
		expect(made.status, await made.clone().text()).toBe(200);
		expect(((await made.json()) as { codes: string[] }).codes).toHaveLength(10);
		const after = await (await go("/account")).text();
		expect(after).not.toContain('id="no-way-in"');
		expect(after).toContain("10 left");
		expect(await none()).toBe(false);
		expect(after).not.toMatch(/<a id="open"[^>]* hidden>/);
		const opened = await go("/", page);
		expect(opened.headers.get("location")).toBeNull();
		const back = await browser()(
			"/api/auth/sign-in/email",
			post({ email: "ada@example.com", password: "a-password-of-twelve" }),
		);
		expect(back.status, await back.clone().text()).toBe(200);
	});

	it("is ADMIN_TOKEN's only once someone has a way in, and never for a claimed account", async () => {
		const refused = await link("admin-token", "grace@example.com");
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { message: string }).message).toContain("first account");
		// A token with full access may make an owner still, but not take over one with a way in.
		await codeOf(await link("owner-token", "grace@example.com", "Grace"));
		const taken = await link("owner-token", "ada@example.com");
		expect(taken.status).toBe(409);
	});

	it("needs a token with full access, and no token's address", async () => {
		expect((await link("reader-token", "x@example.com")).status).toBe(403);
		expect((await link("site-admin-token", "x@example.com")).status).toBe(403);
		expect((await link("no-such-token", "x@example.com")).status).toBe(403);
		expect((await link("owner-token", "token-tok_0e1@tokens.invalid")).status).toBe(400);
	});

	it("refuses a code it never made, and a password to no one signed in", async () => {
		const bogus = await browser()("/api/auth/sign-in/owner-link", post({ code: "A".repeat(43) }));
		expect(bogus.status).toBe(401);
		expect((await browser()("/api/auth/password", post({ password: "x".repeat(12) }))).status).toBe(
			401,
		);
	});

	it("lands on a page that reads the code from the fragment, under a nonce", async () => {
		const page = await SELF.fetch(`${AUTH}/welcome`);
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("location.hash.slice(1)");
		expect(html).toContain("history.replaceState");
		// A link without its fragment, one spent, and one never answered each say which.
		for (const state of ['id="no-code"', 'id="spent"', 'id="unanswered"']) {
			expect(html).toContain(state);
		}
		expect(page.headers.get("content-security-policy")).toMatch(/script-src 'nonce-/);
	});
});
