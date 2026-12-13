// An experiment's check for search engines (API.md §5.39): the experiment's
// own warnings, and its pages fetched from a
// fake site as each variant and as Googlebot, only on the project's own
// hosts, within each page's time and size. The project's pages and hosts are
// read from events through DuckDB; nothing here reaches the internet.

import { execFileSync } from "node:child_process";
import { previewKeyFor, readPreview } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import type { Fetcher } from "./crawlers.ts";
import { type Json, project } from "./savedexperiments.fixture.ts";
import {
	bootstrapOf,
	fetchPage,
	pageOf,
	readPage,
	refusalOf,
	SEO_MAX_FETCHES,
	SEO_PAGE_MAX_BYTES,
	siteHostsOf,
} from "./seocheck.ts";
import { ExperimentSeoCheck } from "./seoschema.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DAY = 86_400_000;
const NOW = "2026-11-14T12:00:00Z";
const HOST = "shop.example.com";
const PRICING = `https://${HOST}/pricing`;
const DEPLOYMENT_KEY = new Uint8Array(32).fill(7);
const FLAG = "checkout-copy";

// ---------------------------------------------------------------------------
// Where the check may fetch
// ---------------------------------------------------------------------------

describe("where the check may fetch", () => {
	const hosts = new Set([HOST]);
	const refused = (url: string) => refusalOf(new URL(url), hosts);

	it("fetches the project's own https pages, on the default port", () => {
		expect(refused(PRICING)).toBeNull();
		expect(refused(`https://${HOST}:443/pricing?x=1`)).toBeNull();
		expect(refused(`https://${HOST.toUpperCase()}./pricing`)).toBeNull();
	});

	it("refuses another host, http, another port and credentials", () => {
		expect(refused("https://evil.example.org/")).toMatch(/not one of the project's hosts/);
		expect(refused(`http://${HOST}/`)).toMatch(/https/);
		expect(refused(`https://${HOST}:8443/`)).toMatch(/default port/);
		expect(refused(`https://user:pw@${HOST}/`)).toMatch(/credentials/);
	});

	it("refuses an address in any spelling, and private networks' names, even where recorded", () => {
		const recorded = new Set([
			"127.0.0.1",
			"10.0.0.5",
			"169.254.169.254",
			"[::1]",
			"localhost",
			"intranet",
			"db.internal",
			"printer.local",
		]);
		for (const url of [
			"https://127.0.0.1/",
			"https://2130706433/",
			"https://0x7f000001/",
			"https://10.0.0.5/",
			"https://169.254.169.254/latest/meta-data/",
			"https://[::1]/",
			"https://[::ffff:127.0.0.1]/",
			"https://localhost/",
			"https://intranet/",
			"https://db.internal/",
			"https://printer.local/",
		]) {
			expect(refusalOf(new URL(url), recorded), url).not.toBeNull();
		}
	});

	it("reads the project's own hosts from its setting alone where set, else the deployment's configuration, else what its site's server vouched for", () => {
		const learned = ["www.learned-example.com", "learned-example.com"];
		// The owner's word is the whole of them: nothing configured or learned is added to it.
		expect(
			siteHostsOf([" WWW.Example.com. ", "www.example.com"], "cf.example.com", learned),
		).toEqual({ source: "site_hosts", hosts: ["www.example.com"] });
		// Then what whoever runs the deployment configured, and nothing learned beside it.
		expect(siteHostsOf([], "cf.example.com, CF2.example.com,", learned)).toEqual({
			source: "cloudflare_hosts",
			hosts: ["cf.example.com", "cf2.example.com"],
		});
		// Then the hosts the site's own server served a page on, in the order given: the main one first.
		expect(siteHostsOf([], undefined, learned)).toEqual({ source: "learned", hosts: learned });
		expect(siteHostsOf([], "", learned)).toEqual({ source: "learned", hosts: learned });
		expect(siteHostsOf([], undefined)).toEqual({ source: null, hosts: [] });
		expect(siteHostsOf([], " , ", [])).toEqual({ source: null, hosts: [] });
	});

	it("names a page by its origin and path alone", () => {
		expect(pageOf(`${PRICING}?utm_source=x&plan=team#faq`)).toBe(PRICING);
		expect(pageOf(`http://${HOST}/pricing`)).toBeNull();
		expect(pageOf("not a url")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Fetching a page
// ---------------------------------------------------------------------------

const html = (body: string, headers: Record<string, string> = {}, status = 200) =>
	new Response(body, {
		status,
		headers: { "content-type": "text/html; charset=utf-8", ...headers },
	});

const redirect = (to: string, status = 302) =>
	new Response(null, { status, headers: { location: to } });

describe("fetching a page", () => {
	const hosts = new Set([HOST, "www.example.com"]);
	const budget = () => ({ used: 0, max: SEO_MAX_FETCHES });

	it("follows a redirect on the project's hosts, the cookie sent only to the page's own origin", async () => {
		const asked: { url: string; cookie: string | null; agent: string | null; redirect?: string }[] =
			[];
		const fetcher: Fetcher = async (url, init) => {
			const headers = new Headers(init.headers);
			asked.push({
				url,
				cookie: headers.get("cookie"),
				agent: headers.get("user-agent"),
				...(init.redirect ? { redirect: init.redirect } : {}),
			});
			if (url === PRICING) return redirect("https://www.example.com/pricing", 307);
			return html("<title>Pricing</title>");
		};
		const fetched = await fetchPage(fetcher, PRICING, {
			agent: "a PloventSEOCheck/1.0",
			cookie: "plovent_preview=t",
			hosts,
			budget: budget(),
		});
		expect(fetched.failed).toBeNull();
		expect(fetched.final).toBe("https://www.example.com/pricing");
		expect(fetched.hops).toEqual([
			{ url: PRICING, status: 307, location: "https://www.example.com/pricing" },
		]);
		expect(asked).toEqual([
			{
				url: PRICING,
				cookie: "plovent_preview=t",
				agent: "a PloventSEOCheck/1.0",
				redirect: "manual",
			},
			{
				url: "https://www.example.com/pricing",
				cookie: null,
				agent: "a PloventSEOCheck/1.0",
				redirect: "manual",
			},
		]);
	});

	it("never follows a redirect off the project's hosts, nor to an address", async () => {
		for (const target of [
			"https://evil.example.org/steal",
			"https://169.254.169.254/latest/meta-data/",
			"http://shop.example.com/pricing",
			"https://localhost/admin",
		]) {
			const asked: string[] = [];
			const fetcher: Fetcher = async (url) => {
				asked.push(url);
				return url === PRICING ? redirect(target) : html("reached");
			};
			const fetched = await fetchPage(fetcher, PRICING, { agent: "a", hosts, budget: budget() });
			expect(fetched.failed?.code, target).toBe("refused");
			expect(fetched.hops).toHaveLength(1);
			expect(asked, target).toEqual([PRICING]);
		}
	});

	it("refuses a page off the project's hosts before asking anything", async () => {
		const asked: string[] = [];
		const fetcher: Fetcher = async (url) => {
			asked.push(url);
			return html("");
		};
		const fetched = await fetchPage(fetcher, "https://10.0.0.1/", {
			agent: "a",
			hosts: new Set(["10.0.0.1"]),
			budget: budget(),
		});
		expect(fetched.failed?.code).toBe("refused");
		expect(asked).toEqual([]);
	});

	it("stops after five redirects", async () => {
		let n = 0;
		const fetcher: Fetcher = async () => redirect(`${PRICING}?hop=${++n}`);
		const fetched = await fetchPage(fetcher, PRICING, { agent: "a", hosts, budget: budget() });
		expect(fetched.failed?.code).toBe("redirects");
		expect(n).toBe(6);
	});

	it("gives up on a page that does not answer in time", async () => {
		let aborted = false;
		const fetcher: Fetcher = (_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			});
		const started = Date.now();
		const fetched = await fetchPage(fetcher, PRICING, {
			agent: "a",
			hosts,
			budget: budget(),
			timeoutMs: 50,
		});
		expect(fetched.failed?.code).toBe("timeout");
		expect(aborted).toBe(true);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it("gives up on a body that trickles past its time, even where the fetcher ignores the signal", async () => {
		const fetcher: Fetcher = async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("<title>slow"));
						// Never closed.
					},
				}),
				{ headers: { "content-type": "text/html" } },
			);
		const fetched = await fetchPage(fetcher, PRICING, {
			agent: "a",
			hosts,
			budget: budget(),
			timeoutMs: 50,
		});
		expect(fetched.failed?.code).toBe("timeout");
	});

	it("reads the first 1 MiB of a page, and no more", async () => {
		let pulled = 0;
		const chunk = new TextEncoder().encode(`${"x".repeat(65_535)}\n`);
		const fetcher: Fetcher = async () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						pulled += chunk.byteLength;
						controller.enqueue(chunk);
					},
				}),
				{ headers: { "content-type": "text/html" } },
			);
		const fetched = await fetchPage(fetcher, PRICING, { agent: "a", hosts, budget: budget() });
		expect(fetched.failed).toBeNull();
		expect(fetched.truncated).toBe(true);
		expect(fetched.html?.length).toBe(SEO_PAGE_MAX_BYTES);
		// The stream was cancelled, not drained: a few chunks past the cap at most.
		expect(pulled).toBeLessThan(SEO_PAGE_MAX_BYTES + 4 * chunk.byteLength);
	});

	it("reads no page that is not HTML, and asks no more than the check's budget", async () => {
		const fetcher: Fetcher = async () =>
			new Response("{}", { headers: { "content-type": "application/json" } });
		expect(
			(await fetchPage(fetcher, PRICING, { agent: "a", hosts, budget: budget() })).failed?.code,
		).toBe("not_html");
		const spent = { used: SEO_MAX_FETCHES, max: SEO_MAX_FETCHES };
		const fetched = await fetchPage(fetcher, PRICING, { agent: "a", hosts, budget: spent });
		expect(fetched.failed?.code).toBe("budget");
		expect(spent.used).toBe(SEO_MAX_FETCHES);
	});
});

// ---------------------------------------------------------------------------
// Reading a page
// ---------------------------------------------------------------------------

describe("reading a page", () => {
	it("reads what it says to search engines, and runs none of its scripts", () => {
		const read = readPage(
			`<!doctype html><html><head>
			<title>  Pricing  for
			teams </title>
			<meta name="Description" content="Plans for teams">
			<meta name="robots" content="NOINDEX, follow">
			<link rel="alternate canonical" href="/pricing#top">
			<script type="application/ld+json">{"name":"Team","@type":"Product"}</script>
			<script>globalThis.ran = true; window.__PLOVENT_BOOTSTRAP__={"response":{"flags":{"x":{"variant":"test","note":"}{\\""}}}};more()</script>
			</head><body><template><h1>not this</h1></template><h1>Choose <b>a plan</b></h1><h1>second</h1></body></html>`,
			PRICING,
		);
		expect(read).toEqual({
			title: "Pricing for teams",
			h1: "Choose a plan",
			h1_count: 2,
			description: "Plans for teams",
			canonical: PRICING,
			noindex: true,
			structured: ['{"@type":"Product","name":"Team"}'],
			jsonld: [{ "@type": "Product", name: true }],
			jsonld_errors: [],
			hreflang: [],
			bootstrap: { response: { flags: { x: { variant: "test", note: '}{"' } } } },
		});
		expect((globalThis as { ran?: boolean }).ran).toBeUndefined();
	});

	it("reads no bootstrap that is not JSON", () => {
		expect(bootstrapOf("window.__PLOVENT_BOOTSTRAP__=fetch('/x');")).toBeNull();
		expect(bootstrapOf('window.__PLOVENT_BOOTSTRAP__={"a":1')).toBeNull();
		expect(bootstrapOf('window.__PLOVENT_BOOTSTRAP__={"a":(1)};')).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// The check, through the API
// ---------------------------------------------------------------------------

/** A page as a site writes it. */
interface Page {
	title?: string;
	h1?: string;
	description?: string;
	canonical?: string | null;
	noindex?: boolean;
	ld?: Json;
	/** The variant the head's bootstrap gives the flag. */
	bootstrap?: string;
}

const written = (page: Page = {}) => {
	const canonical = page.canonical === undefined ? PRICING : page.canonical;
	return `<!doctype html><html><head><title>${page.title ?? "Pricing"}</title>
<meta name="description" content="${page.description ?? "Plans for teams"}">
${page.noindex ? '<meta name="robots" content="noindex">' : ""}
${canonical === null ? "" : `<link rel="canonical" href="${canonical}">`}
<script type="application/ld+json">${JSON.stringify(page.ld ?? { "@type": "Product", name: "Team" })}</script>
${
	page.bootstrap
		? `<script>window.__PLOVENT_BOOTSTRAP__=${JSON.stringify({ response: { flags: { [FLAG]: { enabled: true, variant: page.bootstrap } } } })};</script>`
		: ""
}
</head><body><h1>${page.h1 ?? "Pricing"}</h1></body></html>`;
};

/** Who asked the fake site: a variant by its preview cookie, Googlebot, or a visitor of their own. */
type Asker = string;

interface SiteRequest {
	url: string;
	asker: Asker;
}

/**
 * A site behind `@plovent/worker`, as far as the check sees it: a preview's
 * cookie checked with the project's key and the variant shown, said in
 * `Server-Timing`; Googlebot is a bot, its flags `bot`. `answer` writes each
 * page; `worker: false` is a site with no Worker in front.
 */
function site(
	answer: (asked: SiteRequest) => Response,
	given: { worker?: boolean; now?: () => number } = {},
) {
	const asked: SiteRequest[] = [];
	const fetch: Fetcher = async (url, init) => {
		const headers = new Headers(init.headers);
		const agent = headers.get("user-agent") ?? "";
		expect(agent).toContain("PloventSEOCheck/1.0");
		let asker: Asker = "visitor";
		let preview: string | undefined;
		if (agent.includes("Googlebot")) asker = "googlebot";
		const cookie = /plovent_preview=([^;]+)/.exec(headers.get("cookie") ?? "")?.[1];
		if (cookie) {
			const key = await previewKeyFor(DEPLOYMENT_KEY, "test");
			const now = given.now?.() ?? Date.parse(NOW);
			const grant = await readPreview(key, "test", decodeURIComponent(cookie), now);
			if (typeof grant === "string") preview = grant;
			else {
				asker = grant.variant;
				preview = "shown";
			}
		}
		asked.push({ url, asker });
		const response = answer({ url, asker });
		if (given.worker === false) return response;
		const timing = `plovent;dur=1.0;desc="flags ${asker === "googlebot" ? "bot" : "local"}${preview ? `, preview ${preview}` : ""}"`;
		const out = new Response(response.body, response);
		out.headers.append("server-timing", timing);
		if (preview === "shown") out.headers.set("x-robots-tag", "noindex");
		return out;
	};
	return { fetch, asked };
}

const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

/** The project's events: its pages viewed with the flag, and a host barely seen. */
function events(now: number): Made[] {
	const made: Made[] = [];
	for (let i = 0; i < 60; i++) {
		made.push({
			person: `p${i}`,
			event: "$pageview",
			at: at(now - (i % 20) * DAY - 3_600_000),
			properties: {
				$current_url: `${PRICING}?utm_source=ad${i % 3}`,
				$host: HOST,
				[`$feature/${FLAG}`]: i % 2 ? "test" : "control",
			},
		});
	}
	for (let i = 0; i < 30; i++) {
		made.push({
			person: `q${i}`,
			event: "$feature_flag_called",
			at: at(now - (i % 20) * DAY - 7_200_000),
			properties: {
				$current_url: `https://${HOST}/checkout#pay`,
				$host: HOST,
				$feature_flag: FLAG,
				$feature_flag_response: "test",
			},
		});
	}
	// Barely seen: under 1% of page views, so never among the hosts a refusal suggests.
	made.push({
		person: "x",
		event: "$pageview",
		at: at(now - DAY),
		properties: { $current_url: "https://evil.example.org/", $host: "evil.example.org" },
	});
	// Another flag's page.
	for (let i = 0; i < 100; i++) {
		made.push({
			person: `o${i}`,
			event: "$pageview",
			at: at(now - DAY),
			properties: { $current_url: `https://${HOST}/about`, $host: HOST },
		});
	}
	return made;
}

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/**
 * A project with the events, the fake site and the deployment's key, at
 * `NOW`, naming `HOST` as its site's (`site_hosts`) unless `hosts` says
 * otherwise: `false` for a project that names none.
 */
function setup(
	answer: (asked: SiteRequest) => Response,
	given: {
		worker?: boolean;
		previewKey?: boolean;
		made?: Made[];
		hosts?: string[] | false;
		env?: Record<string, string>;
	} = {},
) {
	const now = Date.parse(NOW);
	const { engine, done } = madeEngine(given.made ?? events(now));
	cleanups.push(done);
	const clock = { now: () => now };
	const fake = site(answer, { ...given, now: () => clock.now() });
	const p = project({
		now: NOW,
		env: { PROJECT_TOKEN: "phc_seo", ...given.env },
		options: {
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			seoFetch: fake.fetch,
			...(given.previewKey === false ? {} : { previewKey: async () => DEPLOYMENT_KEY }),
		},
	});
	// The memory store takes the setting at once.
	if (given.hosts !== false) {
		void p.flags.changeProjectSettings({ site_hosts: given.hosts ?? [HOST] }, 0);
	}
	clock.now = () => p.clock.now;
	/** An experiment launched `days` ago, the clock then put back to now. */
	const launched = async (days = 10, body: Json = {}) => {
		p.clock.now = now - days * DAY;
		const made = await p.create({ name: "Checkout copy", feature_flag_key: FLAG, ...body });
		const launch = await p.action(made.id, "launch");
		expect(launch.status, JSON.stringify(launch.body)).toBe(200);
		p.clock.now = now;
		return made;
	};
	const check = async (id: number | null, body: Json = {}) => {
		const answered = await p.call(
			"POST",
			id === null ? "/v0/experiments/seo_check" : `/v0/experiments/${id}/seo_check`,
			body,
		);
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		return v.parse(ExperimentSeoCheck, answered.body);
	};
	return { ...p, ...fake, launched, check };
}

const codes = (answer: { findings: { code: string; variant: string | null }[] }) =>
	answer.findings.map((finding) => `${finding.code}:${finding.variant ?? ""}`).sort();

describe.skipIf(!hasDuckDb())("an experiment's check for search engines", () => {
	it("finds nothing where every variant keeps the control's canonical and Googlebot is shown the control", async () => {
		const s = setup(({ asker }) =>
			html(written({ bootstrap: asker === "googlebot" ? undefined : asker })),
		);
		const made = await s.launched();
		const answer = await s.check(made.id);
		expect(answer.findings).toEqual([]);
		expect(answer.ok).toBe(true);
		// Its busiest pages, without query or fragment; a host the project does not name never fetched.
		expect(answer.experiments).toEqual([
			{
				id: made.id,
				name: "Checkout copy",
				feature_flag_key: FLAG,
				status: "running",
				days_running: 10,
				pages: [PRICING, `https://${HOST}/checkout`],
			},
		]);
		// Each page as each variant and as Googlebot: three requests a page.
		expect(answer.fetches).toBe(6);
		expect(s.asked.map((one) => `${one.asker} ${one.url}`).sort()).toEqual(
			[
				`control ${PRICING}`,
				`test ${PRICING}`,
				`googlebot ${PRICING}`,
				`control https://${HOST}/checkout`,
				`test https://${HOST}/checkout`,
				`googlebot https://${HOST}/checkout`,
			].sort(),
		);
	});

	it("finds a variant's noindex, its canonical elsewhere, its changed title, h1, description and structured data", async () => {
		const s = setup(({ asker }) =>
			html(
				asker === "test"
					? written({
							noindex: true,
							canonical: `https://${HOST}/pricing-b`,
							title: "Pricing, cheaper",
							h1: "Cheaper",
							description: "Cheaper plans",
							ld: { "@type": "Product", name: "Team", offers: { price: 9 } },
						})
					: written(),
			),
		);
		const made = await s.launched();
		const answer = await s.check(made.id, { urls: [PRICING] });
		expect(answer.ok).toBe(false);
		expect(codes(answer)).toEqual([
			"canonical_mismatch:test",
			"description_changed:test",
			"h1_changed:test",
			"structured_data_changed:test",
			"title_changed:test",
			"variant_noindex:test",
		]);
		const title = answer.findings.find((one) => one.code === "title_changed");
		expect(title).toMatchObject({
			severity: "warning",
			url: PRICING,
			experiment_id: made.id,
			flag: FLAG,
			message: 'The variant changes the `<title>`: "Pricing" to "Pricing, cheaper".',
		});
		expect(answer.findings[0]?.severity).toBe("error");
		expect(answer.findings.every((one) => one.fix.length > 0)).toBe(true);
	});

	it("reads no noindex into the preview's own header, which the Worker sets", async () => {
		const s = setup(() => html(written()));
		const made = await s.launched();
		expect(codes(await s.check(made.id, { urls: [PRICING] }))).toEqual([]);
	});

	it("finds a variant reached by a permanent redirect with no canonical, and none by a temporary one canonicalised", async () => {
		const permanent = setup(({ asker, url }) =>
			asker === "test" && url === PRICING
				? redirect(`https://${HOST}/pricing-b`, 301)
				: html(written(url.endsWith("-b") ? { canonical: null } : {})),
		);
		const made = await permanent.launched();
		const answer = await permanent.check(made.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual(["canonical_missing:test", "permanent_redirect:test"]);
		expect(answer.findings.find((one) => one.code === "canonical_missing")?.fix).toContain(
			`<link rel="canonical" href="${PRICING}">`,
		);

		const temporary = setup(({ asker, url }) =>
			asker === "test" && url === PRICING
				? redirect(`https://${HOST}/pricing-b`, 302)
				: html(written()),
		);
		const again = await temporary.launched();
		expect(codes(await temporary.check(again.id, { urls: [PRICING] }))).toEqual([]);
	});

	it("finds Googlebot shown a variant, by its bootstrap and by its page", async () => {
		const s = setup(({ asker }) =>
			html(
				asker === "googlebot"
					? written({ bootstrap: "test", title: "Pricing, cheaper" })
					: written({ bootstrap: asker }),
			),
		);
		const made = await s.launched();
		const answer = await s.check(made.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual([
			"googlebot_not_control:googlebot",
			"googlebot_shown_variant:googlebot",
		]);
		expect(answer.ok).toBe(false);
	});

	it("says where Googlebot is refused, or told not to index the page", async () => {
		const refused = setup(({ asker }) =>
			asker === "googlebot" ? html("Forbidden", {}, 403) : html(written()),
		);
		const made = await refused.launched();
		expect(codes(await refused.check(made.id, { urls: [PRICING] }))).toEqual([
			"googlebot_refused:googlebot",
		]);

		const noindex = setup(({ asker }) =>
			html(written(), asker === "googlebot" ? { "x-robots-tag": "noindex" } : {}),
		);
		const again = await noindex.launched();
		const answer = await noindex.check(again.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual(["googlebot_noindex:googlebot"]);
		expect(answer.ok).toBe(true);
	});

	it("warns where no page names a canonical", async () => {
		const s = setup(() => html(written({ canonical: null })));
		const made = await s.launched();
		expect(codes(await s.check(made.id, { urls: [PRICING] }))).toEqual([
			"canonical_missing:control",
		]);
	});

	it("warns at 90 days running", async () => {
		const s = setup(() => html(written()));
		const made = await s.launched(91);
		const answer = await s.check(made.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual(["running_long:"]);
		expect(answer.findings[0]).toMatchObject({ severity: "warning", url: null, variant: null });
		expect(answer.experiments[0]?.days_running).toBe(91);
	});

	it("warns where one arm has held over 90% of the split for 14 days, from when the split last changed", async () => {
		const s = setup(() => html(written()));
		const made = await s.launched(40);
		const now = s.clock.now;
		const split = async (control: number) => {
			const changed = await s.patch(made.id, {
				variants: [
					{ key: "control", rollout_percentage: control },
					{ key: "test", rollout_percentage: 100 - control },
				],
				update_feature_flag_params: true,
			});
			expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		};
		// 95% to control 15 days ago.
		s.clock.now = now - 15 * DAY;
		await split(95);
		s.clock.now = now;
		const held = await s.check(made.id, { urls: [PRICING] });
		expect(codes(held)).toEqual(["arm_held:control"]);
		expect(held.findings[0]?.message).toContain("95% of the split for 15 days");
		// Moved to 92% five days ago: held five days, no warning.
		s.clock.now = now - 5 * DAY;
		await split(92);
		s.clock.now = now;
		expect(codes(await s.check(made.id, { urls: [PRICING] }))).toEqual([]);
		// Fourteen days later, held again.
		s.clock.now = now + 9 * DAY;
		expect(codes(await s.check(made.id, { urls: [PRICING] }))).toEqual(["arm_held:control"]);
	});

	it("refuses pages off the project's hosts, an address among them", async () => {
		const s = setup(() => html(written()));
		const made = await s.launched();
		for (const url of [
			"https://evil.example.org/",
			"https://169.254.169.254/latest/meta-data/",
			"https://localhost/",
			`http://${HOST}/pricing`,
		]) {
			const answered = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {
				urls: [url],
			});
			expect(answered.status, url).toBe(400);
			expect(answered.body.attr).toBe("urls");
		}
		expect(s.asked).toEqual([]);
	});

	it("fetches no host for the events' saying so: a page view names any host, and whoever holds the public token sends it", async () => {
		// Most of the project's page views, as someone else sent them, on a host of theirs.
		const now = Date.parse(NOW);
		const spoofed: Made[] = [
			...events(now),
			...Array.from({ length: 500 }, (_, i) => ({
				person: `s${i}`,
				event: "$pageview",
				at: at(now - DAY),
				properties: {
					$current_url: "https://evil.example.org/pricing",
					$host: "evil.example.org",
					[`$feature/${FLAG}`]: "test",
				},
			})),
		];
		const s = setup(() => html(written()), { made: spoofed });
		const made = await s.launched();
		const refused = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {
			urls: ["https://evil.example.org/pricing"],
		});
		expect(refused.status).toBe(400);
		expect(String(refused.body.detail)).toContain("not one of the project's hosts");
		// Unasked, its own pages alone are read, the busiest of the others' left out.
		const answer = await s.check(made.id);
		expect(answer.experiments[0]?.pages.every((page) => page.startsWith(`https://${HOST}/`))).toBe(
			true,
		);
		expect(s.asked.some((one) => one.url.includes("evil.example.org"))).toBe(false);
	});

	it("refuses where the project names no host, saying which setting to set and what its page views suggest", async () => {
		const s = setup(() => html(written()), { hosts: false });
		const made = await s.launched();
		for (const body of [{}, { urls: [PRICING] }]) {
			const refused = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, body);
			expect(refused.status, JSON.stringify(refused.body)).toBe(409);
			expect(refused.body).toMatchObject({
				code: "no_site_host",
				attr: "site_hosts",
				extra: { setting: "site_hosts", suggested_hosts: [HOST] },
			});
			expect(String(refused.body.detail)).toContain("PATCH /v0/project/settings");
		}
		expect((await s.call("POST", "/v0/experiments/seo_check", {})).status).toBe(409);
		expect(s.asked).toEqual([]);
		// Set, by full access alone, it is fetched; the main host first.
		const agent = (
			await s.call("POST", "/v0/tokens", { label: "agent", scopes: ["agent", "project:write"] })
		).body.token as string;
		const byAgent = await s.call(
			"PATCH",
			"/v0/project/settings",
			{ site_hosts: ["evil.example.org"] },
			agent,
		);
		expect([byAgent.status, byAgent.body.code]).toEqual([403, "agent_no_limits"]);
		const set = await s.call("PATCH", "/v0/project/settings", {
			site_hosts: [` ${HOST.toUpperCase()} `, HOST],
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body.site_hosts).toEqual([HOST]);
		for (const bad of ["https://shop.example.com", "shop.example.com:8443", "*.example.com", "x"]) {
			expect(
				(await s.call("PATCH", "/v0/project/settings", { site_hosts: [bad] })).status,
				bad,
			).toBe(400);
		}
		expect((await s.check(made.id)).findings).toEqual([]);
	});

	it("checks a host the site's own server served a page on, and still refuses one only its page views name", async () => {
		// Most of its page views are on a host someone else sent them for, with its public token.
		const now = Date.parse(NOW);
		const spoofed: Made[] = [
			...events(now),
			...Array.from({ length: 500 }, (_, i) => ({
				person: `s${i}`,
				event: "$pageview",
				at: at(now - DAY),
				properties: {
					$current_url: "https://evil.example.org/pricing",
					$host: "evil.example.org",
					[`$feature/${FLAG}`]: "test",
				},
			})),
		];
		const s = setup(() => html(written()), { hosts: false, made: spoofed });
		const made = await s.launched();
		// Nothing set, configured or vouched for: refused, the events' hosts a suggestion alone.
		const refused = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {});
		expect(refused.status, JSON.stringify(refused.body)).toBe(409);
		expect(refused.body).toMatchObject({
			code: "no_site_host",
			extra: { suggested_hosts: ["evil.example.org", HOST] },
		});
		expect(String(refused.body.detail)).toContain("learned once the site's Worker serves a page");
		expect(s.asked).toEqual([]);
		// Its site's own server counts pages served on its host (`/posthog/served`, the edge's to
		// take): yesterday and today, and a development server's, which is no page to fetch.
		await s.flags.seeSiteHosts([HOST, "localhost:5173"], now - DAY);
		await s.flags.seeSiteHosts([HOST, "preview.example.dev"], now);
		const settings = await s.call("GET", "/v0/project/settings");
		expect(settings.body).toMatchObject({
			site_hosts: [],
			site_hosts_learned: [
				{
					host: HOST,
					first_seen: new Date(now - DAY).toISOString(),
					last_seen: new Date(now).toISOString(),
					days: 2,
				},
				{ host: "preview.example.dev", days: 1 },
			],
			site_hosts_trusted: { source: "learned", hosts: [HOST, "preview.example.dev"] },
		});
		// The check runs, on its own pages alone; the host its page views named most is still refused.
		const answer = await s.check(made.id);
		expect(answer.findings).toEqual([]);
		expect(s.asked.length).toBeGreaterThan(0);
		expect(s.asked.every((one) => one.url.startsWith(`https://${HOST}/`))).toBe(true);
		const evil = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {
			urls: ["https://evil.example.org/pricing"],
		});
		expect(evil.status).toBe(400);
		expect(String(evil.body.detail)).toContain("not one of the project's hosts");
		expect(s.asked.some((one) => one.url.includes("evil.example.org"))).toBe(false);
		// What was learned is read, never set: the setting's request takes neither key.
		for (const key of ["site_hosts_learned", "site_hosts_trusted"]) {
			expect((await s.call("PATCH", "/v0/project/settings", { [key]: [] })).status, key).toBe(400);
		}
		// The owner's word replaces it whole.
		const set = await s.call("PATCH", "/v0/project/settings", {
			site_hosts: ["other.example.net"],
		});
		expect(set.body).toMatchObject({
			site_hosts_learned: [{ host: HOST }, { host: "preview.example.dev" }],
			site_hosts_trusted: { source: "site_hosts", hosts: ["other.example.net"] },
		});
		const other = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, { urls: [PRICING] });
		expect(other.status).toBe(400);
		expect(String(other.body.detail)).toContain("other.example.net");
		// And unset again, a host no page was served on for 30 days counts no more.
		await s.call("PATCH", "/v0/project/settings", { site_hosts: [] });
		expect((await s.check(made.id)).findings).toEqual([]);
		s.clock.now = now + 31 * DAY;
		const lapsed = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {
			urls: [PRICING],
		});
		expect(lapsed.status, JSON.stringify(lapsed.body)).toBe(409);
		expect(lapsed.body.code).toBe("no_site_host");
		expect((await s.call("GET", "/v0/project/settings")).body).toMatchObject({
			site_hosts_learned: [],
			site_hosts_trusted: { source: null, hosts: [] },
		});
	});

	it("falls back to the hosts the deployment says the site is served on, where the project names none", async () => {
		const s = setup(() => html(written()), {
			hosts: false,
			env: { CLOUDFLARE_HOSTS: `www.example.org, ${HOST}` },
		});
		const made = await s.launched();
		expect((await s.check(made.id)).findings).toEqual([]);
		// Its own setting, once it names any, is the whole of them.
		await s.call("PATCH", "/v0/project/settings", { site_hosts: ["other.example.net"] });
		const refused = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {
			urls: [PRICING],
		});
		expect(refused.status).toBe(400);
		expect(String(refused.body.detail)).toContain("other.example.net");
	});

	it("follows no variant's redirect off the project's hosts", async () => {
		const s = setup(({ asker }) =>
			asker === "test" ? redirect("https://evil.example.org/b") : html(written()),
		);
		const made = await s.launched();
		const answer = await s.check(made.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual(["redirect_refused:test"]);
		expect(s.asked.map((one) => one.url)).not.toContain("https://evil.example.org/b");
	});

	it("fetches only Googlebot's page where the deployment signs no preview links", async () => {
		const s = setup(() => html(written()), { previewKey: false });
		const made = await s.launched();
		const answer = await s.check(made.id, { urls: [PRICING] });
		expect(codes(answer)).toEqual(["preview_unavailable:"]);
		expect(s.asked.map((one) => one.asker)).toEqual(["googlebot"]);
	});

	it("says where the site has no Worker in front, or one that showed no preview", async () => {
		const none = setup(() => html(written()), { worker: false });
		const made = await none.launched();
		expect(codes(await none.check(made.id, { urls: [PRICING] }))).toEqual(["no_worker:"]);

		const old = setup(
			() => {
				const out = html(written());
				out.headers.set("server-timing", 'plovent;dur=1.0;desc="flags local"');
				return out;
			},
			{ worker: false },
		);
		const again = await old.launched();
		expect(codes(await old.check(again.id, { urls: [PRICING] }))).toEqual([
			"preview_not_shown:control",
		]);
	});

	it("says where an experiment's pages are not known", async () => {
		// Page views on the project's host, none of them with the flag.
		const made: Made[] = Array.from({ length: 20 }, (_, i) => ({
			person: `p${i}`,
			event: "$pageview",
			at: at(Date.parse(NOW) - DAY),
			properties: { $current_url: PRICING, $host: HOST },
		}));
		const s = setup(() => html(written()), { made });
		const launched = await s.launched();
		expect(codes(await s.check(launched.id))).toEqual(["no_pages:"]);
	});

	it("checks every running experiment, and refuses urls without one", async () => {
		const s = setup(() => html(written()));
		const running = await s.launched();
		s.clock.now = Date.parse(NOW);
		await s.create({ name: "A draft", feature_flag_key: "draft-flag" });
		const answer = await s.check(null);
		expect(answer.experiments.map((one) => one.id)).toEqual([running.id]);
		const refused = await s.call("POST", "/v0/experiments/seo_check", { urls: [PRICING] });
		expect(refused.status).toBe(400);
		expect(refused.body.attr).toBe("urls");
	});

	it("needs query:read beside experiment:read, and answers 404 for no experiment", async () => {
		const s = setup(() => html(written()));
		const made = await s.launched();
		const issued = await s.call("POST", "/v0/tokens", { label: "t", scopes: ["experiment:read"] });
		expect(issued.status, JSON.stringify(issued.body)).toBe(201);
		const token = issued.body.token as string;
		const refused = await s.call("POST", `/v0/experiments/${made.id}/seo_check`, {}, token);
		expect(refused.status).toBe(403);
		expect(s.asked).toEqual([]);
		expect((await s.call("POST", "/v0/experiments/999/seo_check", {})).status).toBe(404);
	});
});
