/**
 * The approval page (API.md §5.45), in workerd on D1: a person signs in,
 * sees who asks for what, escaped, and what approving would do, and decides
 * from the page itself. Each call asks the API as the person with a token
 * for approvals alone. The API is a stand-in (`vitest.config.ts`) that
 * answers as the API would and echoes what it was sent.
 */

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

/** A browser: its cookies, its page's origin, and redirects left to the test. */
function browser() {
	const jar = new Map<string, string>();
	return async (path: string, init: RequestInit & { origin?: string } = {}) => {
		const headers = new Headers(init.headers);
		if (jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
		headers.set("origin", init.origin ?? AUTH);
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

const post = (body: unknown, origin?: string) => ({
	method: "POST",
	headers: { "content-type": "application/json", accept: "application/json" },
	body: JSON.stringify(body),
	...(origin ? { origin } : {}),
});

let accounts = 0;

/** An account, made with a token on the `admin` template, and a browser signed in to it. */
async function signedIn(scopes: string[]) {
	const email = `approver${++accounts}@example.com`;
	const made = await SELF.fetch(
		`${AUTH}/api/auth/accounts`,
		post({
			token: "owner-token",
			email,
			name: `Ada ${accounts}`,
			password: "a-password-of-twelve",
			scopes,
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
			audience: "https://mcp.test/v0/approvals",
		})
	).payload;
}

const WRITES = ["feature_flag:write", "experiment:write", "activity_log:read", "query:read"];

describe("the approval page", () => {
	it("decides nothing for a person signed in as an API token since revoked, and sends them to sign in", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "doomed-approval-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		expect((await go("/approve?request=7&project=default")).status).toBe(200);
		await env.TOKENS.fetch("https://tokens.internal/_test/revoke/tok_d03", { method: "POST" });
		const decided = await go(
			"/approve",
			post({ request: 7, project: "default", decision: "approve" }),
		);
		expect(decided.status).toBe(401);
		expect(await decided.text()).toContain("revoked or has expired");
		const page = await go("/approve?request=7&project=default");
		expect(page.status).toBe(302);
		expect(new URL(page.headers.get("location") as string).pathname).toBe("/sign-in");
	});

	it("sends a person to sign in first, to come back after", async () => {
		const go = browser();
		const page = await go("/approve?request=7&project=default");
		expect(page.status).toBe(302);
		const location = new URL(page.headers.get("location") as string);
		expect(location.pathname).toBe("/sign-in");
		expect(location.searchParams.get("next")).toBe("/approve?request=7&project=default");
		expect((await go(`/sign-in${location.search}`)).status).toBe(200);
		// A link that names no request is no page.
		expect(await (await go("/approve?request=nope&project=default")).text()).toContain(
			"No such request",
		);
	});

	it("shows who asks for what, its words escaped, and what approving would do", async () => {
		const { go } = await signedIn(WRITES);
		const page = await go("/approve?request=7&project=default");
		expect(page.status).toBe(200);
		expect(page.headers.get("x-frame-options")).toBe("DENY");
		const html = await page.text();
		expect(html).toContain("OAuth, claude.ai asks to change the flag new-checkout");
		expect(html).toContain("An agent widens the flag one rung at a time.");
		expect(html).toContain("&#60;script&#62;");
		expect(html).not.toContain("<script>alert");
		expect(html).toContain("About 300 people of 1,200");
		expect(html).toContain('<form id="decide">');
		// What approving answers its approver alone, a share's password and its link, is shown
		// on the page once, as text: the request itself shows no one either again.
		expect(html).toContain('["The password it made, shown this once", made.password]');
		expect(html).toContain('["The link", made.url]');
		expect(html).toContain("text.textContent = value;");
		expect(html).not.toContain("innerHTML");
	});

	it("shows nothing to decide for a request decided already, or one not the person's to see", async () => {
		const { go } = await signedIn(WRITES);
		const decided = await (await go("/approve?request=8&project=default")).text();
		expect(decided).toContain("<strong>applied</strong> (by Ada)");
		expect(decided).not.toContain('<form id="decide">');
		expect(await (await go("/approve?request=404&project=default")).text()).toContain(
			"there is no change request 404",
		);
	});

	it("decides from the page alone, as the person, with a token for approvals and nothing else", async () => {
		const { go, user } = await signedIn(WRITES);
		const approved = await go(
			"/approve",
			post({ request: 7, project: "default", decision: "approve", note: "go" }),
		);
		expect(approved.status).toBe(200);
		const answer = (await approved.json()) as {
			applied: boolean;
			received: { token: string; project: string; method: string; path: string; body: string };
		};
		expect(answer.applied).toBe(true);
		expect(answer.received).toMatchObject({
			project: "default",
			method: "POST",
			path: "/v0/approvals/7/approve",
			body: JSON.stringify({ note: "go" }),
		});
		const claims = await verified(answer.received.token);
		expect(claims).toMatchObject({ sub: user.id, purpose: "approval" });
		expect(String(claims.scope).split(" ").sort()).toEqual([
			"activity_log:read",
			"experiment:write",
			"feature_flag:write",
		]);
		expect((claims.exp as number) - (claims.iat as number)).toBe(300);
		const denied = await go("/approve", post({ request: 7, project: "default", decision: "deny" }));
		expect(((await denied.json()) as { received: { path: string } }).received.path).toBe(
			"/v0/approvals/7/deny",
		);
	});

	it("carries full access only where the person's own role has it, which deciding needs", async () => {
		const full = await signedIn([...WRITES, "full_access"]);
		const answered = await full.go(
			"/approve",
			post({ request: 7, project: "default", decision: "approve" }),
		);
		const token = ((await answered.json()) as { received: { token: string } }).received.token;
		expect(String((await verified(token)).scope).split(" ")).toContain("full_access");
	});

	it("carries no more than the person may grant", async () => {
		const { go } = await signedIn(["activity_log:read", "query:read"]);
		const answered = await go(
			"/approve",
			post({ request: 7, project: "default", decision: "approve" }),
		);
		const token = ((await answered.json()) as { received: { token: string } }).received.token;
		expect((await verified(token)).scope).toBe("activity_log:read");
	});

	it("takes a decision only from the page, signed in, and as it asks", async () => {
		const { go } = await signedIn(WRITES);
		const elsewhere = await go(
			"/approve",
			post({ request: 7, project: "default", decision: "approve" }, "https://evil.test"),
		);
		expect(elsewhere.status).toBe(403);
		const anonymous = await browser()(
			"/approve",
			post({ request: 7, project: "default", decision: "approve" }),
		);
		expect(anonymous.status).toBe(401);
		expect(
			(await go("/approve", post({ request: 7, project: "default", decision: "maybe" }))).status,
		).toBe(400);
		expect(
			(await go("/approve", post({ request: 0, project: "default", decision: "approve" }))).status,
		).toBe(400);
		const form = await go("/approve", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "request=7&project=default&decision=approve",
		});
		expect(form.status).toBe(415);
	});
});

describe("the approval page, for an approver (B6)", () => {
	it("decides with the approver's own scope, which the role holds and no write besides", async () => {
		const { go } = await signedIn(["approver"]);
		const answered = await go(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		expect(answered.status, await answered.clone().text()).toBe(200);
		const { received } = (await answered.json()) as { received: { token: string; path: string } };
		expect(received.path).toBe("/v0/approvals/9/approve");
		const scope = String((await verified(received.token)).scope)
			.split(" ")
			.sort();
		expect(scope).toEqual(["activity_log:read", "change_request:write"]);
	});

	it("shows a request's evidence, escaped: its checks, preview links, screenshots, what it cites, its diff, comments", async () => {
		const { go } = await signedIn(["approver"]);
		const html = await (await go("/approve?request=9&project=default")).text();
		expect(html).toContain("<strong>Checks</strong>");
		expect(html).toContain("&#60;b&#62;one rung&#60;/b&#62; at a time");
		expect(html).toContain("(the agent says it ran this)");
		expect(html).toContain('href="https://site.test/?__plovent_preview=pv1.x"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain('href="https://shots.test/v.png"');
		// A screenshot's link that is no web address is left out.
		expect(html).not.toContain("javascript:alert");
		expect(html).toContain("<code>insight:abc</code>");
		// No dry run to say what approving changes: the request's own diff does.
		expect(html).toContain("<code>/rollout_percentage</code>");
		expect(html).toContain("&#60;i&#62;why&#60;/i&#62; 25?");
		expect(html).toContain('<form id="decide">');
	});

	it("says why a reader may not decide, and offers no form", async () => {
		const { go } = await signedIn(["approver"]);
		const html = await (await go("/approve?request=10&project=default")).text();
		expect(html).toContain("another approver decides it");
		expect(html).not.toContain('<form id="decide">');
	});

	it("is a role an account is made with, and a token on the agent template never gives", async () => {
		const { user } = await signedIn(["approver"]);
		const row = await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE id = ?")
			.bind(user.id)
			.first<{ scopes: string }>();
		const scopes = String(row?.scopes).split(" ");
		expect(scopes).toContain("change_request:write");
		expect(scopes).toContain("activity_log:read");
		expect(scopes.filter((one) => one.endsWith(":write"))).toEqual(["change_request:write"]);
		expect(scopes).not.toContain("full_access");
	});
});

describe("a person signed in as an API token (API.md §5.45, `approver_must_differ`)", () => {
	const scopesOf = async (id: string) =>
		String(
			(
				await env.AUTH_DB.prepare("SELECT scopes FROM user WHERE email = ?")
					.bind(`token-${id}@tokens.invalid`)
					.first<{ scopes: string }>()
			)?.scopes,
		).split(" ");

	it("decides nothing where the token holds everything, limited: `*` alone is no approver", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "held-everything-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		const cap = await scopesOf("tok_1a1");
		expect(cap).not.toContain("change_request:write");
		expect(cap).not.toContain("full_access");
		expect(cap).not.toContain("*");
		expect(cap).toContain("feature_flag:write");
		// Its approval's token carries no deciding: the API refuses it as any limited credential.
		const decided = await go(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		const { received } = (await decided.json()) as { received: { token: string } };
		const claims = await verified(received.token);
		expect(String(claims.scope).split(" ")).not.toContain("change_request:write");
		expect(String(claims.scope).split(" ")).not.toContain("full_access");
		expect(claims.signed_in_as).toBe("tok_1a1");
		// With full access it does, as before.
		const owner = browser();
		await owner("/api/auth/sign-in/api-token", post({ token: "owner-token" }));
		expect(await scopesOf("tok_0e1")).toContain("change_request:write");
	});

	it("holds what the token holds as it is read now: a cap stored with deciding before is not waited out", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "held-everything-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		const held = await scopesOf("tok_1a1");
		// As a sign-in before 2026-11-25 stored it: `*`, limited, read as deciding.
		await env.AUTH_DB.prepare("UPDATE user SET scopes = ? WHERE email = ?")
			.bind([...held, "change_request:write"].join(" "), "token-tok_1a1@tokens.invalid")
			.run();
		expect(await scopesOf("tok_1a1")).toContain("change_request:write");
		// Still signed in, their next approval is asked with what the token holds: no deciding.
		const decided = await go(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		const { received } = (await decided.json()) as { received: { token: string } };
		const claims = await verified(received.token);
		expect(String(claims.scope).split(" ")).not.toContain("change_request:write");
		expect(claims.signed_in_as).toBe("tok_1a1");
		// And their cap is stored as a sign-in now stores it.
		expect(await scopesOf("tok_1a1")).toEqual(held);
		// One whose token decides by name keeps it: nothing is taken that the token holds.
		const writer = browser();
		await writer("/api/auth/sign-in/api-token", post({ token: "deciding-writer-token" }));
		const theirs = await scopesOf("tok_1a2");
		const again = await writer(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		const own = (await again.json()) as { received: { token: string } };
		expect(String((await verified(own.received.token)).scope).split(" ")).toContain(
			"change_request:write",
		);
		expect(await scopesOf("tok_1a2")).toEqual(theirs);
	});

	it("is named to the API as that token, so it decides nothing the token asked", async () => {
		const go = browser();
		const signed = await go(
			"/api/auth/sign-in/api-token",
			post({ token: "deciding-writer-token" }),
		);
		expect(signed.status, await signed.clone().text()).toBe(200);
		expect(await scopesOf("tok_1a2")).toContain("change_request:write");
		const decided = await go(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		expect(decided.status, await decided.clone().text()).toBe(200);
		const { received } = (await decided.json()) as { received: { token: string } };
		const claims = await verified(received.token);
		expect(claims).toMatchObject({ purpose: "approval", signed_in_as: "tok_1a2" });
		expect(String(claims.scope).split(" ")).toContain("change_request:write");
		// An account's person is no token's: nothing is named.
		const account = await signedIn(["approver"]);
		const theirs = await account.go(
			"/approve",
			post({ request: 9, project: "default", decision: "approve" }),
		);
		const own = (await theirs.json()) as { received: { token: string } };
		expect(await verified(own.received.token)).not.toHaveProperty("signed_in_as");
	});

	it("makes no account that decides, where the token is limited: everything held, or the scope by name", async () => {
		for (const token of ["held-everything-token", "deciding-writer-token"]) {
			for (const scopes of [["approver"], ["query:read", "change_request:write"]]) {
				const made = await SELF.fetch(
					`${AUTH}/api/auth/accounts`,
					post({
						token,
						email: `minted${++accounts}@example.com`,
						name: "Minted",
						password: "a-password-of-twelve",
						scopes,
					}),
				);
				expect(made.status, `${token} ${scopes.join(" ")}`).toBe(403);
				expect(await made.text(), token).toContain("change_request:write");
			}
		}
		// What a limited token does give an account, it still gives.
		const reader = await SELF.fetch(
			`${AUTH}/api/auth/accounts`,
			post({
				token: "deciding-writer-token",
				email: `minted${++accounts}@example.com`,
				name: "Reader",
				password: "a-password-of-twelve",
				scopes: ["query:read"],
			}),
		);
		expect(reader.status, await reader.clone().text()).toBe(200);
	});
});

describe("the approval page, for what owns flags, what flags read, and skills", () => {
	/** Each kind of request, by its id in the stand-in, what it needs, and what the page calls it. */
	const KINDS = [
		{
			id: 21,
			needs: "survey:write",
			heading: "asks to change the flag survey-targeting-0123456789, through its survey",
		},
		{
			id: 22,
			needs: "early_access_feature:write",
			heading: "asks to change the flag turbo, through its early access feature",
		},
		{ id: 23, needs: "cohort:write", heading: "asks to change the cohort Ada&#39;s" },
		// A skill a limited credential writes (§5.44): every one is asked of a person.
		{ id: 25, needs: "llm_skill:write", heading: "asks to make the skill our-events" },
		// A destination a limited credential proposes (§5.25).
		{ id: 26, needs: "hog_function:write", heading: "asks to make the destination Orders hook" },
		// A dashboard a person made: its share link, opened (§5.47).
		{ id: 29, needs: "dashboard:write", heading: "asks to change the dashboard Weekly" },
	] as const;

	it("approves an alert's destination with a token carrying what its call needs, of the person's own", async () => {
		const { go } = await signedIn([...WRITES, "alert:write", "hog_function:write", "full_access"]);
		const html = await (await go("/approve?request=27&project=default")).text();
		expect(html).toContain("asks to make a destination for the alert &#34;Sign-ups dropped&#34;");
		expect(html).toMatch(/Hosts: <code>discord\.com<\/code>/);
		const answered = await go(
			"/approve",
			post({ request: 27, project: "default", decision: "approve" }),
		);
		expect(answered.status, await answered.clone().text()).toBe(200);
		const { received } = (await answered.json()) as { received: { token: string } };
		const scopes = String((await verified(received.token)).scope).split(" ");
		// The alert's and the destination's writes, and the question's read the person holds.
		for (const scope of ["alert:write", "hog_function:write", "query:read"])
			expect(scopes, scope).toContain(scope);
		// Never more than the person may grant.
		expect(scopes).not.toContain("sql:read");
	});

	it("says where a destination would send: each host, never its path, and each address", async () => {
		const { go } = await signedIn([...WRITES, "hog_function:write", "full_access"]);
		const html = await (await go("/approve?request=26&project=default")).text();
		expect(html).toContain("<strong>Where it sends</strong>");
		expect(html).toMatch(/Hosts: <code>hooks\.example<\/code><br>/);
		expect(html).toContain("Email addresses: <code>ops@example.com</code>");
	});

	for (const kind of KINDS) {
		it(`decides a request needing ${kind.needs} for a person whose cap holds it`, async () => {
			const { go } = await signedIn([...WRITES, kind.needs, "full_access"]);
			const html = await (await go(`/approve?request=${kind.id}&project=default`)).text();
			expect(html).toContain(`OAuth, claude.ai ${kind.heading}`);
			expect(html).toContain('<form id="decide">');
			const answered = await go(
				"/approve",
				post({ request: kind.id, project: "default", decision: "approve" }),
			);
			expect(answered.status, await answered.clone().text()).toBe(200);
			const answer = (await answered.json()) as { applied: boolean; received: { token: string } };
			expect(answer.applied).toBe(true);
			expect(String((await verified(answer.received.token)).scope).split(" ")).toContain(
				kind.needs,
			);
		});

		it(`refuses a request needing ${kind.needs} for a person whose cap does not hold it`, async () => {
			const { go } = await signedIn([...WRITES, "full_access"]);
			const answered = await go(
				"/approve",
				post({ request: kind.id, project: "default", decision: "approve" }),
			);
			expect(answered.status).toBe(403);
			const answer = (await answered.json()) as { detail: string; received: { token: string } };
			expect(answer.detail).toContain(kind.needs);
			// The token carries no more than the person may grant.
			expect(String((await verified(answer.received.token)).scope).split(" ")).not.toContain(
				kind.needs,
			);
		});
	}

	it("names what a request would make, by its name", async () => {
		const { go } = await signedIn([...WRITES, "survey:write", "full_access"]);
		const html = await (await go("/approve?request=24&project=default")).text();
		expect(html).toContain("OAuth, claude.ai asks to make the survey Pulse");
		expect(html).toContain("Approving makes the survey as you, recorded as yours.");
	});
});
