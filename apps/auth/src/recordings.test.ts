/**
 * The recordings pages (API.md §9), in workerd on D1: a person signs in,
 * may watch only with `session_recording:read` in their cap and in a project
 * of theirs, and is told plainly otherwise; the player is served under a
 * CSP of nonces, its script the Worker's own asset; and every call asks the
 * API as the person, with a token for the recordings alone, the blocks
 * passed on as stored. The API is a stand-in (`vitest.config.ts`) that
 * answers as the API would and keeps what it was sent.
 */

import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { framedBlocks, readBlock } from "../player/blocks.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			AUTH_DB: D1Database;
			API: Fetcher;
			TOKENS: Fetcher;
			TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
		}
	}
}

const AUTH = "https://auth.test";
const SCOPE = "session_recording:read";
const KNOWN = "0199b2c8-0000-7000-8000-00000000aaaa";
const UNLISTED = "0199b2c8-0000-7000-8000-00000000bbbb";
const MOBILE = "0199b2c8-0000-7000-8000-00000000cccc";
const AT = Date.parse("2026-10-16T09:12:05.000Z");

beforeAll(async () => {
	await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

/** What the stand-in API was sent since it was last asked. */
async function received(): Promise<
	Array<{ token: string; project: string | null; method: string; path: string; body: unknown }>
> {
	return (await env.API.fetch("https://api.internal/__recordings_received")).json();
}

beforeEach(async () => {
	await received();
});

/** A browser: its cookies, its page's origin, and redirects left to the test. */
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

let accounts = 0;

/**
 * An account, made with a token issued on the `admin` template (the auth
 * Worker refuses ADMIN_TOKEN itself), and a browser signed in to it: acting
 * on every project unless it says, where one made with no projects would act
 * on the token's default alone.
 */
async function signedIn(scopes: string[], projects: string[] = ["*"]) {
	const email = `watcher${++accounts}@example.com`;
	const made = await SELF.fetch(
		`${AUTH}/api/auth/accounts`,
		post({
			token: "owner-token",
			email,
			name: `Grace ${accounts}`,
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
			audience: "https://mcp.test/v0/recordings",
		})
	).payload;
}

/** A CSP header's directives, by name. */
const directivesOf = (header: string | null) =>
	Object.fromEntries(
		(header ?? "").split(";").map((directive) => {
			const [name, ...values] = directive.trim().split(/\s+/);
			return [name as string, values];
		}),
	);

describe("signing in to watch", () => {
	it("sends a person to sign in first, to come back to the recording after", async () => {
		const go = browser();
		const player = await go(`/recordings/${KNOWN}?project=shop`);
		expect(player.status).toBe(302);
		const location = new URL(player.headers.get("location") as string);
		expect(location.pathname).toBe("/sign-in");
		expect(location.searchParams.get("next")).toBe(`/recordings/${KNOWN}?project=shop`);
		const list = await go("/recordings?project=shop&window=30d");
		expect(new URL(list.headers.get("location") as string).searchParams.get("next")).toBe(
			"/recordings?project=shop",
		);
		// The player's own calls are refused, not redirected.
		const data = await go(
			`/recordings/${KNOWN}/snapshots?project=shop&start_blob_key=0&end_blob_key=1`,
		);
		expect(data.status).toBe(401);
		expect(await received()).toEqual([]);
	});

	it("comes back only to this Worker's own pages after signing in", async () => {
		const html = await (
			await browser()(`/sign-in?next=${encodeURIComponent("/recordings")}`)
		).text();
		const literal = /return n && \/(.+?)\/\.test\(n\)/.exec(html)?.[1] as string;
		const next = new RegExp(literal);
		for (const page of [
			`/recordings/${KNOWN}?project=shop`,
			`/recordings/${KNOWN}`,
			"/recordings?project=shop",
			"/recordings",
			"/approve?request=7&project=default",
			// The app's routes: any of this site's paths.
			"/",
			"/install?project=shop&range=30d",
		]) {
			expect(next.test(page), page).toBe(true);
		}
		for (const elsewhere of [
			"//evil.example/recordings",
			"https://evil.example/recordings",
			"/recordings/../account",
			`/recordings/${KNOWN}?project=shop&next=//evil.example`,
			"/_app/index.js",
			"/\\evil.example",
		]) {
			expect(next.test(elsewhere), elsewhere).toBe(false);
		}
	});

	it("tells a person plainly that their cap does not hold session_recording:read", async () => {
		const { go } = await signedIn(["query:read", "event:read"]);
		const page = await go(`/recordings/${KNOWN}?project=shop`);
		expect(page.status).toBe(403);
		const html = await page.text();
		expect(html).toContain("You cannot watch recordings here");
		expect(html).toContain(`<code>${SCOPE}</code>`);
		expect((await go("/recordings")).status).toBe(403);
		const data = await go(`/recordings/${KNOWN}/timeline`);
		expect(data.status).toBe(403);
		expect(((await data.json()) as { detail: string }).detail).toContain(SCOPE);
		// No token was made, and the API was never asked.
		expect(await received()).toEqual([]);
	});

	it("tells a person plainly that they do not act on the project", async () => {
		const { go } = await signedIn([SCOPE], ["site-a"]);
		const page = await go(`/recordings/${KNOWN}?project=shop`);
		expect(page.status).toBe(403);
		const html = await page.text();
		expect(html).toContain("You do not act on the project “shop”");
		expect(html).toContain("the project “site-a”");
		expect(await received()).toEqual([]);
		expect((await go(`/recordings/${KNOWN}?project=site-a`)).status).toBe(200);
	});
});

// ---------------------------------------------------------------------------
// A person signed in as an API token watches only while the token lasts: the
// API is asked again, by the token's id through its `Tokens` entrypoint, at
// each page and each of the player's calls; of anyone else, never.

describe("a person signed in as an API token, watching", () => {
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

	it("watches while the token lasts, the API asked again each time, and of an account's person never", async () => {
		const real = env.TOKENS;
		const asked: string[] = [];
		env.TOKENS = {
			fetch: (input: RequestInfo | URL, init?: RequestInit) => {
				asked.push(input instanceof Request ? input.url : String(input));
				return real.fetch(input, init);
			},
		} as Fetcher;
		try {
			const account = await signedIn([SCOPE]);
			expect((await account.go(`/recordings/${KNOWN}?project=shop`)).status).toBe(200);
			expect((await account.go(`/recordings/${KNOWN}/timeline?project=shop`)).status).toBe(200);
			expect((await account.go("/recordings?project=shop")).status).toBe(200);
			expect(asked).toEqual([]);

			// A token on the `admin` template holds the scope, and acts on every project.
			const go = await asToken("owner-token");
			expect((await go(`/recordings/${KNOWN}?project=shop`)).status).toBe(200);
			expect((await go(`/recordings/${KNOWN}/timeline?project=shop`)).status).toBe(200);
			expect((await go("/recordings?project=shop")).status).toBe(200);
			expect(asked).toEqual(Array(3).fill("https://tokens.internal/tok_0e1"));
		} finally {
			env.TOKENS = real;
		}
	});

	it("is sent from a recording's page, and from the list, to sign in again once the token is revoked", async () => {
		const go = await asToken("doomed-watch-token");
		expect((await go(`/recordings/${KNOWN}?project=shop`)).status).toBe(200);
		await received();
		await revoke("tok_d06");
		const page = await go(`/recordings/${KNOWN}?project=shop`);
		expect(page.status).toBe(302);
		const location = new URL(page.headers.get("location") as string);
		expect(location.pathname).toBe("/sign-in");
		expect(location.searchParams.get("next")).toBe(`/recordings/${KNOWN}?project=shop`);
		// Their person went with the token, and their session: the list asks them to sign in too.
		expect(await tokenPerson("tok_d06")).toBeNull();
		expect((await go("/recordings?project=shop")).status).toBe(302);
		// No token was made, and the API was never asked.
		expect(await received()).toEqual([]);
	});

	it("is refused what the player fetches once the token is revoked", async () => {
		const go = await asToken("doomed-player-token");
		const blocks = `/recordings/${KNOWN}/snapshots?project=shop&start_blob_key=0&end_blob_key=1`;
		expect((await go(blocks)).status).toBe(200);
		await received();
		await revoke("tok_d07");
		const refused = await go(blocks);
		expect(refused.status).toBe(401);
		expect(((await refused.json()) as { detail: string }).detail).toContain(
			"revoked or has expired",
		);
		expect(await tokenPerson("tok_d07")).toBeNull();
		expect((await go(`/recordings/${KNOWN}/timeline?project=shop`)).status).toBe(401);
		expect(await received()).toEqual([]);
	});

	it("watches nothing for now, and is kept, where the API cannot say whether the token lasts", async () => {
		const go = await asToken("unanswered-token");
		const page = await go(`/recordings/${KNOWN}?project=shop`);
		expect(page.status).toBe(503);
		expect(await page.text()).toContain("Try again shortly");
		const data = await go(`/recordings/${KNOWN}/timeline?project=shop`);
		expect(data.status).toBe(503);
		expect(data.headers.get("retry-after")).toBe("5");
		expect(((await data.json()) as { detail: string }).detail).toContain("could not be checked");
		expect(await tokenPerson("tok_5e3")).not.toBeNull();
		expect(await received()).toEqual([]);
	});
});

describe("the player", () => {
	it("is served with a CSP of nonces, its one script a module of the Worker's own", async () => {
		const { go } = await signedIn([SCOPE]);
		const page = await go(`/recordings/${KNOWN}?project=shop`);
		expect(page.status).toBe(200);
		expect(page.headers.get("x-frame-options")).toBe("DENY");
		expect(page.headers.get("cache-control")).toBe("no-store");
		expect(page.headers.get("referrer-policy")).toBe("no-referrer");
		const csp = directivesOf(page.headers.get("content-security-policy"));
		const nonce = /^'nonce-(.+)'$/.exec(csp["script-src"]?.[0] ?? "")?.[1];
		expect(csp["script-src"]).toEqual([`'nonce-${nonce}'`]);
		expect(page.headers.get("content-security-policy")).not.toContain("unsafe-eval");
		expect(csp["default-src"]).toEqual(["'self'"]);
		expect(csp["style-src"]).toContain("'self'");
		expect(csp["connect-src"]).toEqual(["'self'"]);
		expect(csp["object-src"]).toEqual(["'none'"]);
		expect(csp["worker-src"]).toEqual(["'none'"]);
		expect(csp["frame-ancestors"]).toEqual(["'none'"]);
		expect(csp["base-uri"]).toEqual(["'none'"]);
		const html = await page.text();
		const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
		expect(scripts).toEqual([
			`<script type="module" src="/assets/recordings.js" nonce="${nonce}">`,
		]);
		expect(html).toContain(`<link rel="stylesheet" href="/assets/recordings.css">`);
		// A fresh nonce for every page.
		const again = directivesOf(
			(await go(`/recordings/${KNOWN}?project=shop`)).headers.get("content-security-policy"),
		);
		expect(again["script-src"]).not.toEqual(csp["script-src"]);
	});

	it("shows the recording's facts, escaped, its blocks for the script, and labelled controls", async () => {
		const { go } = await signedIn([SCOPE]);
		const html = await (await go(`/recordings/${KNOWN}?project=shop`)).text();
		expect(html).toContain(`data-local>2026-10-16 09:12:05 UTC</time>`);
		expect(html).toContain("https://shop.example/&#60;script&#62;");
		expect(html).not.toContain("<script>");
		expect(html).toContain("<li>1 click</li>");
		expect(html).toContain(`<li><span class="bad">2 console errors</span></li>`);
		const blocks = /data-blocks="([^"]*)"/.exec(html)?.[1] as string;
		expect(JSON.parse(blocks.replaceAll("&#34;", '"'))).toEqual([
			[AT, AT + 1],
			[AT + 4000, AT + 4000],
		]);
		expect(html).toContain(`data-session="${KNOWN}" data-project="shop"`);
		expect(html).toContain(`<label for="seek" class="visually-hidden">Position</label>`);
		expect(html).toContain(`<label for="speed">Speed</label>`);
		expect(html).toContain(`<label for="skip">Skip inactivity</label>`);
		expect(html).toContain(`aria-keyshortcuts="Space K"`);
		expect(html).toContain(
			`<aside class="timeline" id="timeline" aria-labelledby="timeline-heading" hidden>`,
		);
		// Back to this Worker's own list, or the app's for a person whose sign-in reads its questions.
		expect(html).toContain(`href="/recordings?project=shop"`);
		const reader = await signedIn([SCOPE, "query:read"]);
		expect(await (await reader.go(`/recordings/${KNOWN}?project=shop`)).text()).toContain(
			`href="/replays?project=shop"`,
		);
	});

	it("asks the API as the person, with a token for the recordings alone", async () => {
		const { go, user } = await signedIn([SCOPE, "query:read", "feature_flag:write"], ["shop"]);
		expect((await go(`/recordings/${KNOWN}?project=shop`)).status).toBe(200);
		const asked = (await received()).sort((a, b) => a.path.localeCompare(b.path));
		expect(asked.map(({ method, path, project }) => [method, path, project])).toEqual([
			["GET", `/v0/recordings/${KNOWN}`, "shop"],
			["GET", `/v0/recordings/${KNOWN}/snapshots`, "shop"],
		]);
		const claims = await verified(asked[0]?.token as string);
		expect(claims).toMatchObject({
			sub: user.id,
			purpose: "recordings",
			scope: SCOPE,
			projects: ["shop"],
		});
		expect((claims.exp as number) - (claims.iat as number)).toBe(300);
	});

	it("plays a recording whose summary has not landed yet, and says so", async () => {
		const { go } = await signedIn([SCOPE]);
		const page = await go(`/recordings/${UNLISTED}`);
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("Its summary is not in yet");
		expect(html).toContain(`src="/assets/recordings.js"`);
		expect(html).toContain(`data-project=""`);
		// Naming no project, the API picks it: no header is sent.
		expect((await received()).map(({ project }) => project)).toEqual([null, null]);
	});

	it("plays a phone's recording, as it plays a web page's", async () => {
		const { go } = await signedIn([SCOPE]);
		const html = await (await go(`/recordings/${MOBILE}?project=shop`)).text();
		expect(html).toContain(`src="/assets/recordings.js"`);
		expect(html).toContain(`id="recording" data-session="${MOBILE}"`);
	});

	it("answers 404 for a recording that is not there, and for a link that names none", async () => {
		const { go } = await signedIn([SCOPE]);
		const missing = await go("/recordings/0199b2c8-0000-7000-8000-000000000404?project=shop");
		expect(missing.status).toBe(404);
		expect(await missing.text()).toContain("No recording of this session");
		for (const link of [
			"/recordings/not_a_session!",
			"/recordings/a/b/c",
			`/recordings/${KNOWN}?project=-x`,
		]) {
			const answer = await go(link);
			expect(answer.status, link).toBe(404);
		}
	});
});

describe("a moment of a recording", () => {
	it("starts the player where the link says, and ignores a moment that is no number", async () => {
		const { go } = await signedIn([SCOPE]);
		const html = await (await go(`/recordings/${KNOWN}?project=shop&at=${AT + 4000}`)).text();
		expect(html).toContain(`data-blocks=`);
		expect(html).toContain(`data-at="${AT + 4000}"`);
		expect(html).toContain(`src="/assets/recordings.js"`);
		const loose = await (await go(`/recordings/${KNOWN}?project=shop&at=soon`)).text();
		expect(loose).not.toContain("data-at=");
	});

	it("is a still, framed by the app's own origin alone, its page and moment for its script, and no controls", async () => {
		const { go } = await signedIn([SCOPE]);
		const page = await go(
			`/recordings/${KNOWN}?project=shop&at=${AT}&still=1&page=${encodeURIComponent("https://shop.example/<b>")}`,
		);
		expect(page.status).toBe(200);
		expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		const csp = directivesOf(page.headers.get("content-security-policy"));
		expect(csp["frame-ancestors"]).toEqual(["'self'"]);
		// The rest of the player's CSP, as it is: one nonce'd module of the Worker's own.
		const nonce = /^'nonce-(.+)'$/.exec(csp["script-src"]?.[0] ?? "")?.[1];
		expect(csp["script-src"]).toEqual([`'nonce-${nonce}'`]);
		expect(csp["connect-src"]).toEqual(["'self'"]);
		expect(csp["object-src"]).toEqual(["'none'"]);
		const html = await page.text();
		const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
		expect(scripts).toEqual([`<script type="module" src="/assets/still.js" nonce="${nonce}">`]);
		expect(html).toContain(
			`class="still" id="recording" data-session="${KNOWN}" data-project="shop"`,
		);
		expect(html).toContain(`data-at="${AT}"`);
		expect(html).toContain(`data-page="https://shop.example/&#60;b&#62;"`);
		expect(html).not.toContain(`id="seek"`);
		expect(html).not.toContain(`id="timeline"`);
		// The player itself stays framed by nothing.
		const player = await go(`/recordings/${KNOWN}?project=shop&at=${AT}`);
		expect(player.headers.get("x-frame-options")).toBe("DENY");
		expect(directivesOf(player.headers.get("content-security-policy"))["frame-ancestors"]).toEqual([
			"'none'",
		]);
	});

	it("is a preview, framed by the app's own origin alone, that asks nothing of the recording but its blocks", async () => {
		const { go } = await signedIn([SCOPE]);
		const page = await go(`/recordings/${KNOWN}?project=shop&preview=1`);
		expect(page.status).toBe(200);
		expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		expect(directivesOf(page.headers.get("content-security-policy"))["frame-ancestors"]).toEqual([
			"'self'",
		]);
		const html = await page.text();
		expect(html).toContain(`src="/assets/preview.js"`);
		expect(html).toContain(
			`class="still preview" id="recording" data-session="${KNOWN}" data-project="shop" data-blocks="`,
		);
		expect(html).not.toContain(`id="seek"`);
	});

	it("says in the frame why a still cannot be shown, and sends a person signed out to sign in unframed", async () => {
		const refused = await signedIn(["query:read"]);
		const page = await refused.go(`/recordings/${KNOWN}?project=shop&still=1`);
		expect(page.status).toBe(403);
		expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		expect(await page.text()).toContain("You cannot watch recordings here");
		const { go } = await signedIn([SCOPE]);
		// A phone's recording is shown as a web page's is.
		const mobile = await go(`/recordings/${MOBILE}?project=shop&still=1`);
		expect(await mobile.text()).toContain("still.js");
		const signedOut = await browser()(`/recordings/${KNOWN}?project=shop&still=1`);
		expect(signedOut.status).toBe(302);
		expect(signedOut.headers.get("x-frame-options")).toBeNull();
	});
});

describe("what the player fetches", () => {
	it("is the blocks as the API stores them, streamed, for the browser to inflate", async () => {
		const { go } = await signedIn([SCOPE]);
		const answer = await go(
			`/recordings/${KNOWN}/snapshots?project=shop&start_blob_key=0&end_blob_key=1`,
			{ headers: { "sec-fetch-site": "same-origin" } },
		);
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toBe("application/octet-stream");
		expect(answer.headers.get("cache-control")).toBe("no-store");
		expect(answer.headers.get("cross-origin-resource-policy")).toBe("same-origin");
		expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
		const events = [];
		for await (const block of framedBlocks(answer.body as ReadableStream<Uint8Array>)) {
			events.push(...(await readBlock(block)).map(({ event }) => event.type));
		}
		expect(events).toEqual([4, 2, 3]);
		const [asked] = await received();
		expect(asked?.path).toBe(
			`/v0/recordings/${KNOWN}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=1&decompress=false`,
		);
	});

	it("refuses another site's page, and blocks it does not name", async () => {
		const { go } = await signedIn([SCOPE]);
		const path = `/recordings/${KNOWN}/snapshots?project=shop&start_blob_key=0&end_blob_key=1`;
		expect((await go(path, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
		expect((await go(path, { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
		for (const range of [
			"",
			"?start_blob_key=0",
			"?start_blob_key=-1&end_blob_key=2",
			"?start_blob_key=a&end_blob_key=b",
		]) {
			expect((await go(`/recordings/${KNOWN}/snapshots${range}`)).status, range).toBe(400);
		}
		expect(await received()).toEqual([]);
	});

	it("is the timeline as the API answers it, a 404 where it has none", async () => {
		const { go } = await signedIn([SCOPE]);
		const timeline = await go(`/recordings/${KNOWN}/timeline?project=shop`);
		expect(timeline.status).toBe(200);
		expect(await timeline.json()).toEqual({
			timeline: [{ timestamp: "2026-10-16T09:12:09.000Z", kind: "click", label: "Buy" }],
		});
		expect((await go(`/recordings/${UNLISTED}/timeline?project=shop`)).status).toBe(404);
	});

	it("is where its requests' traces are at Cloudflare, as the API answers it", async () => {
		const { go } = await signedIn([SCOPE]);
		const cloudflare = await go(`/recordings/${KNOWN}/cloudflare?project=shop`);
		expect(cloudflare.status).toBe(200);
		expect(((await cloudflare.json()) as { traces: string }).traces).toBe(
			"https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/observability/traces",
		);
		expect((await go(`/recordings/${UNLISTED}/cloudflare?project=shop`)).status).toBe(404);
	});
});

describe("the list", () => {
	it("lists the project's recordings, newest first, each linked to its player", async () => {
		const { go } = await signedIn([SCOPE]);
		const page = await go("/recordings?project=shop");
		expect(page.status).toBe(200);
		const csp = page.headers.get("content-security-policy") as string;
		expect(csp).not.toContain("unsafe-eval");
		const html = await page.text();
		expect(html).not.toMatch(/<script\b/);
		expect(html).toContain(
			`<caption class="visually-hidden">Recordings in the last 7 days</caption>`,
		);
		expect(html).toContain(`<th scope="col">Started</th>`);
		expect(html).toContain("2026-10-16 09:12:05 UTC");
		expect(html).toContain("3m 12s");
		expect(html).toContain("https://shop.example/&#60;b&#62;checkout&#60;/b&#62;");
		expect(html).toContain(`href="/recordings/${KNOWN}?project=shop"`);
		expect(html).toContain(`<small class="muted">recording</small>`);
		expect(html).toContain(`href="/recordings?project=shop&#38;window=7d&#38;cursor=cursor-2"`);
		expect(html).toContain(`aria-current="page">Last 7 days</a>`);
		const [asked] = await received();
		expect(asked).toMatchObject({
			method: "POST",
			path: "/v0/query",
			project: "shop",
			body: { kind: "recordings", window: { from: "-7d" }, limit: 50 },
		});
	});

	it("pages on by the cursor, in the window asked", async () => {
		const { go } = await signedIn([SCOPE]);
		const html = await (await go("/recordings?project=shop&window=30d&cursor=cursor-2")).text();
		expect(html).toContain(
			`<caption class="visually-hidden">Recordings in the last 30 days, continued</caption>`,
		);
		const [asked] = await received();
		expect(asked?.body).toEqual({
			kind: "recordings",
			window: { from: "-30d" },
			limit: 50,
			cursor: "cursor-2",
		});
	});
});
