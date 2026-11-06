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
	// Set up to sign in again, so not held at /account.
	const codes = await go("/api/auth/recovery-codes", post({}));
	expect(codes.status, await codes.clone().text()).toBe(200);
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
		// A logs alert's destination, decided by the destination's scope alone.
		{
			id: 28,
			needs: "hog_function:write",
			heading: "asks to make a destination for the logs alert &#34;Checkout errors&#34;",
		},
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

	it("approves a logs alert's destination with the person's `hog_function:write`, never asking for `logs:write`", async () => {
		const { go } = await signedIn([...WRITES, "hog_function:write", "full_access"]);
		const html = await (await go("/approve?request=28&project=default")).text();
		expect(html).toMatch(/Hosts: <code>discord\.com<\/code>/);
		expect(html).toContain("Approving it needs your <code>hog_function:write</code>");
		const answered = await go(
			"/approve",
			post({ request: 28, project: "default", decision: "approve" }),
		);
		expect(answered.status, await answered.clone().text()).toBe(200);
		const { received } = (await answered.json()) as { received: { token: string } };
		const scopes = String((await verified(received.token)).scope).split(" ");
		expect(scopes).toContain("hog_function:write");
		// The call's `logs:write` is the API's to grant for that call alone, never the page's token's.
		expect(scopes).not.toContain("logs:write");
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
