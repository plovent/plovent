/**
 * An experiment's check for search engines (API.md §5.39), the last part of
 * the internal plan's A7: `POST /v0/experiments/{id}/seo_check`, and
 * `POST /v0/experiments/seo_check` for every running one. Google's rules for
 * testing pages: no cloaking (Googlebot sees what a visitor with nothing
 * kept sees, which Plovent makes the control), `rel=canonical` on a
 * variant's page pointing where the control's does, a temporary redirect
 * (302 or 307) to a variant's own URL and never a permanent one, and tests
 * removed once done.
 *
 * - **The experiment's own**: a warning at 90 days running, and where one arm
 *   has held more than 90% of the split for 14 days and nothing was shipped
 *   (`ship_variant` ends it): its split's last change is read from the
 *   record of changes of its flag.
 * - **Its pages**, those its visitors saw most these 30 days (its flag's
 *   `$feature_flag_called` and the page views carrying `$feature/<flag>`,
 *   their `$current_url` without query or fragment), or the ones asked for:
 *   each fetched as each variant, with a preview link's token in the
 *   `plovent_preview` cookie (`@plovent/flags`' `preview.ts`, shown by
 *   `@plovent/worker`), and once as Googlebot; the variants' pages read
 *   against the control's, and Googlebot's against the control's.
 *
 * The site is fetched by the deployment, so only the project's own pages:
 * `https://` on the default port, a host the project names as its own
 * (`ownHosts`: its `site_hosts` setting, else the hosts the deployment's
 * configuration says its site is served on, else the hosts its site's own
 * server said it served a page on these 30 days), never an address,
 * `localhost` or a private network's name, and each redirect's target held
 * to the same before it is followed. Never a host read from its events:
 * whoever holds the project's public token sends a page view naming any
 * host, so those (`hostsOf`) are only what a refusal suggests the setting
 * may be. Five redirects at most, 5
 * seconds and 1 MiB a page, 60 requests a check. What a page holds is read
 * by parse5 as data, its scripts never run: the Worker's bootstrap is read
 * as JSON.
 */

import {
	type ExperimentRead,
	experimentStatus,
	type FlagStore,
	mintPreview,
	previewKeyFor,
	privateNameRefusal,
	ruleOf,
	type StoredExperiment,
	variantsOf,
} from "@plovent/flags";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import * as v from "valibot";
import type { Fetcher } from "./crawlers.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import { SeoCheckRequest } from "./seoschema.ts";

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Pages checked per experiment unless asked. */
export const SEO_DEFAULT_PAGES = 3;
/** Running experiments checked at once, the oldest first. */
export const SEO_MAX_EXPERIMENTS = 10;
/** Requests to the site in one check, redirects each one. */
export const SEO_MAX_FETCHES = 60;
/** How long one page may take, its redirects and body included. */
export const SEO_PAGE_TIMEOUT_MS = 5_000;
/** What of a page is read: the rest is not. */
export const SEO_PAGE_MAX_BYTES = 1_048_576;
/** Redirects followed for one page. */
export const SEO_MAX_REDIRECTS = 5;
/** Requests in flight at once: a Worker opens six connections at most. */
const AT_ONCE = 4;

/** Days running past which a warning is given. */
export const SEO_LONG_DAYS = 90;
/** An arm's share of the split above which it is held… */
export const SEO_HELD_SHARE = 90;
/** …for this many days, without a ship, for a warning. */
export const SEO_HELD_DAYS = 14;

/** A host is the project's where at least this share of its page views were on it. */
const HOST_MIN_SHARE = 0.01;
const HOSTS_READ = 20;
/** Days of events the pages and hosts are read from. */
const DAYS_READ = 30;

const DAY_MS = 86_400_000;

/** Every request names the check, as a browser would otherwise be told apart from it. */
const MARK = "PloventSEOCheck/1.0";
/** A person's browser, as a variant's page is asked for: the bot filter calls it no bot. */
export const SEO_BROWSER_AGENT = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ${MARK}`;
/** Googlebot Smartphone, the crawler Google indexes with. */
export const SEO_GOOGLEBOT_AGENT = `Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html) ${MARK}`;

/** The cookie `@plovent/worker` reads a preview from. */
const PREVIEW_COOKIE = "plovent_preview";
/** The variant a finding about Googlebot's page names. */
const GOOGLEBOT = "googlebot";

// ---------------------------------------------------------------------------
// Where the check may fetch
// ---------------------------------------------------------------------------

/** Why a URL is not fetched; null where it may be. */
export function refusalOf(url: URL, hosts: ReadonlySet<string>): string | null {
	if (url.protocol !== "https:") return "only `https://` pages are fetched";
	if (url.username !== "" || url.password !== "") return "a page's URL carries no credentials";
	if (url.port !== "") return "only the default port is fetched";
	const name = url.hostname.toLowerCase().replace(/\.$/u, "");
	// An address, a name with no domain or a private network's: never, whoever names it
	// (`@plovent/flags`' `sitehosts.ts`, which holds a host learned to the same).
	const unreachable = privateNameRefusal(name);
	if (unreachable) return unreachable;
	if (!hosts.has(name)) {
		return `${name} is not one of the project's hosts (${[...hosts].join(", ") || "it names none, and its site's server has served no page through its Worker or proxy: set `site_hosts` in the project's settings"})`;
	}
	return null;
}

/** A host as a list of them names it: lower case, no trailing dot. */
const hostNamed = (host: string) => host.trim().toLowerCase().replace(/\.$/u, "");

/** Where a project's own hosts are read from: what names them. */
export type SiteHostsSource = "site_hosts" | "cloudflare_hosts" | "learned";

/** A project's own hosts, the main one first, and what names them: null where nothing does. */
export interface SiteHosts {
	source: SiteHostsSource | null;
	hosts: string[];
}

/**
 * The project's own hosts, the main one first, and where they are read
 * from, the first of these that names any:
 *
 * 1. its `site_hosts` setting, its owner's word, and then nothing else;
 * 2. the hosts the deployment's configuration says its site is served on
 *    (`cloudflare_hosts` in `PROJECTS`, or `CLOUDFLARE_HOSTS`,
 *    comma-separated), which whoever runs the deployment set;
 * 3. the hosts its site's own server said it served a page on these 30 days
 *    (`learned`: `@plovent/flags`' `countedSiteHosts`, written from
 *    `/posthog/served`, which is taken only from the site's server), the
 *    one seen on the most days first.
 *
 * What the deployment fetches a page of, makes a preview link on unasked,
 * and offers the props editor. Never a host its events name, which anyone
 * sends: those (`hostsOf`) are a suggestion alone.
 */
export function siteHostsOf(
	named: readonly string[],
	served: string | undefined,
	learned: readonly string[] = [],
): SiteHosts {
	const listed = (hosts: readonly string[]) => [
		...new Set(hosts.map(hostNamed).filter((host) => host !== "")),
	];
	const set = listed(named);
	if (set.length > 0) return { source: "site_hosts", hosts: set };
	const configured = listed((served ?? "").split(","));
	if (configured.length > 0) return { source: "cloudflare_hosts", hosts: configured };
	const seen = listed(learned);
	return seen.length > 0 ? { source: "learned", hosts: seen } : { source: null, hosts: [] };
}

/** The project's own hosts alone (`siteHostsOf`), as each check reads them. */
export function ownHosts(
	named: readonly string[],
	served: string | undefined,
	learned: readonly string[] = [],
): Set<string> {
	return new Set(siteHostsOf(named, served, learned).hosts);
}

/**
 * The refusal where a page of the site would be fetched, or linked, and the
 * project has no host of its own: how one comes to be known, and the hosts
 * its page views were on (`hostsOf`) as what it may be, for a person to check.
 */
export function noSiteHosts(suggested: ReadonlySet<string>, what: string): ApiError {
	const seen = [...suggested];
	return new ApiError(409, {
		type: "invalid_request",
		code: "no_site_host",
		detail: `The project has no host of its own yet, so ${what}. One is learned once the site's Worker serves a page (\`@plovent/worker\` with the \`Site\` binding or a proxy secret counts the pages it serves); or set \`site_hosts\` in its settings (\`PATCH /v0/project/settings\`, with full access) to the hosts its site is served on, the main one first.${seen.length > 0 ? ` Its page views these 30 days were on ${seen.join(", ")}: set those of them that are its site's.` : ""}`,
		attr: "site_hosts",
		extra: { setting: "site_hosts", suggested_hosts: seen },
	});
}

// ---------------------------------------------------------------------------
// Fetching a page
// ---------------------------------------------------------------------------

/** A redirect followed, or refused. */
export interface Hop {
	url: string;
	status: number;
	location: string;
}

/** A page as fetched: where it ended, how it got there, and what it held. */
export interface Fetched {
	asked: string;
	/** Where it ended: the last URL asked. */
	final: string;
	hops: Hop[];
	status: number | null;
	headers: Headers | null;
	html: string | null;
	truncated: boolean;
	/** What stopped it, where something did. */
	failed: {
		code: "refused" | "budget" | "timeout" | "network" | "redirects" | "not_html";
		detail: string;
	} | null;
}

export interface FetchBudget {
	used: number;
	readonly max: number;
}

class TimedOut extends Error {}

/** `promise`, or `TimedOut` once `signal` aborts. */
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			reject(new TimedOut());
			return;
		}
		const stop = () => reject(new TimedOut());
		signal.addEventListener("abort", stop, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", stop);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", stop);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/** A body's first `max` bytes as text, and whether there was more. */
async function readCapped(
	response: Response,
	max: number,
	signal: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
	if (!response.body) return { text: "", truncated: false };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	try {
		for (;;) {
			const { done, value } = await bounded(reader.read(), signal);
			if (done) break;
			const room = max - size;
			if (value.byteLength > room) {
				chunks.push(value.subarray(0, room));
				size = max;
				truncated = true;
				break;
			}
			chunks.push(value);
			size += value.byteLength;
		}
	} finally {
		if (truncated || signal.aborted) reader.cancel().catch(() => undefined);
	}
	const all = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		all.set(chunk, at);
		at += chunk.byteLength;
	}
	return { text: new TextDecoder().decode(all), truncated };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * A page fetched as `agent`, `cookie` sent only to its own origin, each
 * redirect followed by hand once its target passes `refusalOf`, within the
 * page's time and size and the check's budget of requests.
 */
export async function fetchPage(
	fetcher: Fetcher,
	page: string,
	given: {
		agent: string;
		cookie?: string | undefined;
		hosts: ReadonlySet<string>;
		budget: FetchBudget;
		timeoutMs?: number;
		maxBytes?: number;
		/** What it is asked for: a page's HTML unless said, as `Accept: text/markdown` asks its Markdown. */
		accept?: string;
		/** Any type read, a `robots.txt` or a page's Markdown, where a page's HTML alone is unless said. */
		anyType?: boolean;
	},
): Promise<Fetched> {
	const fetched: Fetched = {
		asked: page,
		final: page,
		hops: [],
		status: null,
		headers: null,
		html: null,
		truncated: false,
		failed: null,
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), given.timeoutMs ?? SEO_PAGE_TIMEOUT_MS);
	const origin = new URL(page).origin;
	try {
		let current = new URL(page);
		for (;;) {
			const refused = refusalOf(current, given.hosts);
			if (refused) {
				fetched.failed = { code: "refused", detail: `${current.href}: ${refused}` };
				return fetched;
			}
			if (given.budget.used >= given.budget.max) {
				fetched.failed = {
					code: "budget",
					detail: `the check's ${given.budget.max} requests to the site are spent`,
				};
				return fetched;
			}
			given.budget.used += 1;
			const headers: Record<string, string> = {
				"user-agent": given.agent,
				accept: given.accept ?? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
			};
			if (given.cookie && current.origin === origin) headers.cookie = given.cookie;
			const response = await bounded(
				fetcher(current.href, {
					method: "GET",
					headers,
					redirect: "manual",
					signal: controller.signal,
				}),
				controller.signal,
			);
			fetched.final = current.href;
			fetched.status = response.status;
			fetched.headers = response.headers;
			const location = response.headers.get("location");
			if (REDIRECTS.has(response.status) && location) {
				response.body?.cancel().catch(() => undefined);
				let next: URL;
				try {
					next = new URL(location, current);
				} catch {
					fetched.failed = { code: "network", detail: `a redirect to ${location}, not a URL` };
					return fetched;
				}
				fetched.hops.push({ url: current.href, status: response.status, location: next.href });
				if (fetched.hops.length > SEO_MAX_REDIRECTS) {
					fetched.failed = {
						code: "redirects",
						detail: `more than ${SEO_MAX_REDIRECTS} redirects`,
					};
					return fetched;
				}
				current = next;
				continue;
			}
			const type = (response.headers.get("content-type") ?? "").toLowerCase();
			if (
				!given.anyType &&
				!type.includes("text/html") &&
				!type.includes("application/xhtml+xml")
			) {
				response.body?.cancel().catch(() => undefined);
				fetched.failed = { code: "not_html", detail: `answered ${type || "no content type"}` };
				return fetched;
			}
			const read = await readCapped(
				response,
				given.maxBytes ?? SEO_PAGE_MAX_BYTES,
				controller.signal,
			);
			fetched.html = read.text;
			fetched.truncated = read.truncated;
			return fetched;
		}
	} catch (error) {
		fetched.failed =
			error instanceof TimedOut || controller.signal.aborted
				? {
						code: "timeout",
						detail: `no answer within ${given.timeoutMs ?? SEO_PAGE_TIMEOUT_MS} ms`,
					}
				: { code: "network", detail: error instanceof Error ? error.message : String(error) };
		return fetched;
	} finally {
		clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// Reading a page
// ---------------------------------------------------------------------------

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

/** What a page says to search engines, read from its HTML. */
export interface PageSignals {
	title: string | null;
	h1: string | null;
	description: string | null;
	/** Its `rel=canonical`, resolved against the page. */
	canonical: string | null;
	/** `noindex` in a `robots` or `googlebot` meta tag. */
	noindex: boolean;
	/** Each JSON-LD block, its keys sorted, or its text where it is not JSON. */
	structured: string[];
	/** `window.__PLOVENT_BOOTSTRAP__`, read as JSON, where the Worker wrote one. */
	bootstrap: Json | null;
}

const attr = (element: Element, name: string): string | null =>
	element.attrs.find((one) => one.name === name)?.value ?? null;

function textOf(node: Node): string {
	if (node.nodeName === "#text") return (node as DefaultTreeAdapterMap["textNode"]).value;
	if ("childNodes" in node) return node.childNodes.map(textOf).join("");
	return "";
}

const squeezed = (text: string) => text.replace(/\s+/gu, " ").trim();

/** JSON with its objects' keys sorted: two blocks the same whatever order they were written in. */
function sortedJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, one]) => `${JSON.stringify(key)}:${sortedJson(one)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const BOOTSTRAP = "window.__PLOVENT_BOOTSTRAP__=";

/** The object after `window.__PLOVENT_BOOTSTRAP__=`, as JSON: its braces matched outside strings. */
export function bootstrapOf(script: string): Json | null {
	const start = script.indexOf(BOOTSTRAP);
	if (start < 0) return null;
	const from = start + BOOTSTRAP.length;
	if (script[from] !== "{") return null;
	let depth = 0;
	let inString = false;
	for (let at = from; at < script.length; at++) {
		const char = script[at];
		if (inString) {
			if (char === "\\") at++;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) {
				try {
					const read = JSON.parse(script.slice(from, at + 1)) as unknown;
					return read !== null && typeof read === "object" && !Array.isArray(read)
						? (read as Json)
						: null;
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

/** What `html`, fetched from `base`, says to search engines. Its scripts are read, never run. */
export function readPage(html: string, base: string): PageSignals {
	const signals: PageSignals = {
		title: null,
		h1: null,
		description: null,
		canonical: null,
		noindex: false,
		structured: [],
		bootstrap: null,
	};
	const walk = (node: Node) => {
		if ("tagName" in node) {
			const element = node;
			switch (element.tagName) {
				case "title":
					signals.title ??= squeezed(textOf(element));
					break;
				case "h1":
					signals.h1 ??= squeezed(textOf(element));
					break;
				case "meta": {
					const name = (attr(element, "name") ?? "").toLowerCase();
					const content = attr(element, "content") ?? "";
					if (name === "description") signals.description ??= squeezed(content);
					if ((name === "robots" || name === "googlebot") && /\b(noindex|none)\b/iu.test(content)) {
						signals.noindex = true;
					}
					break;
				}
				case "link": {
					const rel = (attr(element, "rel") ?? "").toLowerCase().split(/\s+/u);
					const href = attr(element, "href");
					if (rel.includes("canonical") && href !== null && signals.canonical === null) {
						try {
							const url = new URL(href.trim(), base);
							url.hash = "";
							signals.canonical = url.href;
						} catch {
							signals.canonical = href.trim();
						}
					}
					break;
				}
				case "script": {
					const type = (attr(element, "type") ?? "").toLowerCase().trim();
					const text = textOf(element);
					if (type === "application/ld+json") {
						try {
							signals.structured.push(sortedJson(JSON.parse(text)));
						} catch {
							signals.structured.push(squeezed(text));
						}
					} else if (signals.bootstrap === null && text.includes(BOOTSTRAP)) {
						signals.bootstrap = bootstrapOf(text);
					}
					break;
				}
			}
			// A template's content is not the page's.
			if (element.tagName === "template") return;
		}
		if ("childNodes" in node) for (const child of node.childNodes) walk(child);
	};
	walk(parse(html));
	return signals;
}

/** What the Worker's `Server-Timing` says of the page: its flags' way and its preview's. */
export function workerTiming(
	headers: Headers | null,
): { flags?: string; preview?: string; slots?: string } | null {
	const timing = headers?.get("server-timing");
	if (!timing) return null;
	const ours = /(?:^|,)\s*plovent;[^,]*?desc="([^"]*)"/u.exec(timing);
	if (!ours) return null;
	const said: { flags?: string; preview?: string; slots?: string } = {};
	for (const part of (ours[1] ?? "").split(",")) {
		const [name, ...rest] = part.trim().split(" ");
		if (name === "flags") said.flags = rest.join(" ");
		if (name === "preview") said.preview = rest.join(" ");
		// A prerendered page's slots: `<slot> swapped` or `<slot> slot_fragment_missing`, each.
		if (name === "slots") said.slots = rest.join(" ");
	}
	return said;
}

/** Whether a prerendered page's Worker said it had no fragment for `slot`'s variant, so showed its control. */
export function fragmentMissing(timing: { slots?: string } | null, slot: string): boolean {
	const words = (timing?.slots ?? "").split(" ");
	return words.some((word, i) => word === slot && words[i + 1] === "slot_fragment_missing");
}

/** The variant a page's bootstrap gives `flag`, where it gives one. */
function bootstrappedVariant(bootstrap: Json | null, flag: string): string | null {
	const response = bootstrap?.response as Json | undefined;
	const flags = response?.flags as Record<string, Json> | undefined;
	const record = flags?.[flag];
	if (record && typeof record.variant === "string") return record.variant;
	const legacy = (response?.featureFlags as Json | undefined)?.[flag];
	return typeof legacy === "string" ? legacy : null;
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type Severity = "error" | "warning" | "info";

export interface Finding {
	severity: Severity;
	code: string;
	experiment_id: number;
	flag: string;
	url: string | null;
	variant: string | null;
	message: string;
	fix: string;
}

/** What one experiment's check found, and what it fetched. */
interface Checked {
	findings: Finding[];
	pages: string[];
}

type Say = (
	severity: Severity,
	code: string,
	where: { url?: string | null; variant?: string | null },
	message: string,
	fix: string,
) => void;

const SEARCH_FIELDS = [
	["title", "`<title>`", "title_changed"],
	["h1", "first `<h1>`", "h1_changed"],
	["description", "meta description", "description_changed"],
	["structured", "JSON-LD structured data", "structured_data_changed"],
] as const;

const shown = (value: string | null) =>
	value === null ? "none" : `"${value.length > 80 ? `${value.slice(0, 77)}…` : value}"`;

const sameValue = (a: PageSignals, b: PageSignals, field: (typeof SEARCH_FIELDS)[number][0]) =>
	field === "structured"
		? JSON.stringify([...a.structured].sort()) === JSON.stringify([...b.structured].sort())
		: a[field] === b[field];

const PERMANENT = new Set([301, 308]);

/** What a variant's page says against its control's. */
function compareVariant(
	say: Say,
	url: string,
	variant: string,
	control: { fetched: Fetched; page: PageSignals },
	mine: { fetched: Fetched; page: PageSignals },
): void {
	const where = { url, variant };
	if (mine.page.noindex && !control.page.noindex) {
		say(
			"error",
			"variant_noindex",
			where,
			`The variant's page says \`noindex\` where the control's does not: Google may drop the page while it is shown.`,
			"Remove the `robots` `noindex` meta tag from the variant's page.",
		);
	}
	const controlPermanent = new Set(
		control.fetched.hops.filter((hop) => PERMANENT.has(hop.status)).map((hop) => hop.url),
	);
	for (const hop of mine.fetched.hops) {
		if (PERMANENT.has(hop.status) && !controlPermanent.has(hop.url)) {
			say(
				"error",
				"permanent_redirect",
				where,
				`The variant is reached by a ${hop.status} from ${hop.url} to ${hop.location}: a permanent redirect tells Google to index the variant in the page's place.`,
				"Redirect to a variant with a 302 or 307, never a 301 or 308.",
			);
		}
	}
	const redirected = mine.fetched.final !== control.fetched.final;
	const expected = control.page.canonical ?? control.fetched.final;
	if (mine.page.canonical === null) {
		if (redirected || control.page.canonical !== null) {
			say(
				"error",
				"canonical_missing",
				where,
				redirected
					? `The variant is served at ${mine.fetched.final} with no \`rel=canonical\`: Google may index it as a page of its own.`
					: `The variant's page drops the control's \`rel=canonical\` (${control.page.canonical}).`,
				`Add \`<link rel="canonical" href="${expected}">\` to the variant's page.`,
			);
		}
	} else if (mine.page.canonical !== expected) {
		say(
			"error",
			"canonical_mismatch",
			where,
			`The variant's \`rel=canonical\` is ${mine.page.canonical}, the control's ${expected}: Google may index the variant as its own page.`,
			`Point the variant's canonical at ${expected}.`,
		);
	}
	for (const [field, name, code] of SEARCH_FIELDS) {
		if (sameValue(control.page, mine.page, field)) continue;
		say(
			"warning",
			code,
			where,
			field === "structured"
				? `The variant changes the page's ${name}.`
				: `The variant changes the ${name}: ${shown(control.page[field])} to ${shown(mine.page[field])}.`,
			"Allowed, but search results may show either: check it says what the page is, and remove the test once it ends.",
		);
	}
}

/** What Googlebot's page says against the control's. */
function compareGooglebot(
	say: Say,
	url: string,
	flag: string,
	control: { fetched: Fetched; page: PageSignals; key: string },
	bot: { fetched: Fetched; page: PageSignals },
): void {
	const where = { url, variant: GOOGLEBOT };
	const given = bootstrappedVariant(bot.page.bootstrap, flag);
	if (given !== null && given !== control.key) {
		say(
			"error",
			"googlebot_shown_variant",
			where,
			`Googlebot's page carries the variant \`${given}\` of \`${flag}\`: a bot is to be shown the control.`,
			"Update `@plovent/worker`, and check its bot filter is not turned off for this site.",
		);
	}
	if (bot.fetched.final !== control.fetched.final) {
		say(
			"error",
			"googlebot_not_control",
			where,
			`Googlebot ends at ${bot.fetched.final}, the control at ${control.fetched.final}.`,
			"Show bots the control: a visitor that cannot be told apart from one visit to the next gets the default.",
		);
		return;
	}
	const differ = [
		...SEARCH_FIELDS.filter(([field]) => !sameValue(control.page, bot.page, field)).map(
			([, name]) => name,
		),
		...(control.page.canonical === bot.page.canonical ? [] : ["`rel=canonical`"]),
		...(control.page.noindex === bot.page.noindex ? [] : ["`noindex`"]),
	];
	if (differ.length > 0) {
		say(
			"error",
			"googlebot_not_control",
			where,
			`Googlebot's page differs from the control's in its ${differ.join(", ")}: shown other than what a visitor with nothing kept sees, it reads as cloaking.`,
			"Show bots the control's page, as `@plovent/worker` does: check what else serves them otherwise.",
		);
	}
}

// ---------------------------------------------------------------------------
// The experiment's own
// ---------------------------------------------------------------------------

/** A rule's split in a flag as the record keeps it, by variant: null where it holds none. */
function splitIn(flag: unknown, experiment: StoredExperiment): string | null {
	const rules = ((flag as Json | null)?.filters as Json | undefined)?.rules;
	if (!Array.isArray(rules)) return null;
	const rule = (rules as Json[]).find((one) =>
		experiment.flag_rule_id !== null
			? one.id === experiment.flag_rule_id
			: one.experiment_id === experiment.id,
	);
	if (!rule || !Array.isArray(rule.variants)) return null;
	return JSON.stringify(
		(rule.variants as Json[]).map((variant) => [variant.key, variant.weight ?? null]),
	);
}

/** Entries of the record read for when the split last changed. */
const ENTRIES_READ = 20;

/**
 * Since when the rule's split has been what it is: the newest change in the
 * record of changes that changed it, its flag's own (`before`, `after`) or
 * one made through the experiment (`flag_before`, `flag_after`), else the
 * launch. Of the newest 20 changes since the launch: past them, the oldest
 * read, which is no later than the change itself.
 */
async function splitSince(store: FlagStore, read: ExperimentRead): Promise<number> {
	const { experiment, flag } = read;
	const launched = experiment.start_date as number;
	const lists = await Promise.all([
		flag
			? store.activity({
					op: "list",
					query: {
						scope: "FeatureFlag",
						item_id: String(flag.id),
						since: launched,
						limit: ENTRIES_READ,
					},
				})
			: { entries: [], next: null },
		store.activity({
			op: "list",
			query: {
				scope: "Experiment",
				item_id: String(experiment.id),
				since: launched,
				limit: ENTRIES_READ,
			},
		}),
	]);
	const newest = lists
		.flatMap((list) => list.entries)
		.sort((a, b) => b.id - a.id)
		.slice(0, ENTRIES_READ);
	for (const summary of newest) {
		const entry = await store.activity({ op: "get", id: summary.id });
		if (!entry) continue;
		const before = splitIn(entry.flag_before ?? entry.before ?? null, experiment);
		const after = splitIn(entry.flag_after ?? entry.after ?? null, experiment);
		if (after !== null && before !== after) return Math.max(entry.at, launched);
	}
	const more = lists.some((list) => list.next !== null) || newest.length === ENTRIES_READ;
	return more ? Math.max(newest.at(-1)?.at ?? launched, launched) : launched;
}

/** Its days running, and its one arm held over the rest. */
async function checkDuration(
	say: Say,
	store: FlagStore,
	read: ExperimentRead,
	now: number,
): Promise<void> {
	const { experiment } = read;
	if (experiment.start_date === null || experiment.end_date !== null) return;
	const days = Math.floor((now - experiment.start_date) / DAY_MS);
	if (days >= SEO_LONG_DAYS) {
		say(
			"warning",
			"running_long",
			{},
			`It has run ${days} days: Google asks that tests be removed once they have done their work.`,
			"End it, or ship the winner (`update_experiment`, `action` `end` or `ship`), and take the test out of the site.",
		);
	}
	const rule = ruleOf(experiment, read.flag ?? undefined);
	const top = variantsOf(experiment, rule).reduce<{
		key: string;
		rollout_percentage: number;
	} | null>(
		(best, one) => (best === null || one.rollout_percentage > best.rollout_percentage ? one : best),
		null,
	);
	if (!top || top.rollout_percentage <= SEO_HELD_SHARE) return;
	const since = await splitSince(store, read);
	const held = Math.floor((now - since) / DAY_MS);
	if (held >= SEO_HELD_DAYS) {
		say(
			"warning",
			"arm_held",
			{ variant: top.key },
			`\`${top.key}\` has held ${top.rollout_percentage}% of the split for ${held} days and nothing was shipped: a test left at that is a page served two ways for no reason.`,
			`Ship it (\`update_experiment\`, \`action: "ship"\`, \`${top.key}\`), or end the experiment, and take the test out of the site.`,
		);
	}
}

// ---------------------------------------------------------------------------
// The pages and the hosts, from the project's events
// ---------------------------------------------------------------------------

/** What a trend answers, as far as the check reads it. */
type TrendRows = { breakdown?: (string | null)[] | null; other?: boolean; total?: number }[];

function rowsOf(answer: unknown): TrendRows {
	const results = (answer as { results?: { series?: unknown } } | null)?.results;
	return Array.isArray(results?.series) ? (results.series as TrendRows) : [];
}

/** Each breakdown value's total over every series, the "other" row left out. */
function totalsBy(answer: unknown): Map<string, number> {
	const totals = new Map<string, number>();
	for (const row of rowsOf(answer)) {
		const value = row.other ? null : (row.breakdown?.[0] ?? null);
		if (value === null) continue;
		totals.set(value, (totals.get(value) ?? 0) + (row.total ?? 0));
	}
	return totals;
}

/** A page as the check names it: its origin and path, no query, no fragment; null for no `https://` page. */
export function pageOf(raw: string): string | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:") return null;
		return `${url.origin}${url.pathname}`;
	} catch {
		return null;
	}
}

type Ask = (question: WholeQuestion) => Promise<unknown>;

const windowFrom = (now: number) => ({ from: new Date(now - DAYS_READ * DAY_MS).toISOString() });

/**
 * The hosts the project's page views were on these 30 days, the busiest
 * first: each with 1% of them at least, 20 at most. A suggestion of what
 * its `site_hosts` may be, and nothing the deployment acts on: a page view
 * is sent with the project's public token, so anyone names any host in one.
 */
export async function hostsOf(ask: Ask, now: number): Promise<Set<string>> {
	const answer = await ask(
		readQuestion({
			kind: "trend",
			window: windowFrom(now),
			interval: "total",
			series: [{ event: "$pageview" }],
			breakdowns: [{ type: "event", property: "$host" }],
			breakdown_limit: HOSTS_READ,
		}) as WholeQuestion,
	);
	const all = rowsOf(answer).reduce((sum, row) => sum + (row.total ?? 0), 0);
	const hosts = new Set<string>();
	for (const [host, total] of totalsBy(answer)) {
		if (all > 0 && total / all >= HOST_MIN_SHARE) hosts.add(hostNamed(host));
	}
	return hosts;
}

/** The experiment's pages its visitors saw most these 30 days, the busiest first. */
async function pagesOf(ask: Ask, flag: string, now: number): Promise<string[]> {
	const answer = await ask(
		readQuestion({
			kind: "trend",
			window: windowFrom(now),
			interval: "total",
			series: [
				{
					event: "$feature_flag_called",
					filters: [{ type: "event", key: "$feature_flag", operator: "exact", value: flag }],
				},
				{
					event: "$pageview",
					filters: [{ type: "event", key: `$feature/${flag}`, operator: "is_set" }],
				},
			],
			breakdowns: [{ type: "event", property: "$current_url" }],
			breakdown_limit: 25,
		}) as WholeQuestion,
	);
	const pages = new Map<string, number>();
	for (const [raw, total] of totalsBy(answer)) {
		const page = pageOf(raw);
		if (page) pages.set(page, (pages.get(page) ?? 0) + total);
	}
	return [...pages].sort((a, b) => b[1] - a[1]).map(([page]) => page);
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** What the check needs. */
export interface SeoAsked {
	store: FlagStore;
	/** The experiment's id, from the path; none for every running one. */
	id?: string | undefined;
	body: unknown;
	project: string;
	now: number;
	/** A question asked as `/v0/query` asks it. */
	ask: Ask;
	/** The project's own hosts (`ownHosts`): the only ones a page is fetched of. */
	hosts: () => Promise<Set<string>>;
	/** How the site is fetched. */
	fetch: Fetcher;
	/** The deployment's key preview links are signed under; without it, no variant's page is fetched. */
	deploymentKey?: (() => Promise<Uint8Array>) | undefined;
}

/** Runs `work` over `items`, `AT_ONCE` at a time, in order. */
async function pooled<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	const lanes = Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
		while (next < items.length) {
			const at = next++;
			results[at] = await work(items[at] as T);
		}
	});
	await Promise.all(lanes);
	return results;
}

const REACHED = (status: number | null) => status !== null && status >= 200 && status < 300;

/** What a page that could not be read is said as. */
function failedSaid(say: Say, url: string, variant: string, one: Fetched): void {
	const failed = one.failed;
	if (!failed) return;
	const where = { url, variant };
	switch (failed.code) {
		case "refused":
			say(
				"warning",
				one.hops.length > 0 ? "redirect_refused" : "page_refused",
				where,
				one.hops.length > 0
					? `A redirect was not followed: ${failed.detail}.`
					: `Not fetched: ${failed.detail}.`,
				"Only the project's own `https://` hosts are fetched: keep the experiment's pages on them.",
			);
			return;
		case "budget":
			say(
				"info",
				"budget_spent",
				where,
				`Not fetched: ${failed.detail}.`,
				"Check fewer pages or one experiment at a time.",
			);
			return;
		case "not_html":
			say(
				"info",
				"page_not_html",
				where,
				`Not read: ${failed.detail}, not HTML.`,
				"Check a page that answers with HTML.",
			);
			return;
		default:
			say(
				"warning",
				"page_unreachable",
				where,
				`Not read: ${failed.detail}.`,
				"Check the page answers with HTML within 5 seconds, five redirects at most.",
			);
	}
}

/** One experiment's pages, fetched and read. */
async function checkPages(
	say: Say,
	asked: SeoAsked,
	read: ExperimentRead,
	pages: readonly string[],
	hosts: ReadonlySet<string>,
	budget: FetchBudget,
): Promise<void> {
	const { experiment } = read;
	const flag = experiment.feature_flag_key;
	const keys = variantsOf(experiment, ruleOf(experiment, read.flag ?? undefined)).map(
		(one) => one.key,
	);
	const control = keys.includes("control") ? "control" : keys[0];
	if (control === undefined) return;
	const key = asked.deploymentKey
		? await previewKeyFor(await asked.deploymentKey(), asked.project)
		: null;
	if (!key) {
		say(
			"info",
			"preview_unavailable",
			{},
			"This deployment signs no preview links, so no variant's page was fetched: only Googlebot's.",
			"Bind the deployment's COOKIELESS Durable Object, whose key signs preview links.",
		);
	}
	const cookieFor = async (variant: string) =>
		key
			? `${PREVIEW_COOKIE}=${encodeURIComponent(
					await mintPreview(key, {
						project: asked.project,
						flag,
						variant,
						// As short as the check: a token seen by the site is good for minutes.
						expiresAt: asked.now + 10 * 60_000,
					}),
				)}`
			: undefined;
	const cookies = new Map<string, string | undefined>();
	for (const variant of keys) cookies.set(variant, await cookieFor(variant));

	for (const url of pages) {
		const asks = [
			...(key ? keys.map((variant) => ({ variant, agent: SEO_BROWSER_AGENT })) : []),
			{ variant: GOOGLEBOT, agent: SEO_GOOGLEBOT_AGENT },
		];
		const fetched = await pooled(asks, async (one) => ({
			variant: one.variant,
			fetched: await fetchPage(asked.fetch, url, {
				agent: one.agent,
				cookie: one.variant === GOOGLEBOT ? undefined : cookies.get(one.variant),
				hosts,
				budget,
			}),
		}));
		const pagesRead = new Map<string, { fetched: Fetched; page: PageSignals }>();
		for (const { variant, fetched: one } of fetched) {
			if (one.failed) {
				failedSaid(say, url, variant, one);
				continue;
			}
			if (!REACHED(one.status)) {
				say(
					variant === GOOGLEBOT ? "info" : "warning",
					variant === GOOGLEBOT ? "googlebot_refused" : "page_unreachable",
					{ url, variant },
					variant === GOOGLEBOT
						? `Googlebot's request was answered ${one.status}: a firewall may refuse a Googlebot that is not Google's.`
						: `The page answered ${one.status}.`,
					variant === GOOGLEBOT
						? "Check the page with Search Console's URL Inspection, which asks as Google."
						: "Check the page answers 200 for the variant.",
				);
				continue;
			}
			if (one.truncated) {
				say(
					"info",
					"page_truncated",
					{ url, variant },
					"Only the page's first 1 MiB was read.",
					"Keep what search engines read (title, canonical, h1) near the top of the page.",
				);
			}
			pagesRead.set(variant, { fetched: one, page: readPage(one.html ?? "", one.final) });
		}
		const bot = pagesRead.get(GOOGLEBOT);
		if (
			bot?.page.noindex === false &&
			/\b(noindex|none)\b/iu.test(bot.fetched.headers?.get("x-robots-tag") ?? "")
		) {
			say(
				"info",
				"googlebot_noindex",
				{ url, variant: GOOGLEBOT },
				"Googlebot is told by `X-Robots-Tag` not to index the page.",
				"Leave it where the page is not to be found by search; else remove the header.",
			);
		}
		const base = pagesRead.get(control);
		if (!key || !base) continue;
		const baseTiming = workerTiming(base.fetched.headers);
		if (!baseTiming) {
			say(
				"info",
				"no_worker",
				{ url },
				"The page is not served through `@plovent/worker`, so its variants could not be fetched: one decided in the browser is not seen here.",
				"Serve the site through `@plovent/worker`, or check the variants by hand with `preview_url`.",
			);
			continue;
		}
		const shows = (one: { fetched: Fetched }, variant: string) => {
			const timing = workerTiming(one.fetched.headers);
			if (timing?.preview === "shown") return true;
			say(
				"info",
				"preview_not_shown",
				{ url, variant },
				`The site's Worker did not show the preview (${timing?.preview ?? "no preview said"}), so this variant's page was not checked.`,
				"Update `@plovent/worker`: preview links need the version with them, and the local flags feed.",
			);
			return false;
		};
		if (!shows(base, control)) continue;
		for (const variant of keys) {
			const mine = pagesRead.get(variant);
			if (variant === control || !mine || !shows(mine, variant)) continue;
			compareVariant(say, url, variant, base, mine);
		}
		if (
			base.page.canonical === null &&
			keys.every((variant) => (pagesRead.get(variant)?.page.canonical ?? null) === null)
		) {
			say(
				"warning",
				"canonical_missing",
				{ url, variant: control },
				"Neither the control's page nor its variants' name a `rel=canonical`.",
				`Add \`<link rel="canonical" href="${base.fetched.final}">\` to the page, the same for every variant.`,
			);
		}
		if (bot) compareGooglebot(say, url, flag, { ...base, key: control }, bot);
	}
}

/** Whether an experiment's pages are never fetched: another service's flag, or a change made in the browser. */
const pagesUnread = (experiment: StoredExperiment): boolean =>
	experiment.external || experiment.type === "web";

/** The check of one experiment. */
async function checkOne(
	asked: SeoAsked,
	read: ExperimentRead,
	maxPages: number,
	urls: readonly string[] | undefined,
	hosts: Set<string>,
	budget: FetchBudget,
): Promise<Checked> {
	const { experiment } = read;
	const findings: Finding[] = [];
	const say: Say = (severity, code, where, message, fix) =>
		findings.push({
			severity,
			code,
			experiment_id: experiment.id,
			flag: experiment.feature_flag_key,
			url: where.url ?? null,
			variant: where.variant ?? null,
			message,
			fix,
		});
	await checkDuration(say, asked.store, read, asked.now);
	if (pagesUnread(experiment)) {
		say(
			"info",
			"pages_not_checked",
			{},
			experiment.external
				? "Its flag is another service's, which a preview link cannot show: its pages were not fetched."
				: "A web experiment changes the page in the browser, which a fetch does not see: its pages were not fetched.",
			"Check its variants by hand, with Search Console's URL Inspection.",
		);
		return { findings, pages: [] };
	}
	let pages: string[];
	if (urls) {
		pages = [];
		for (const raw of urls) {
			let url: URL;
			try {
				url = new URL(raw);
			} catch {
				throw invalid("invalid_input", `${raw} is not a whole URL`, "urls");
			}
			const refused = refusalOf(url, hosts);
			if (refused) throw invalid("invalid_input", `${raw}: ${refused}`, "urls");
			url.hash = "";
			if (!pages.includes(url.href)) pages.push(url.href);
		}
	} else {
		try {
			pages = (await pagesOf(asked.ask, experiment.feature_flag_key, asked.now))
				.filter((page) => refusalOf(new URL(page), hosts) === null)
				.slice(0, maxPages);
		} catch {
			pages = [];
		}
		if (pages.length === 0) {
			say(
				"info",
				"no_pages",
				{},
				"No page of the project's hosts was seen with its flag these 30 days, so none was fetched.",
				"Send its pages as `urls`.",
			);
		}
	}
	await checkPages(say, asked, read, pages, hosts, budget);
	return { findings, pages };
}

/** `POST /v0/experiments/{id}/seo_check`, and `POST /v0/experiments/seo_check` for every running one. */
export async function checkExperimentSeo(asked: SeoAsked): Promise<Response> {
	const parsed = v.safeParse(SeoCheckRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "an SEO check");
	const { urls, max_pages } = parsed.output;
	if (urls && asked.id === undefined) {
		throw invalid(
			"invalid_input",
			"`urls` are one experiment's pages: send them to `POST /v0/experiments/{id}/seo_check`",
			"urls",
		);
	}
	let reads: ExperimentRead[];
	if (asked.id !== undefined) {
		const id = /^[1-9][0-9]{0,15}$/u.test(asked.id) ? Number(asked.id) : Number.NaN;
		const read = Number.isSafeInteger(id) ? await asked.store.experiments({ op: "get", id }) : null;
		if (!read) throw notFound(`there is no experiment with the id ${asked.id}`);
		reads = [read];
	} else {
		const listed = await asked.store.experiments({ op: "list" });
		const flags = new Map(listed.flags.map((flag) => [flag.id, flag]));
		reads = listed.experiments
			.filter((one) => !one.deleted && !one.archived)
			.map((experiment) => ({
				experiment,
				flag:
					experiment.feature_flag_id === null
						? null
						: (flags.get(experiment.feature_flag_id) ?? null),
				saved: [],
				holdout: null,
			}))
			.filter(
				(read) =>
					experimentStatus(read.experiment, ruleOf(read.experiment, read.flag ?? undefined)) ===
					"running",
			)
			.sort((a, b) => (a.experiment.start_date ?? 0) - (b.experiment.start_date ?? 0))
			.slice(0, SEO_MAX_EXPERIMENTS);
	}
	const hosts = await asked.hosts();
	// A page would be fetched, and the project names no host to fetch one of: said, with what to
	// set, where it would else answer that nothing was found on pages it never read.
	if (hosts.size === 0 && reads.some(({ experiment }) => !pagesUnread(experiment))) {
		throw noSiteHosts(
			await hostsOf(asked.ask, asked.now).catch(() => new Set<string>()),
			"no page of its experiments is fetched",
		);
	}
	const budget: FetchBudget = { used: 0, max: SEO_MAX_FETCHES };
	const experiments: Json[] = [];
	const findings: Finding[] = [];
	for (const read of reads) {
		const checked = await checkOne(
			asked,
			read,
			max_pages ?? SEO_DEFAULT_PAGES,
			urls,
			hosts,
			budget,
		);
		const { experiment } = read;
		experiments.push({
			id: experiment.id,
			name: experiment.name,
			feature_flag_key: experiment.feature_flag_key,
			status: experimentStatus(experiment, ruleOf(experiment, read.flag ?? undefined)),
			days_running:
				experiment.start_date === null
					? null
					: Math.floor(((experiment.end_date ?? asked.now) - experiment.start_date) / DAY_MS),
			pages: checked.pages,
		});
		findings.push(...checked.findings);
	}
	const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
	findings.sort((a, b) => order[a.severity] - order[b.severity]);
	return json({
		ok: !findings.some((finding) => finding.severity === "error"),
		checked_at: new Date(asked.now).toISOString(),
		experiments,
		findings,
		fetches: budget.used,
	});
}
