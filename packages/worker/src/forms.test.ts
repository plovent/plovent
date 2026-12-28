/**
 * Forms posted to the site's own address (`forms.ts`, API.md §5.65): read
 * from a form or a `fetch`, the honeypot and Turnstile token checked (a fake
 * siteverify answering as Cloudflare documents), handed to the deployment as
 * the site's own word, answered with a redirect or JSON, and a person's
 * submission recorded as `form_submitted` with no value of it.
 */

import { SITE_SIGNATURE_HEADER, siteSigned } from "@plovent/edge/sitesigned";
import { describe, expect, it } from "vitest";
import { uuidFrom, variantKeysOf, verifyTurnstile } from "./forms.ts";
import {
	CLIENT_IP_HEADER,
	handle,
	PROXY_HEADER,
	proxyCapture,
	settle,
	SITEVERIFY_URL,
	VISITOR_HEADER,
	type WorkerOptions,
} from "./index.ts";

const TOKEN = "phc_forms";
const HOST = "https://plovent.example";

type Json = Record<string, unknown>;

/** The deployment: what it was handed, and its answer to each submission. */
function deployment(answer: (body: Json) => Response = (body) => accepted(body)) {
	const sent: { path: string; headers: Headers; body: Json; text: string }[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const text = await request.text();
		const body = (() => {
			try {
				return JSON.parse(text) as Json;
			} catch {
				return {};
			}
		})();
		const path = new URL(request.url).pathname;
		sent.push({ path, headers: request.headers, body, text });
		return path === "/posthog/form" ? answer(body) : Response.json({ status: 1 });
	}) as typeof globalThis.fetch;
	return {
		sent,
		fetch,
		intakes: () =>
			sent.filter((one) => one.path === "/posthog/form" && one.body.read_confirmation !== true),
		events: () => sent.filter((one) => one.path === "/posthog/batch/"),
	};
}

const accepted = (body: Json, over: Json = {}) =>
	Response.json({
		status: "accepted",
		id: body.id,
		record: true,
		redirect: null,
		form_name: "Contact",
		fields: Object.keys(body.fields as Json),
		...over,
	});

/** Siteverify, answering as Cloudflare documents: each token once, then `timeout-or-duplicate` unless the same key asks. */
function siteverify(options: { hostname?: string; fail?: number } = {}) {
	const asked: Json[] = [];
	const redeemed = new Map<string, string>();
	let failing = options.fail ?? 0;
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		expect(input as string).toBe(SITEVERIFY_URL);
		const body = JSON.parse(init?.body as string) as Json;
		asked.push(body);
		if (failing-- > 0) return new Response("down", { status: 503 });
		const token = body.response as string;
		if (token === "bad")
			return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
		const by = redeemed.get(token);
		if (by !== undefined && by !== body.idempotency_key)
			return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
		redeemed.set(token, body.idempotency_key as string);
		return Response.json({
			success: true,
			hostname: options.hostname ?? "shop.example.com",
			challenge_ts: "2026-11-18T12:00:00Z",
			"error-codes": [],
		});
	}) as typeof globalThis.fetch;
	return { asked, fetch };
}

function post(
	path: string,
	body: string,
	headers: Record<string, string> = {},
	cf: Json = { country: "DE" },
): Request {
	const request = new Request(`https://shop.example.com${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			origin: "https://shop.example.com",
			referer: "https://shop.example.com/contact?from=nav",
			"sec-fetch-mode": "navigate",
			"cf-connecting-ip": "203.0.113.9",
			"user-agent": "Mozilla/5.0 Chrome/131",
			...headers,
		},
		body,
	});
	Object.defineProperty(request, "cf", { value: cf });
	return request;
}

const json = {
	"content-type": "application/json",
	accept: "application/json",
	"sec-fetch-mode": "cors",
};

const page = () => new Response("page");

function options(
	d: ReturnType<typeof deployment>,
	more: Partial<WorkerOptions> = {},
): WorkerOptions {
	return { projectToken: TOKEN, host: HOST, fetch: d.fetch, consent: false, env: {}, ...more };
}

describe("a form posted without script", () => {
	it("shows a confirmation for a built form without repeating the submission on refresh", async () => {
		const d = deployment((body) =>
			body.read_confirmation === true
				? Response.json({ message: "Welcome, <friend>!" })
				: accepted(body, { confirmation: true }),
		);
		const request = post("/_p/f/contact", "name=Ada");
		const response = await handle(request, page, options(d));
		expect(response.status).toBe(303);
		const url = new URL(response.headers.get("location") ?? "", request.url);
		expect(url.href).toBe("https://shop.example.com/_p/f/contact/sent");
		const sent = await handle(new Request(url, { headers: request.headers }), page, options(d));
		expect(sent.status).toBe(200);
		expect(sent.headers.get("cache-control")).toBe("no-store");
		const html = await sent.text();
		expect(html).toContain("Welcome, &lt;friend&gt;!");
		expect(html).toContain('href="/contact?from=nav"');
		expect(html).not.toContain("Ada");
		const refreshed = await handle(new Request(url), page, options(d));
		expect(await refreshed.text()).toContain("Welcome, &lt;friend&gt;!");
		expect(d.intakes()).toHaveLength(1);
	});

	it("prefers a built form's explicit destinations and keeps JSON replies unchanged", async () => {
		const d = deployment((body) => accepted(body, { confirmation: true, redirect: "/done" }));
		const submit = (fields: string) => handle(post("/_p/f/contact", fields), page, options(d));
		expect((await submit("name=Ada")).headers.get("location")).toBe("/done");
		expect((await submit("_next=/custom")).headers.get("location")).toBe("/custom");
		const reply = await handle(post("/_p/f/contact", "{}", json), page, options(d));
		expect(await reply.json()).toEqual({ ok: true, id: expect.any(String) });
	});

	it.each(["spam", "duplicate"])(
		"does not confirm a built form when the Turnstile check failed (%s)",
		async (status) => {
			const d = deployment((body) =>
				accepted(body, { confirmation: true, status, spam: "turnstile", record: false }),
			);
			const response = await handle(post("/_p/f/contact", "name=Ada"), page, options(d));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain("The check did not pass");
		},
	);

	it("is handed over as the site's own word, and the visitor sent on to its _next", async () => {
		const d = deployment();
		const response = await handle(
			post(
				"/_p/f/contact",
				"name=Ada&email=ada%40example.com&_gotcha=&_next=%2Fthanks&topic=a&topic=b",
				{
					"x-plovent-distinct-id": "visitor-1",
				},
			),
			page,
			options(d),
		);
		await settle();
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/thanks");
		const [intake] = d.intakes();
		// Through the binding, no visitor's header: what would make it a visitor's own claim.
		expect(intake?.headers.get(VISITOR_HEADER)).toBeNull();
		expect(intake?.headers.get("cookie")).toBeNull();
		expect(intake?.body).toMatchObject({
			api_key: TOKEN,
			form: "contact",
			agent: false,
			fields: { name: "Ada", email: "ada@example.com", topic: ["a", "b"] },
			checks: { honeypot: false, turnstile: "unchecked" },
			visitor: { distinct_id: "visitor-1", address: "203.0.113.9", country: "DE" },
			page: { url: "https://shop.example.com/contact?from=nav" },
		});
		expect(Object.keys(intake?.body.fields as Json)).not.toContain("_next");
		// Recorded as the visitor's, with no value.
		const [event] = d.events();
		const [sent] = (event?.body.batch ?? []) as Json[];
		expect(sent).toMatchObject({
			event: "form_submitted",
			uuid: intake?.body.id,
			distinct_id: "visitor-1",
			properties: {
				form_id: "contact",
				form_name: "Contact",
				$form_fields: ["name", "email", "topic"],
				$lib: "plovent-forms",
				$process_person_profile: false,
			},
		});
		expect(JSON.stringify(sent)).not.toContain("Ada");
		expect(event?.headers.get(VISITOR_HEADER)).not.toBeNull();
	});

	it("sends the visitor on to a _next or redirect written in any script, percent-encoded", async () => {
		const d = deployment((body) => accepted(body, { redirect: "/merci-beaucoup/é" }));
		const response = await handle(
			post("/_p/f/contact", `name=Ada&_next=${encodeURIComponent("/お礼?ref=café#top")}`),
			page,
			options(d),
		);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/%E3%81%8A%E7%A4%BC?ref=caf%C3%A9#top");
		const fallback = await handle(post("/_p/f/contact", "name=Ada"), page, options(d));
		expect(fallback.headers.get("location")).toBe("/merci-beaucoup/%C3%A9");
	});

	it("never sends the visitor to another site, however _next, the form's redirect or the page's address spells one", async () => {
		const d = deployment();
		for (const next of [
			"/.//evil.example/phish",
			"/%2e//evil.example",
			"/%2E/%2e%2E//evil.example",
			"/a/..//evil.example",
			"/a/..\\\\evil.example",
			"/.\\/evil.example",
			"//evil.example",
			"/\\evil.example",
			"https://evil.example/",
			"javascript:alert(1)",
		]) {
			const response = await handle(
				post("/_p/f/contact", `name=Ada&_next=${encodeURIComponent(next)}`),
				page,
				options(d),
			);
			expect(response.status, next).toBe(303);
			expect(response.headers.get("location"), next).toBe("/contact?from=nav");
		}
		// The form's own redirect is held to the same, and so is the page it came from.
		const redirect = deployment((body) => accepted(body, { redirect: "/.//evil.example" }));
		const own = await handle(post("/_p/f/contact", "name=Ada"), page, options(redirect));
		expect(own.headers.get("location")).toBe("/contact?from=nav");
		for (const referer of [
			"https://shop.example.com//evil.example/x",
			"https://shop.example.com/.//evil.example/x?y=1",
			"https://evil.example/contact",
		]) {
			const from = await handle(post("/_p/f/contact", "name=Ada", { referer }), page, options(d));
			expect(from.headers.get("location"), referer).toBe("/");
			// A refusal's way back is the same address.
			const refused = await handle(
				post("/_p/f/Not%20A%20Form", "name=Ada", { referer }),
				page,
				options(d),
			);
			expect(await refused.text(), referer).toContain('<a href="/">Go back</a>');
		}
		// What only looks like one is a path of the site's.
		const kept = await handle(
			post("/_p/f/contact", `name=Ada&_next=${encodeURIComponent("/thanks//evil.example?to=//x")}`),
			page,
			options(d),
		);
		expect(kept.headers.get("location")).toBe("/thanks//evil.example?to=//x");
	});

	it("goes back to its page where _next is another site's, and makes no event for spam or a visitor who said no", async () => {
		const d = deployment((body) =>
			accepted(
				body,
				body.checks && (body.checks as Json).honeypot
					? { status: "spam", spam: "honeypot", record: false }
					: {},
			),
		);
		const spam = await handle(
			post("/_p/f/contact", "name=bot&_gotcha=x&_next=%2F%2Fevil.example"),
			page,
			options(d),
		);
		await settle();
		expect(spam.status).toBe(303);
		expect(spam.headers.get("location")).toBe("/contact?from=nav");
		expect(((d.intakes()[0]?.body.checks ?? {}) as Json).honeypot).toBe(true);
		expect(d.events()).toHaveLength(0);
		const no = await handle(
			post("/_p/f/contact", "name=Ada", { cookie: `__ph_opt_in_out_${TOKEN}=0` }),
			page,
			options(d),
		);
		await settle();
		expect(no.status).toBe(303);
		expect(d.intakes()).toHaveLength(2);
		expect(d.events()).toHaveLength(0);
	});

	it("says the visitor's answer about advertising, where they gave one, for the conversions destinations", async () => {
		const sentWith = async (cookie?: string) => {
			const d = deployment();
			await handle(
				post("/_p/f/contact", "name=Ada", {
					"x-plovent-distinct-id": "visitor-1",
					...(cookie ? { cookie } : {}),
				}),
				page,
				options(d),
			);
			await settle();
			const [sent] = (d.events()[0]?.body.batch ?? []) as Json[];
			return (sent?.properties ?? {}) as Json;
		};
		expect(await sentWith(`__ph_opt_in_out_${TOKEN}_ads=1`)).toMatchObject({ ad_consent: true });
		expect(await sentWith(`__ph_opt_in_out_${TOKEN}_ads=0`)).toMatchObject({ ad_consent: false });
		expect(await sentWith()).not.toHaveProperty("ad_consent");
	});

	it("is counted cookieless where the visitor is not named", async () => {
		const d = deployment();
		await handle(post("/_p/f/contact", "name=Ada"), page, options(d));
		await settle();
		const [sent] = (d.events()[0]?.body.batch ?? []) as Json[];
		expect(sent).toMatchObject({
			distinct_id: "$posthog_cookieless",
			properties: { $cookieless_mode: true },
		});
	});

	it("tells a visitor when a previous layout would lose answers", async () => {
		const d = deployment(() => Response.json({ code: "form_changed" }, { status: 400 }));
		const result = await handle(post("/_p/f/contact", "email=ada@example.com"), page, options(d));
		expect(result.status).toBe(400);
		expect(await result.text()).toContain("Your answers were not saved");
	});
	it("is refused as the deployment refuses it, in a page with its Retry-After", async () => {
		const d = deployment(() =>
			Response.json({ code: "rate_limited" }, { status: 429, headers: { "retry-after": "120" } }),
		);
		const limited = await handle(post("/_p/f/contact", "name=Ada"), page, options(d));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("120");
		expect(limited.headers.get("content-type")).toContain("text/html");
		expect(await limited.text()).toContain("Too many submissions");
		const fetched = await handle(
			post("/_p/f/contact", JSON.stringify({ name: "Ada" }), json),
			page,
			options(d),
		);
		expect(fetched.status).toBe(429);
		expect(await fetched.json()).toMatchObject({ ok: false, error: "rate_limited" });
	});

	it("from another site, or not posted, is refused before anything is handed over", async () => {
		const d = deployment();
		const cross = await handle(
			post("/_p/f/contact", "a=b", { origin: "https://evil.example" }),
			page,
			options(d),
		);
		expect(cross.status).toBe(403);
		// A page can make its `Origin` null (a sandboxed frame, `no-referrer`), never what the browser says of it.
		for (const origin of ["null", ""]) {
			const framed = await handle(
				post("/_p/f/contact", "a=b", { origin, "sec-fetch-site": "cross-site" }),
				page,
				options(d),
			);
			expect(framed.status, origin).toBe(403);
		}
		const got = await handle(
			new Request("https://shop.example.com/_p/f/contact"),
			page,
			options(d),
		);
		expect(got.status).toBe(405);
		expect(d.intakes()).toHaveLength(0);
		// Off, the path is the site's own.
		const off = await handle(
			post("/_p/f/contact", "a=b"),
			page,
			options(d, { forms: false, firstParty: false }),
		);
		expect(await off.text()).toBe("page");
		// No way to the deployment: said, nothing lost silently.
		const none = await handle(post("/_p/f/contact", "a=b"), page, {
			projectToken: TOKEN,
			consent: false,
			env: {},
		});
		expect(none.status).toBe(503);
	});
});

describe("a form posted with no origin to go by", () => {
	it("is taken from the site's own page under `Referrer-Policy: no-referrer`, and from what is no browser", async () => {
		const d = deployment();
		// A form's POST from a page that sends no referrer says `Origin: null`, the site's own too.
		for (const site of ["same-origin", "same-site", "none"]) {
			const own = await handle(
				post("/_p/f/contact", "name=Ada&_next=%2Fthanks", {
					origin: "null",
					referer: "",
					"sec-fetch-site": site,
				}),
				page,
				options(d),
			);
			expect(own.status, site).toBe(303);
			expect(own.headers.get("location"), site).toBe("/thanks");
		}
		// A browser that says nothing of the site, and a server's own request.
		const old = await handle(
			post("/_p/f/contact", "name=Ada", { origin: "null" }),
			page,
			options(d),
		);
		expect(old.status).toBe(303);
		const server = await handle(
			new Request("https://shop.example.com/_p/f/contact", {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify({ name: "Ada" }),
			}),
			page,
			options(d),
		);
		expect(server.status).toBe(200);
		expect(d.intakes()).toHaveLength(5);
	});
});

describe("a form posted by fetch", () => {
	it("is answered JSON: ok with its id, a refused Turnstile token said for the widget to reset", async () => {
		const d = deployment((body) =>
			(body.checks as Json).turnstile === "failed"
				? accepted(body, { status: "spam", spam: "turnstile", record: false })
				: accepted(body),
		);
		const verify = siteverify();
		const settings = options(d, {
			forms: { turnstileSecret: "0x-secret", siteverify: verify.fetch },
		});
		const ok = await handle(
			post("/_p/f/contact", JSON.stringify({ name: "Ada", "cf-turnstile-response": "good" }), json),
			page,
			settings,
		);
		expect(ok.status).toBe(200);
		const answered = (await ok.json()) as Json;
		expect(answered).toMatchObject({ ok: true });
		expect(answered.id).toBe(await uuidFrom(`turnstile\0${TOKEN}\0contact\0good`));
		// Asked with the visitor's address and the submission's id as its idempotency key.
		expect(verify.asked[0]).toEqual({
			secret: "0x-secret",
			response: "good",
			remoteip: "203.0.113.9",
			idempotency_key: answered.id,
		});
		const bad = await handle(
			post("/_p/f/contact", JSON.stringify({ name: "x", "cf-turnstile-response": "bad" }), json),
			page,
			settings,
		);
		expect(bad.status).toBe(403);
		expect(await bad.json()).toMatchObject({ ok: false, error: "turnstile_failed" });
		expect(((d.intakes()[1]?.body.checks ?? {}) as Json).turnstile_errors).toEqual([
			"invalid-input-response",
		]);
	});

	it("multipart too, its files left behind", async () => {
		const d = deployment();
		const form = new FormData();
		form.set("name", "Ada");
		form.set("cv", new File(["%PDF"], "cv.pdf"));
		const request = new Request("https://shop.example.com/_p/f/contact", {
			method: "POST",
			headers: { accept: "application/json", origin: "https://shop.example.com" },
			body: form,
		});
		const response = await handle(request, page, options(d));
		expect(response.status).toBe(200);
		expect(d.intakes()[0]?.body.fields).toEqual({ name: "Ada" });
	});
});

describe("Turnstile at siteverify", () => {
	const check = (token: string | undefined, verify: ReturnType<typeof siteverify>, key = "k-1") =>
		verifyTurnstile(
			token,
			{ secret: "s", address: "203.0.113.9", idempotencyKey: key, host: "shop.example.com" },
			verify.fetch,
		);

	it("passes once: a replay with another key is refused, the same key asking again is the same check", async () => {
		const verify = siteverify();
		expect(await check("t1", verify, "k-1")).toEqual({ turnstile: "passed" });
		expect(await check("t1", verify, "k-1")).toEqual({ turnstile: "passed" });
		expect(await check("t1", verify, "k-2")).toEqual({
			turnstile: "failed",
			errors: ["timeout-or-duplicate"],
		});
	});

	it("refuses a token solved on another site, one too long, and none; and tries twice before saying unchecked", async () => {
		expect(await check("t", siteverify({ hostname: "evil.example" }))).toEqual({
			turnstile: "failed",
			errors: ["hostname-mismatch"],
		});
		// The site's www. is the site.
		expect(await check("t", siteverify({ hostname: "www.shop.example.com" }))).toEqual({
			turnstile: "passed",
		});
		expect((await check("x".repeat(2049), siteverify())).turnstile).toBe("failed");
		expect(await check(undefined, siteverify())).toEqual({ turnstile: "missing" });
		const flaky = siteverify({ fail: 1 });
		expect(await check("t", flaky)).toEqual({ turnstile: "passed" });
		expect(flaky.asked.map((one) => one.idempotency_key)).toEqual(["k-1", "k-1"]);
		expect(await check("t", siteverify({ fail: 2 }))).toEqual({
			turnstile: "unchecked",
			errors: ["siteverify-unavailable"],
		});
	});

	it("makes the same token the same submission, which the deployment takes once", async () => {
		const taken = new Set<string>();
		const d = deployment((body) => {
			const again = taken.has(body.id as string);
			taken.add(body.id as string);
			return accepted(body, again ? { status: "duplicate", record: false } : {});
		});
		const settings = options(d, {
			forms: { turnstileSecret: "s", siteverify: siteverify().fetch },
		});
		for (let n = 0; n < 2; n++)
			await handle(post("/_p/f/contact", "name=Ada&cf-turnstile-response=tok"), page, settings);
		await settle();
		const [first, second] = d.intakes();
		expect(first?.body.id).toBe(second?.body.id);
		expect(((second?.body.checks ?? {}) as Json).turnstile).toBe("passed");
		expect(d.events()).toHaveLength(1);
	});

	it("is missing where a form sends no token and the Worker has the secret", async () => {
		const d = deployment();
		await handle(
			post("/_p/f/contact", "name=Ada"),
			page,
			options(d, { env: { TURNSTILE_SECRET_KEY: "s" }, forms: { siteverify: siteverify().fetch } }),
		);
		expect(((d.intakes()[0]?.body.checks ?? {}) as Json).turnstile).toBe("missing");
	});
});

describe("an agent's submission", () => {
	it("goes by its own path with no Turnstile, its signature's check passed on, and is never recorded", async () => {
		const d = deployment((body) => accepted(body, { record: false }));
		const verify = siteverify();
		const response = await handle(
			post(
				"/_p/f/contact/agent",
				JSON.stringify({ name: "Agent of Ada" }),
				{ ...json, origin: "" },
				{
					botManagement: { signedAgent: true, score: 1 },
				},
			),
			page,
			options(d, { forms: { turnstileSecret: "s", siteverify: verify.fetch } }),
		);
		await settle();
		expect(response.status).toBe(200);
		expect(verify.asked).toHaveLength(0);
		expect(d.intakes()[0]?.body).toMatchObject({
			agent: true,
			checks: { turnstile: "unchecked", signed_agent: true },
		});
		expect(d.events()).toHaveLength(0);
	});
});

describe("the way to the deployment", () => {
	it("over the internet carries the proxy secret and the visitor's address; a visitor never reaches the intake through capture", async () => {
		const d = deployment();
		await handle(post("/_p/f/contact", "name=Ada"), page, {
			projectToken: TOKEN,
			host: HOST,
			proxySecret: "phx_secret",
			fetch: d.fetch,
			consent: false,
			env: {},
		});
		const [intake] = d.intakes();
		expect(intake?.headers.get(PROXY_HEADER)).toBe("phx_secret");
		expect(intake?.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.9");
		// Signed under the secret, which a proxy passing a visitor's request on never is.
		const signature = intake?.headers.get(SITE_SIGNATURE_HEADER) ?? null;
		expect(await siteSigned("phx_secret", "/posthog/form", intake?.text ?? "", signature)).toBe(
			true,
		);
		expect(await siteSigned("phx_secret", "/posthog/served", intake?.text ?? "", signature)).toBe(
			false,
		);
		expect(await siteSigned("phx_other", "/posthog/form", intake?.text ?? "", signature)).toBe(
			false,
		);
		const sneaked = await proxyCapture(post("/_p/form", "{}"), {
			firstParty: true,
			fetch: d.fetch,
			host: HOST,
		});
		expect(sneaked?.status).toBe(403);
		expect(d.intakes()).toHaveLength(1);
	});

	it("passes no visitor's signature on with their capture", async () => {
		const d = deployment();
		await proxyCapture(post("/_p/e/", "batch", { [SITE_SIGNATURE_HEADER]: "forged" }), {
			firstParty: true,
			fetch: d.fetch,
			host: HOST,
			proxySecret: "phx_secret",
		});
		const passed = d.sent.find((one) => one.path === "/posthog/e/");
		expect(passed?.headers.get(PROXY_HEADER)).toBe("phx_secret");
		expect(passed?.headers.get(SITE_SIGNATURE_HEADER)).toBeNull();
	});

	it("names the experiments' variants from flags' records", () => {
		expect(
			variantKeysOf({
				hero: { enabled: true, variant: "b", metadata: { variant_key: "b" } },
				plain: { enabled: true, metadata: {} },
			}),
		).toEqual({ hero: "b" });
	});
});
