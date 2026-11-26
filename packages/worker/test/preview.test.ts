/**
 * Preview links in workerd (API.md §5.46): a link's token checked with the project's
 * preview key from the local flags feed, its variant shown whatever the
 * visitor's own, kept by a cookie across the site's pages, never the
 * variant cache's, kept out of search, with a bar to leave it by; a forged
 * or lapsed one ignored, and said so in `Server-Timing`.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import {
	encodePreviewKey,
	localFeed,
	mintPreview,
	PREVIEW_PARAMETER,
	type StoredFlag,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { handle, type PageContext, settle } from "../src/index.ts";
import { PREVIEW_COOKIE } from "../src/preview.ts";

const TOKEN = "phc_preview_test";
const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);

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

/** A site's handler that renders the variants it is told, shareable, and counts the times it is asked. */
function site() {
	const seen: PageContext[] = [];
	return {
		seen,
		handler: (context: PageContext) => {
			seen.push(context);
			const shown = Object.entries(context.variants)
				.map(([key, variant]) => `${key}=${variant}`)
				.join(" ");
			return new Response(
				`<!doctype html><html><head><title>Site</title></head><body><main>${shown || "control"} #${seen.length}</main></body></html>`,
				{
					headers: {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "public, s-maxage=60",
					},
				},
			);
		},
	};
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

const bootstrapOf = (html: string) =>
	JSON.parse(/window\.__PLOVENT_BOOTSTRAP__=(\{.*?\});<\/script>/u.exec(html)?.[1] ?? "null") as {
		distinctId?: string;
		response?: { flags?: Record<string, { value?: unknown }> };
		preview?: Record<string, { value: unknown; reason?: { code: string }; metadata?: unknown }>;
	} | null;

const timingOf = (response: Response) => response.headers.get("server-timing") ?? "";

/** The cookie a response sets, as the next request sends it back. */
const cookieOf = (response: Response) =>
	(response.headers.get("set-cookie") ?? "")
		.split(/,(?=\s*[A-Za-z_]+=)/u)
		.map((one) => one.trim())
		.find((one) => one.startsWith(`${PREVIEW_COOKIE}=`));

const HOUR = 3600_000;

/**
 * A link opened as a browser opens it: answered with a `303` to the page
 * without its query, and the page then asked with the cookie it set (none,
 * for a browser that refuses cookies, or a link that shows nothing).
 */
async function open(
	link: string,
	handler: (context: PageContext) => Response | Promise<Response>,
	options: Parameters<typeof handle>[2],
	{ cookie, refuseCookies = false }: { cookie?: string; refuseCookies?: boolean } = {},
) {
	const redirect = await handle(at(link, cookie), handler, options);
	expect(redirect.status).toBe(303);
	const kept = (cookieOf(redirect) ?? "").split(";")[0] ?? "";
	const location = new URL(redirect.headers.get("location") ?? "");
	const sent = [cookie, refuseCookies ? "" : kept].filter(Boolean).join("; ");
	const page = await handle(
		at(`${location.pathname}${location.search}`, sent || undefined),
		handler,
		options,
	);
	return { redirect, location, kept, page };
}

describe("a preview link", () => {
	it("shows its variant over the visitor's own, written into the page, the bar and its headers", async () => {
		const { options, project } = await deployment("pv-shown", [experiment(1, "hero", "control")]);
		const token = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "bold",
			expiresAt: Date.now() + HOUR,
		});
		const { seen, handler } = site();
		const {
			redirect,
			location,
			page: response,
		} = await open(linkTo("/pricing?plan=team", token), handler, options, {
			cookie: visitor("ada"),
		});
		// The link is answered at once, its token kept in the cookie, and the page asked again
		// without it: never rendered with the token in its address, referrers or history.
		expect(location.href).toBe("https://site.example.com/pricing?plan=team");
		expect(redirect.headers.get("x-robots-tag")).toBe("noindex");
		expect(redirect.headers.get("referrer-policy")).toBe("no-referrer");
		expect(redirect.headers.get("cache-control")).toBe("private, no-store");
		expect(timingOf(redirect)).toContain("preview shown");
		const cookie = cookieOf(redirect);
		expect(cookie).toContain(`${PREVIEW_COOKIE}=${encodeURIComponent(token)}`);
		expect(cookie).toMatch(/Max-Age=3[56]\d\d; HttpOnly; SameSite=Lax; Secure$/u);
		const html = await response.text();
		expect(html).not.toContain(token);
		// The handler renders the variant, though the visitor's own is the control.
		expect(seen[0]?.variants).toEqual({ hero: "bold" });
		expect(html).toContain("<main>hero=bold #1</main>");
		const bootstrap = bootstrapOf(html);
		// Their own flags as decided, the preview beside them, its record as shown, its reason `preview`.
		expect(bootstrap?.distinctId).toBe("ada");
		expect(bootstrap?.response?.flags?.hero?.value).toBe("control-value");
		expect(bootstrap?.preview?.hero?.value).toBe("bold-value");
		expect(bootstrap?.preview?.hero?.reason?.code).toBe("preview");
		expect(bootstrap?.preview?.hero?.metadata).toMatchObject({ variant_key: "bold" });
		// The snapshot the handler may read is the head's.
		expect((await seen[0]?.snapshot())?.preview?.hero?.value).toBe("bold-value");
		// The bar, at the end of the body: the flag, the variant, the way out, and its hide button.
		expect(html).toMatch(
			/<\/main><dialog open id="plovent-preview" aria-label="Plovent preview">.*Previewing <code>hero<\/code> = <code>bold<\/code>.*<a href="\/pricing\?plan=team&amp;__plovent_preview=exit">Exit<\/a>.*<button type="submit" aria-label="Hide the preview bar">.*<\/dialog><\/body>/su,
		);
		expect(response.headers.get("x-robots-tag")).toBe("noindex");
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		// The cookie, once set, is not set again.
		expect(cookieOf(response)).toBeUndefined();
		expect(timingOf(response)).toContain("preview shown");
	});

	it("keeps showing it on the site's other pages by its cookie, and stops at its exit", async () => {
		const { options, project } = await deployment("pv-cookie", [experiment(1, "hero", "control")]);
		const token = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "bold",
			expiresAt: Date.now() + HOUR,
		});
		const { seen, handler } = site();
		const { kept: cookie, page: opened } = await open(linkTo("/", token), handler, options);
		expect(await opened.text()).toContain("<main>hero=bold");
		const next = await handle(at("/pricing", cookie), handler, options);
		expect(await next.text()).toContain("<main>hero=bold");
		expect(timingOf(next)).toContain("preview shown");
		// Kept by the cookie the link set: no cookie again.
		expect(cookieOf(next)).toBeUndefined();
		// The way out: the cookie forgotten, and the same page without the query.
		const exit = await handle(
			at("/pricing?plan=team&__plovent_preview=exit", cookie),
			handler,
			options,
		);
		expect(exit.status).toBe(303);
		expect(exit.headers.get("location")).toBe("https://site.example.com/pricing?plan=team");
		expect(cookieOf(exit)).toMatch(new RegExp(`^${PREVIEW_COOKIE}=; Path=/; Max-Age=0`, "u"));
		const after = await handle(at("/pricing?plan=team"), handler, options);
		expect(await after.text()).toContain("<main>control");
		expect(after.headers.get("x-robots-tag")).toBeNull();
		// A browser that refuses the cookie is sent round once, and shown the page as its own.
		const before = seen.length;
		const refused = await open(linkTo("/", token), handler, options, { refuseCookies: true });
		expect(refused.page.status).toBe(200);
		expect(await refused.page.text()).toContain("<main>control");
		expect(seen.length).toBe(before + 1);
	});

	it("is never served from the variant cache, nor kept in it", async () => {
		const { options, project } = await deployment("pv-cache", [experiment(1, "hero", "bold")]);
		const token = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "bold",
			expiresAt: Date.now() + HOUR,
		});
		const { seen, handler } = site();
		// A visitor shown the variant: their page kept, by its variants.
		await (await handle(at("/landing", visitor("ada")), handler, options)).text();
		await settle();
		const kept = await handle(at("/landing", visitor("grace")), handler, options);
		expect(timingOf(kept)).toContain("variant hit");
		await kept.text();
		expect(seen).toHaveLength(1);
		// The preview of the same variant is rendered, never the kept page, and keeps nothing.
		for (const n of [2, 3]) {
			const previewed = await handle(
				at("/landing", `${visitor("lin")}; ${PREVIEW_COOKIE}=${token}`),
				handler,
				options,
			);
			expect(await previewed.text()).toContain(`<main>hero=bold #${n}</main>`);
			expect(timingOf(previewed)).not.toContain("variant");
			await settle();
		}
		expect(seen).toHaveLength(3);
		// And a preview of a page no one was kept for leaves it unkept.
		await (
			await open(linkTo("/other", token), handler, options, { cookie: visitor("lin") })
		).page.text();
		await settle();
		const first = await handle(at("/other", visitor("ada")), handler, options);
		expect(timingOf(first)).toContain("variant miss");
		await first.text();
		await settle();
	});

	it("shows a draft experiment's variant, its flag still off, and a control as the handler's own page", async () => {
		const { options, project } = await deployment("pv-draft", [
			experiment(1, "hero", "control", { active: false, arms: ["control", "bold", "calm"] }),
		]);
		const { seen, handler } = site();
		const draft = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "calm",
			expiresAt: Date.now() + HOUR,
		});
		const { page: response } = await open(linkTo("/", draft), handler, options);
		const html = await response.text();
		expect(seen[0]?.variants).toEqual({ hero: "calm" });
		expect(bootstrapOf(html)?.preview?.hero?.value).toBe("calm-value");
		expect(timingOf(response)).toContain("preview shown");
		const control = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "control",
			expiresAt: Date.now() + HOUR,
		});
		const { page: shown } = await open(linkTo("/", control), handler, options);
		expect(seen[1]?.variants).toEqual({});
		expect(bootstrapOf(await shown.text())?.preview?.hero?.value).toBe("control-value");
	});

	it("lays its variant over the page's view, a draft's and a control's too, the rest as they are", async () => {
		const { options, project } = await deployment("pv-view", [
			experiment(1, "hero", "control", { active: false, arms: ["control", "bold", "calm"] }),
			experiment(2, "banner", "bold"),
		]);
		const viewed: unknown[] = [];
		const handler = async (context: PageContext) => {
			viewed.push(await context.view());
			return new Response("<!doctype html><html><head></head><body></body></html>", {
				headers: { "content-type": "text/html" },
			});
		};
		for (const variant of ["calm", "control"]) {
			const token = await mintPreview(KEY, {
				project,
				flag: "hero",
				variant,
				expiresAt: Date.now() + HOUR,
			});
			await (
				await open(linkTo("/", token), handler, options, { cookie: visitor("ada") })
			).page.text();
		}
		expect(viewed).toEqual([
			{
				experiments: {
					banner: { variant: "bold", value: "bold-value" },
					hero: { variant: "calm", value: "calm-value" },
				},
			},
			{
				experiments: {
					banner: { variant: "bold", value: "bold-value" },
					hero: { variant: "control", value: "control-value" },
				},
			},
		]);
		// Without a link, the draft is none of the view's.
		await (await handle(at("/", visitor("ada")), handler, options)).text();
		expect(viewed[2]).toEqual({
			experiments: { banner: { variant: "bold", value: "bold-value" } },
		});
	});

	it("waits for the feed on a cold isolate, where a visitor's page would not", async () => {
		const { options, project, feedAsked } = await deployment(
			"pv-cold",
			[experiment(1, "hero", "control")],
			{ cold: true },
		);
		const token = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "bold",
			expiresAt: Date.now() + HOUR,
		});
		const { seen, handler } = site();
		const { redirect, page: response } = await open(linkTo("/", token), handler, options);
		expect(timingOf(redirect)).toContain("preview shown");
		await response.text();
		expect(feedAsked()).toBe(1);
		expect(seen[0]?.variants).toEqual({ hero: "bold" });
		expect(timingOf(response)).toContain("preview shown");
	});

	it("ignores a forged, lapsed or unknown one, the page the visitor's own, and says so", async () => {
		const { options, project } = await deployment("pv-refused", [experiment(1, "hero", "control")]);
		const { seen, handler } = site();
		const cases: Array<[string, string]> = [
			[
				await mintPreview(OTHER_KEY, {
					project,
					flag: "hero",
					variant: "bold",
					expiresAt: Date.now() + HOUR,
				}),
				"preview invalid",
			],
			[
				await mintPreview(KEY, {
					project: "another-project",
					flag: "hero",
					variant: "bold",
					expiresAt: Date.now() + HOUR,
				}),
				"preview invalid",
			],
			[
				await mintPreview(KEY, {
					project,
					flag: "hero",
					variant: "loud",
					expiresAt: Date.now() + HOUR,
				}),
				"preview invalid",
			],
			[
				await mintPreview(KEY, {
					project,
					flag: "nope",
					variant: "bold",
					expiresAt: Date.now() + HOUR,
				}),
				"preview invalid",
			],
			[
				await mintPreview(KEY, {
					project,
					flag: "hero",
					variant: "bold",
					expiresAt: Date.now() - 1000,
				}),
				"preview expired",
			],
			["pv1.garbage", "preview invalid"],
		];
		for (const [token, said] of cases) {
			const before = seen.length;
			const {
				redirect,
				location,
				page: response,
			} = await open(linkTo("/", token), handler, options, {
				cookie: visitor("ada"),
			});
			// Sent to the page without it all the same, with no cookie, and rendered once.
			expect(location.search).toBe("");
			expect(cookieOf(redirect), said).toBeUndefined();
			expect(timingOf(redirect)).toContain(said);
			expect(seen.length).toBe(before + 1);
			const html = await response.text();
			expect(seen[before]?.variants, said).toEqual({});
			expect(html).toContain("<main>control");
			expect(html).not.toContain("plovent-preview");
			expect(bootstrapOf(html)?.preview).toBeUndefined();
			expect(response.headers.get("x-robots-tag")).toBeNull();
			expect(cookieOf(response)).toBeUndefined();
			// Kept in a cookie, it is forgotten.
			const kept = await handle(
				at("/", `${visitor("ada")}; ${PREVIEW_COOKIE}=${encodeURIComponent(token)}`),
				handler,
				options,
			);
			await kept.text();
			expect(cookieOf(kept)).toMatch(new RegExp(`^${PREVIEW_COOKIE}=; Path=/; Max-Age=0`, "u"));
		}
	});

	it("is shown nothing of where the feed carries no preview key", async () => {
		const { options, project } = await deployment(
			"pv-keyless",
			[experiment(1, "hero", "control")],
			{
				key: null,
			},
		);
		const token = await mintPreview(KEY, {
			project,
			flag: "hero",
			variant: "bold",
			expiresAt: Date.now() + HOUR,
		});
		const { seen, handler } = site();
		// Kept, as one not checked yet is, and checked again on each page.
		const { redirect, kept, page: response } = await open(linkTo("/", token), handler, options);
		expect(timingOf(redirect)).toContain("preview unchecked");
		expect(kept).toContain(PREVIEW_COOKIE);
		await response.text();
		expect(seen[0]?.variants).toEqual({});
		expect(timingOf(response)).toContain("preview unchecked");
	});
});
