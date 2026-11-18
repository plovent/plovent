/**
 * The props editor's frame in workerd (§5.67): an editor's session opened
 * by its link, kept in a partitioned cookie, the page framed by the app's
 * origin alone with its own policy otherwise kept, the editor's script put
 * in under the page's nonce and served to the session alone, the slot's
 * variant shown as a preview's, the page the visitor's own; a session
 * forged, lapsed or another project's showing nothing of it.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import {
	encodePreviewKey,
	localFeed,
	mintEditSession,
	PREVIEW_PARAMETER,
	type StoredFlag,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { EDIT_COOKIE } from "../src/editor.ts";
import { handle, type PageContext, settle } from "../src/index.ts";

const TOKEN = "phc_editor_test";
const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const APP = "https://plovent.shop.example";
const MINUTE = 60_000;

/** An experiment on every visitor, its arms weighted so that each one sees `shown`. */
const experiment = (
	id: number,
	key: string,
	shown: string,
	{ active = true, arms = ["control", "bold"] }: { active?: boolean; arms?: string[] } = {},
): StoredFlag => ({
	id,
	key,
	name: "",
	active,
	deleted: false,
	version: 1,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 100 + id,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: `seed-${id}`,
				variants: arms.map((arm) => ({
					key: arm,
					weight: arm === shown ? 100 : 0,
					value: `${arm}-value`,
				})),
			},
		],
	},
});

/** A deployment whose local flags feed has `flags` and the project's preview key, the feed had already. */
async function deployment(
	name: string,
	flags: StoredFlag[],
	{ key = KEY, cold = false }: { key?: Uint8Array | null; cold?: boolean } = {},
) {
	const feed = localFeed(
		{ flags, groupTypes: {}, cookielessExperiments: {} },
		{
			id: name,
			timezone: "UTC",
			weekStart: "sunday",
			...(key ? { previewKey: encodePreviewKey(key) } : {}),
			consent: { required: false, unknown_country: false },
		},
	);
	let feedAsked = 0;
	const options = {
		projectToken: TOKEN,
		host: `https://${name}.plovent.example.com`,
		servedPages: false,
		consent: false as const,
		flagsToken: "phx_local",
		fetch: async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			if (url.pathname === "/v0/flags/local") {
				feedAsked++;
				return Response.json(feed);
			}
			return Response.json({ hasFeatureFlags: true });
		},
	};
	if (!cold) {
		// The feed, had behind an earlier page.
		await (await handle(at("/warm", visitor("warm")), () => new Response("ok"), options)).text();
		await settle();
	}
	return { options, project: name, feedAsked: () => feedAsked };
}

const visitor = (id: string) =>
	`${identityCookieName(TOKEN)}=${encodeURIComponent(serializeIdentityCookie({ distinctId: id, isIdentified: false }))}`;

const at = (path: string, cookie?: string) =>
	new Request(`https://site.example.com${path}`, {
		headers: {
			accept: "text/html",
			"user-agent":
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
			...(cookie ? { cookie } : {}),
		},
	});

const linkTo = (path: string, token: string) =>
	`${path}${path.includes("?") ? "&" : "?"}${PREVIEW_PARAMETER}=${encodeURIComponent(token)}`;

const timingOf = (response: Response) => response.headers.get("server-timing") ?? "";

const editCookieOf = (response: Response) =>
	(response.headers.get("set-cookie") ?? "")
		.split(/,(?=\s*[A-Za-z_]+=)/u)
		.map((one) => one.trim())
		.find((one) => one.startsWith(`${EDIT_COOKIE}=`));

/** A site whose page carries its own policy, with a nonce, and refuses every frame. */
function strictSite() {
	const seen: PageContext[] = [];
	return {
		seen,
		handler: (context: PageContext) => {
			seen.push(context);
			const shown = Object.entries(context.variants)
				.map(([key, variant]) => `${key}=${variant}`)
				.join(" ");
			return new Response(
				`<!doctype html><html><head><script nonce="n0nce">1</script></head><body><plovent-slot data-slot="hero" data-spec="x"><main>${shown || "control"}</main></plovent-slot></body></html>`,
				{
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-security-policy":
							"default-src 'self'; script-src 'self' 'nonce-n0nce'; frame-ancestors 'none'",
						"x-frame-options": "DENY",
						"cache-control": "public, s-maxage=60",
					},
				},
			);
		},
	};
}

const session = (
	project: string,
	over: Partial<Parameters<typeof mintEditSession>[1]> = {},
	key = KEY,
) =>
	mintEditSession(key, {
		project,
		person: "oauth:mia",
		origin: APP,
		flag: "hero",
		variant: "bold",
		expiresAt: Date.now() + 15 * MINUTE,
		...over,
	});

describe("an editor's session", () => {
	it("is kept in the frame's own cookie, its page framed by the app alone, the editor's script in, the variant shown", async () => {
		const { options, project } = await deployment("ed-shown", [experiment(1, "hero", "control")]);
		const token = await session(project);
		const { seen, handler } = strictSite();
		const opened = await handle(at(linkTo("/pricing", token), visitor("ada")), handler, options);
		expect(opened.status).toBe(303);
		expect(new URL(opened.headers.get("location") ?? "").pathname).toBe("/pricing");
		const cookie = editCookieOf(opened) ?? "";
		expect(cookie).toContain(`${EDIT_COOKIE}=${encodeURIComponent(token)}`);
		expect(cookie).toMatch(/HttpOnly; Secure; SameSite=None; Partitioned$/u);
		// No preview link's cookie: the session is kept in the frame alone.
		expect(opened.headers.get("set-cookie")).not.toContain("plovent_preview=");
		const sent = `${visitor("ada")}; ${cookie.split(";")[0]}`;
		const page = await handle(at("/pricing", sent), handler, options);
		const html = await page.text();
		expect(seen[0]?.variants).toEqual({ hero: "bold" });
		expect(html).toContain("<main>hero=bold</main>");
		expect(page.headers.get("content-security-policy")).toBe(
			`default-src 'self'; script-src 'self' 'nonce-n0nce'; frame-ancestors ${APP}`,
		);
		expect(page.headers.has("x-frame-options")).toBe(false);
		expect(html).toContain('<script src="/_p/editor.js" async nonce="n0nce"></script></body>');
		// No preview bar: the app says what is shown.
		expect(html).not.toContain("plovent-preview");
		expect(page.headers.get("cache-control")).toBe("private, no-store");
		expect(page.headers.get("x-robots-tag")).toBe("noindex");
		expect(timingOf(page)).toContain("preview editing");

		// The script, to the session alone, for its origin.
		const script = await handle(at("/_p/editor.js", sent), handler, options);
		expect(script.status).toBe(200);
		expect(script.headers.get("content-type")).toContain("text/javascript");
		expect(script.headers.get("cache-control")).toBe("private, no-store");
		expect(await script.text()).toContain(JSON.stringify(APP));
		expect((await handle(at("/_p/editor.js", visitor("ada")), handler, options)).status).toBe(404);
		// The page as decided where the session names no variant.
		const plain = await session(project, { flag: null, variant: null });
		const asDecided = await handle(
			at("/", `${EDIT_COOKIE}=${encodeURIComponent(plain)}`),
			handler,
			options,
		);
		expect(await asDecided.text()).toContain("<main>control</main>");
		expect(asDecided.headers.get("content-security-policy")).toContain(`frame-ancestors ${APP}`);
	});

	it("shows nothing of a forged, lapsed or another project's session, and forgets its cookie", async () => {
		const { options, project } = await deployment("ed-refused", [experiment(1, "hero", "control")]);
		const { handler } = strictSite();
		for (const token of [
			await session(project, {}, OTHER_KEY),
			await session("another", {}),
			await session(project, { expiresAt: Date.now() - 1000 }),
		]) {
			const page = await handle(
				at("/", `${EDIT_COOKIE}=${encodeURIComponent(token)}`),
				handler,
				options,
			);
			const html = await page.text();
			expect(html).toContain("<main>control</main>");
			expect(html).not.toContain("editor.js");
			expect(page.headers.get("x-frame-options")).toBe("DENY");
			expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
			expect(editCookieOf(page)).toContain("Max-Age=0");
			const script = await handle(
				at("/_p/editor.js", `${EDIT_COOKIE}=${encodeURIComponent(token)}`),
				handler,
				options,
			);
			expect(script.status).toBe(404);
		}
		await settle();
	});
});
