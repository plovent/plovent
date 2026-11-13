/**
 * The owner's way in (`owner-link.ts`), in workerd on D1: ADMIN_TOKEN makes
 * the first account and a link that signs in once, and nothing once anyone
 * has a way in; the link's code is spent by the first to ask; asked again
 * for an unclaimed account, a new link; and the person, signed in, sets a
 * password once, and signs in with it after; the account page says they
 * have no way back in until they do, and holds them there till then.
 * Getting back in: a link emailed to whoever asks signs in once, made and
 * sent after the answer, and the password forgotten is replaced, the
 * account's other sessions signed out; and a recovery link is ADMIN_TOKEN's
 * alone, sent to the account.
 */

import {
	applyD1Migrations,
	createExecutionContext,
	env,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "./env.ts";
import worker from "./index.ts";
import { CAP_SCOPES, capOf } from "./scopes.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			AUTH_DB: D1Database;
			TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
			EMAIL?: SendEmail;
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
		// Everything, stored marked so: every scope there is, erasure among them, and any added later.
		expect(session.user.scopes.split(" ").slice(-5)).toEqual([
			"full_access",
			"token:write",
			"project:write",
			"*",
			"offline_access",
		]);
		expect(capOf(session.user.scopes)).toEqual(expect.arrayContaining([...CAP_SCOPES]));
		// Spent: not twice.
		const again = await browser()("/api/auth/sign-in/owner-link", post({ code }));
		expect(again.status).toBe(401);
		// The earlier link still signs in, until it is used or expires.
		expect((await browser()("/api/auth/sign-in/owner-link", post({ code: first }))).status).toBe(
			200,
		);

		// The account page warns there is no way back in, and offers a password.
		const before = await (await go("/account")).text();
		expect(before).toContain("<code>person:write</code>");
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
		// A way in: on to the app.
		const after = await (await go("/account")).text();
		expect(after).not.toContain('id="no-way-in"');
		expect(after).not.toContain('id="set-password"');
		expect(after).not.toMatch(/<a id="open"[^>]* hidden>/);
		expect(await none()).toBe(false);
		const opened = await go("/", page);
		expect(opened.headers.get("location")).toBeNull();
		const back = await browser()(
			"/api/auth/sign-in/email",
			post({ email: "ada@example.com", password: "a-password-of-twelve" }),
		);
		expect(back.status, await back.clone().text()).toBe(200);
	});

	it("sets a first password only by a session begun within the day, as a passkey is registered", async () => {
		const email = "stale@example.com";
		const credentials = async () =>
			(
				await env.AUTH_DB.prepare(
					"SELECT providerId FROM account WHERE userId = (SELECT id FROM user WHERE email = ?)",
				)
					.bind(email)
					.all()
			).results.length;
		const messageOf = async (response: Response) =>
			((await response.json()) as { message?: string }).message;

		// Signed in by the owner's link, with no way in yet; and the session is kept, or stolen,
		// past a day.
		const stale = browser();
		const code = await codeOf(await link("owner-token", email, "Stale"));
		expect((await stale("/api/auth/sign-in/owner-link", post({ code }))).status).toBe(200);
		const row = await env.AUTH_DB.prepare(
			"SELECT id, createdAt FROM session WHERE userId = (SELECT id FROM user WHERE email = ?)",
		)
			.bind(email)
			.first<{ id: string; createdAt: string | number }>();
		const began = Date.now() - 25 * 60 * 60_000;
		await env.AUTH_DB.prepare("UPDATE session SET createdAt = ? WHERE id = ?")
			.bind(typeof row?.createdAt === "number" ? began : new Date(began).toISOString(), row?.id)
			.run();
		// Still a session: the account page answers, and says there is no way back in.
		expect(await (await stale("/account")).text()).toContain('id="set-password"');

		// It plants no way in: no password, as no passkey, and by the same answer.
		const refused = await stale("/api/auth/password", post({ password: PASSWORD }));
		expect(refused.status).toBe(403);
		expect(await messageOf(refused)).toBe("Session is not fresh");
		const passkey = await stale("/api/auth/passkey/generate-register-options");
		expect(passkey.status).toBe(403);
		expect(await messageOf(passkey)).toBe("Session is not fresh");
		expect(await credentials()).toBe(0);
		expect((await signIn(email, PASSWORD)).status).toBe(401);

		// Signed in again, by a new link as the account is still no one's: set at once, as the
		// welcome page asks, and a way in from then on.
		const fresh = browser();
		const again = await codeOf(await link("owner-token", email, "Stale"));
		expect((await fresh("/api/auth/sign-in/owner-link", post({ code: again }))).status).toBe(200);
		const set = await fresh("/api/auth/password", post({ password: PASSWORD }));
		expect(set.status, await set.clone().text()).toBe(200);
		expect(await credentials()).toBe(1);
		expect((await signIn(email, PASSWORD)).status).toBe(200);
		// The stale session is as it was: a password is there now, and it changes nothing.
		expect(
			(await stale("/api/auth/password", post({ password: "another-password!" }))).status,
		).toBe(403);
		expect((await signIn(email, PASSWORD)).status).toBe(200);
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

	it("spends the link's code when the person presses Sign in, never as its page loads", async () => {
		const html = await (await SELF.fetch(`${AUTH}/welcome`)).text();
		// What opens the link sees a button, and nothing is signing in yet.
		expect(html).toContain('<button id="sign-in">Sign in</button>');
		expect(html).toContain('<div id="signing-in" hidden>');
		// The page's own script, between what every page shares and what adds a way in.
		const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
		const own = script.slice(script.indexOf("const code ="), script.indexOf("const done ="));
		// The code is sent from one place: the function a press runs, the first press or Try again.
		const press = own.slice(own.indexOf("const signIn = async () => {"), own.indexOf("\n};"));
		expect(own.split("fetch(")).toHaveLength(2);
		expect(press).toContain('fetch("/api/auth/sign-in/owner-link"');
		expect(own).toContain('document.getElementById("sign-in").addEventListener("click", signIn);');
		expect(own).toContain('document.getElementById("again").addEventListener("click", signIn);');
		// And run by nothing else: a scanner that opens the link and runs its page spends nothing.
		expect(own.split("signIn")).toHaveLength(4);
		expect(own).not.toMatch(/\)\(\)/);
		expect(own).not.toContain("location.reload");
		// An account Access let in is told it has nothing to add (`through_access`).
		expect(own).toContain('show(through_access ? "let-in" : "welcome")');
		expect(html).toContain('id="let-in"');
	});
});

/** An account with a password, made with a token on the `admin` template, and a browser signed in to it. */
async function account(email: string) {
	const made = await SELF.fetch(`${AUTH}/api/auth/accounts`, {
		...post({
			token: "owner-token",
			email,
			name: "Lin",
			password: PASSWORD,
			scopes: ["query:read"],
		}),
		headers: { "content-type": "application/json", origin: AUTH },
	});
	expect(made.status, await made.clone().text()).toBe(200);
	const go = browser();
	const signed = await go("/api/auth/sign-in/email", post({ email, password: PASSWORD }));
	expect(signed.status, await signed.clone().text()).toBe(200);
	return go;
}

const PASSWORD = "a-password-of-twelve";
const session = async (go: ReturnType<typeof browser>) =>
	(await (await go("/api/auth/get-session")).json()) as {
		user: { email: string; scopes: string };
	} | null;
const signIn = (email: string, password: string) =>
	browser()("/api/auth/sign-in/email", post({ email, password }));

/**
 * A link asked for by email, as the Worker answers a request: its answer,
 * and `settled`, which waits for what the request went on doing after it
 * (`ctx.waitUntil`).
 */
async function emailLink(to: string) {
	const ctx = createExecutionContext();
	const answer = await worker.fetch(
		new Request(`${AUTH}/api/auth/sign-in/email-link`, {
			...post({ email: to }),
			headers: { "content-type": "application/json", origin: AUTH },
		}),
		env as unknown as Env,
		ctx,
	);
	return { answer, settled: () => waitOnExecutionContext(ctx) };
}

describe("getting back in", () => {
	it("by a recovery link, ADMIN_TOKEN's alone, sent to the account's own address and never to the asker", async () => {
		const email = "mo@example.com";
		await account(email);
		const ask = (token: string, to: string) =>
			SELF.fetch(`${AUTH}/api/auth/recovery-link`, {
				...post({ token, email: to }),
				headers: { "content-type": "application/json", origin: AUTH },
			});
		// No token takes over an account, however much it holds.
		for (const token of ["owner-token", "reader-token", "no-such-token"]) {
			const refused = await ask(token, email);
			expect(refused.status, token).toBe(403);
			expect(((await refused.json()) as { message: string }).message).toContain("ADMIN_TOKEN");
		}
		expect((await ask("admin-token", "nobody@example.com")).status).toBe(404);

		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		// The binding is an RPC stub, whose send a spy can't call through: answered as it would.
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockResolvedValue({ messageId: "test" } as never);
		const textOf = (call: number) =>
			(sent.mock.calls[call]?.[0] as unknown as { to: string[]; text: string }) ?? {
				to: [],
				text: "",
			};
		try {
			const asked = await ask("admin-token", email);
			expect(asked.status, await asked.clone().text()).toBe(200);
			// Whoever asked holds no link: only that it went to the account.
			const answer = (await asked.json()) as Record<string, unknown>;
			expect(answer).toMatchObject({ emailed: true, user: { email } });
			expect(JSON.stringify(answer)).not.toContain("/welcome");
			expect(sent).toHaveBeenCalledTimes(1);
			expect(textOf(0).to).toEqual([email]);
			const url = /https:\/\/\S+\/welcome#(\S+)/.exec(textOf(0).text);
			expect(url?.[0].startsWith(`${AUTH}/welcome#`), textOf(0).text).toBe(true);
			const code = url?.[1] as string;
			const logged = errors.mock.calls.flat().join(" ");
			expect(logged).toContain("recovery link was made with ADMIN_TOKEN for account");
			expect(logged).toContain("emailed to the account");
			// Every one emails, not the first alone.
			expect(await (await ask("admin-token", email)).json()).toMatchObject({ emailed: true });
			expect(sent).toHaveBeenCalledTimes(2);

			// A send that fails spends its link, and hands none back.
			sent.mockRejectedValueOnce(new Error("E_SENDER_DOMAIN_NOT_AVAILABLE"));
			const failed = await ask("admin-token", email);
			expect(failed.status).toBe(502);
			expect(await failed.text()).not.toContain("/welcome");
			const unsent = /welcome#(\S+)/.exec(textOf(2).text)?.[1];
			expect(unsent).toBeDefined();
			expect((await browser()("/api/auth/sign-in/owner-link", post({ code: unsent }))).status).toBe(
				401,
			);

			const go = browser();
			const signed = await go("/api/auth/sign-in/owner-link", post({ code }));
			expect(signed.status, await signed.clone().text()).toBe(200);
			// The account as it was: its own scopes, not the link's maker's.
			const user = (await session(go))?.user;
			expect(user?.email).toBe(email);
			expect(user?.scopes.split(" ")).not.toContain("full_access");
			// The account page says one was made.
			expect(await (await go("/account")).text()).toContain(
				"A recovery link was made for this account on",
			);
			const replaced = await go("/api/auth/password", post({ password: "mo-new-password-12" }));
			expect(await replaced.json()).toMatchObject({ replaced: true });
			expect((await browser()("/api/auth/sign-in/owner-link", post({ code }))).status).toBe(401);
			// Where email is off, the link is the answer, so a deployment without it still recovers.
			const binding = env.EMAIL;
			env.EMAIL = undefined;
			try {
				const handed = await ask("admin-token", email);
				expect(await handed.clone().json()).toMatchObject({ emailed: false });
				const again = browser();
				expect(
					(await again("/api/auth/sign-in/owner-link", post({ code: await codeOf(handed) })))
						.status,
				).toBe(200);
			} finally {
				env.EMAIL = binding;
			}
			expect(errors.mock.calls.flat().join(" ")).toContain(
				"handed to whoever asked, as email is off",
			);
		} finally {
			errors.mockRestore();
			sent.mockRestore();
		}
	});

	it("by a link emailed to whoever asks, from the sign-in page, saying nothing of who has an account", async () => {
		const email = "pat@example.com";
		const first = await account(email);
		expect(await (await SELF.fetch(`${AUTH}/sign-in`)).text()).toContain("Email me a sign-in link");
		/** Asked, and what the request went on doing after its answer done. */
		const ask = async (to: string) => {
			const { answer, settled } = await emailLink(to);
			await settled();
			return answer;
		};
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockResolvedValue({ messageId: "test" } as never);
		const message = (call: number) =>
			(sent.mock.calls[call]?.[0] as unknown as {
				to: string[];
				subject: string;
				text: string;
			}) ?? {
				to: [],
				subject: "",
				text: "",
			};
		try {
			// No account, and a token's address: the same answer, and no email.
			for (const to of ["nobody@example.com", "token-tok_0e1@tokens.invalid"]) {
				const answer = await ask(to);
				expect(answer.status, to).toBe(200);
				expect(await answer.json()).toEqual({ sent: true });
			}
			expect(sent).not.toHaveBeenCalled();

			// The account's: the same answer, and as soon. Its email is held here until the answer
			// has come, so an answer that waited on the link's making or its sending would not.
			let deliver = () => {};
			const held = new Promise<void>((resolve) => {
				deliver = resolve;
			});
			sent.mockImplementationOnce(async () => {
				await held;
				return { messageId: "test" } as never;
			});
			const asked = await Promise.race([
				emailLink("PAT@example.com"),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
			]);
			deliver();
			if (asked === null) throw new Error("the answer waited for the email to be sent");
			expect(await asked.answer.json()).toEqual({ sent: true });
			// Emailed to it alone after, the link in the email, not the answer.
			await asked.settled();
			expect(sent).toHaveBeenCalledTimes(1);
			expect(message(0).to).toEqual([email]);
			expect(message(0).text).toContain("the link you asked for");
			const code = /\/welcome#(\S+)/.exec(message(0).text)?.[1] as string;
			// One a minute: asked again at once, the same answer and no second email.
			expect(await (await ask(email)).json()).toEqual({ sent: true });
			expect(sent).toHaveBeenCalledTimes(1);

			// It signs in once, and the password forgotten may be replaced.
			const go = browser();
			expect((await go("/api/auth/sign-in/owner-link", post({ code }))).status).toBe(200);
			expect((await session(go))?.user.email).toBe(email);
			const replaced = await go("/api/auth/password", post({ password: "pat-new-password-12" }));
			expect(await replaced.json()).toMatchObject({ replaced: true });
			expect(await session(first)).toBeNull();
			// Once, and the old password gone.
			expect(
				(await go("/api/auth/password", post({ password: "yet-another-password" }))).status,
			).toBe(409);
			expect((await signIn(email, PASSWORD)).status).toBe(401);
			// Signed in with the password, no session may replace it.
			const usual = browser();
			const back = await usual(
				"/api/auth/sign-in/email",
				post({ email, password: "pat-new-password-12" }),
			);
			expect(back.status).toBe(200);
			expect(
				(await usual("/api/auth/password", post({ password: "not-this-one-either" }))).status,
			).toBe(409);
			expect((await browser()("/api/auth/sign-in/owner-link", post({ code }))).status).toBe(401);
		} finally {
			sent.mockRestore();
		}

		// Without email: refused, and not offered.
		const binding = env.EMAIL;
		env.EMAIL = undefined;
		try {
			expect((await ask(email)).status).toBe(404);
			expect(await (await SELF.fetch(`${AUTH}/sign-in`)).text()).not.toContain(
				"Email me a sign-in link",
			);
		} finally {
			env.EMAIL = binding;
		}
	});

	it("spends an emailed link whose email was not sent, after the same answer", async () => {
		const email = "sam@example.com";
		await account(email);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const sent = vi
			.spyOn(env.EMAIL as SendEmail, "send")
			.mockRejectedValue(new Error("E_SENDER_DOMAIN_NOT_AVAILABLE"));
		try {
			const { answer, settled } = await emailLink(email);
			expect(answer.status).toBe(200);
			expect(await answer.json()).toEqual({ sent: true });
			await settled();
			expect(sent).toHaveBeenCalledTimes(1);
			const { text } = (sent.mock.calls[0]?.[0] as unknown as { text: string } | undefined) ?? {
				text: "",
			};
			const unsent = /welcome#(\S+)/.exec(text)?.[1];
			expect(unsent).toBeDefined();
			expect((await browser()("/api/auth/sign-in/owner-link", post({ code: unsent }))).status).toBe(
				401,
			);
			expect(errors.mock.calls.flat().join(" ")).toContain("was not sent");
		} finally {
			errors.mockRestore();
			sent.mockRestore();
		}
	});
});
