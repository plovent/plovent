/**
 * Telling a bot's events from a person's at capture (API.md §4.9): what each
 * event and its request say of who sent it, and so whether capture leaves
 * it out, keeps it marked, or keeps it as it came.
 *
 * ## What is read
 *
 * 1. **The user agent.** One that names a crawler, an AI agent's fetcher,
 *    an automated browser or an HTTP library says what it is: no person's
 *    browser says Googlebot, HeadlessChrome or curl. And one no browser
 *    sends, a contradiction only a hand-built string has, looks like a bot.
 * 2. **The request's headers.** A browser's capture request carries
 *    `Accept-Language` and, in Chromium and Firefox, `Sec-Fetch-Mode`; a
 *    script often sends neither. Client Hints that name HeadlessChrome say
 *    what the user agent may have hidden.
 * 3. **What the page saw** (`$bot_signals`, which `@plovent/browser` sends
 *    only where it saw any): `navigator.webdriver`, an automation
 *    framework's globals, a headless brand in Client Hints, no languages.
 *    posthog-js's own verdict, `$browser_type: "bot"`, which it sends where
 *    the site told it to keep bots, is read as the site's: kept, marked.
 * 4. **The network.** A cloud's or a host's, where scrapers run; and where
 *    VPNs, Private Relay and corporate gateways send people out too, so it
 *    never marks an event alone.
 * 5. **Cloudflare's verdict**, where the zone has Bot Management: a
 *    verified bot, or a score that says automated.
 *
 * Bursts from one client, the fifth thing Rybbit reads, are the rate limits'
 * (`limits.ts`): what they refuse is counted in the same audit, not judged
 * twice here.
 *
 * ## What is done
 *
 * Precision over recall: leaving out a person's events loses data no one
 * can get back, keeping a bot's costs a filter. So only a request that says
 * what it is is left out (`certain`): a bot's or an automated browser's user
 * agent, or Client Hints', an HTTP library's from a browser's library, or
 * Cloudflare's verified bot. Everything else that looks like a bot is kept
 * and marked, once its signs add up to `MARK_SCORE`: a contradiction in the
 * user agent, or the page's own signs, alone; the headers and the network
 * only together, and the network's at most `NETWORK_MAX` of it, so a VPN's
 * or a proxy's never marks an event without a sign from the browser itself.
 *
 * Only a browser library's events are read by their request: a server's
 * or an app's SDK sends from a server or an app, whose user agent, headers
 * and network are its own, never its visitor's. Their events are read only
 * by the user agent they forward (`$raw_user_agent`), and only marked, as
 * posthog-node marks a bot's page view when told to keep them. A request
 * passed on by a proxy over the internet (`X-Forwarded-For` naming another
 * address before Cloudflare's, or a user agent not the event's) has the
 * proxy's headers and network, so only the event is read.
 */

import { isRelayNetwork, RELAY_ASNS, type VisitorNetwork } from "@plovent/cookieless/portable";
import type { WireEvent } from "@plovent/wire-posthog";

/** Why capture left out or marked an event; the first of an event's is the one it is counted under. */
export type BotReason =
	// Certain: the request says what it is.
	| "cloudflare_verified_bot"
	| "ua_bot"
	| "ua_ai_agent"
	| "ua_automation"
	| "client_hints_headless"
	| "ua_http_client"
	// Signs, which add up.
	| "client_bot"
	| "ua_impossible"
	| "client_webdriver"
	| "client_automation"
	| "client_headless"
	| "cloudflare_automated"
	| "cloudflare_likely_automated"
	| "datacenter"
	| "no_accept_language"
	| "no_sec_fetch"
	| "no_user_agent"
	| "client_no_languages"
	// The rate limits' (`limits.ts`), which refuse a request.
	| "rate_client"
	| "rate_project";

/** Every reason, in the order an event's are listed: the certain first, then the strongest sign. */
export const BOT_REASONS: readonly BotReason[] = [
	"cloudflare_verified_bot",
	"ua_bot",
	"ua_ai_agent",
	"ua_automation",
	"client_hints_headless",
	"ua_http_client",
	"client_bot",
	"ua_impossible",
	"client_webdriver",
	"client_automation",
	"client_headless",
	"cloudflare_automated",
	"cloudflare_likely_automated",
	"datacenter",
	"no_accept_language",
	"no_sec_fetch",
	"no_user_agent",
	"client_no_languages",
	"rate_client",
	"rate_project",
];

/** What an event's signs must add up to for it to be marked. */
export const MARK_SCORE = 3;

/** The most where a request came from adds: its network and Cloudflare's score together. */
export const NETWORK_MAX = 2;

/** What each sign adds; a certain reason needs none. */
const WEIGHTS: Partial<Record<BotReason, number>> = {
	ua_impossible: 3,
	client_webdriver: 3,
	client_automation: 3,
	client_headless: 3,
	cloudflare_automated: 2,
	cloudflare_likely_automated: 1,
	datacenter: 1,
	no_accept_language: 1,
	no_sec_fetch: 1,
	no_user_agent: 1,
	client_no_languages: 1,
};

const CERTAIN = new Set<BotReason>([
	"cloudflare_verified_bot",
	"ua_bot",
	"ua_ai_agent",
	"ua_automation",
	"client_hints_headless",
	"ua_http_client",
]);

const FROM_NETWORK = new Set<BotReason>([
	"cloudflare_automated",
	"cloudflare_likely_automated",
	"datacenter",
]);

/**
 * The `$lib` of a library that runs in a browser, whose request is its
 * visitor's own: posthog-js (`web`, and `js` before it), its Capture V1
 * client (`posthog-js` in `PostHog-Sdk-Info`), and `@plovent/browser`.
 * PostHog's own bot filter reads the same two of posthog-js's
 * (`template-bot-detection`, "is_browser_traffic").
 */
export const BROWSER_LIBS: ReadonlySet<string> = new Set([
	"web",
	"js",
	"posthog-js",
	"plovent-browser",
]);

// The user agents below are lower-cased fragments, each the name a bot or a
// tool gives itself. Drawn from PostHog's lists (MIT, (c) PostHog Inc.):
// posthog-js packages/core/src/utils/bot-detection.ts at 75451c5307 and
// posthog products/web_analytics/backend/hogql_queries/bot_definitions.py at
// ce61344ce6; and each kept only where no person's browser or app is known
// to send it. Left out for that: posthog-js's former bare `pinterest`, which
// the Pinterest app's own browser sends (posthog-js now says `pinterestbot`);
// PostHog's `WhatsApp`, `Viber`, `Bluesky`, `Blackboard`, `Asana` and
// `GoogleDocs`, apps whose names their in-app browsers may carry; its
// `Amazon CloudFront`, which a site behind CloudFront sends for every
// visitor; and its `Claude/… Electron` and `ChatGPT/… Electron`, desktop
// apps a person browses in.

/** AI companies' crawlers, and the fetchers an assistant sends to read a page for someone. */
const AI_AGENTS = [
	"gptbot",
	"chatgpt-user",
	"oai-searchbot",
	"claudebot",
	"claude-user",
	"claude-searchbot",
	"claude-web",
	"anthropic-ai",
	"perplexitybot",
	"perplexity-user",
	"ccbot",
	"bytespider",
	"tiktokspider",
	"meta-externalagent",
	"meta-externalfetcher",
	"meta-webindexer",
	"amazonbot",
	"amzn-searchbot",
	"cohere-ai",
	"diffbot",
	"timpibot",
	"youbot",
	"mistralai-user",
	"duckassistbot",
	"google-cloudvertexbot",
	"google-extended",
	"google-notebooklm",
	"googleagent-mariner",
	"applebot-extended",
	"ai2bot",
	"imagesiftbot",
	"omgili",
	"webzio-extended",
	"manus-user",
	"firecrawlagent",
	"petalbot",
	"brightbot",
	"amazon-bedrock-agentcore-browser",
] as const;

/** Search engines', social networks' previews, SEO tools, monitors and archivers. */
const BOTS = [
	// Search
	"googlebot",
	"googleother",
	"google-inspectiontool",
	"storebot-google",
	"adsbot-google",
	"mediapartners-google",
	"apis-google",
	"feedfetcher-google",
	"duplexweb-google",
	"google-read-aloud",
	"google favicon",
	"google web preview",
	"google-pagerenderer",
	"google-safety",
	"google-structured-data-testing",
	"google-site-verification",
	"googleimageproxy",
	"bingbot",
	"bingpreview",
	"msnbot",
	"adidxbot",
	"yahoo! slurp",
	"slurp",
	"duckduckbot",
	"baiduspider",
	"yandexbot",
	"yandex.com/bots",
	"yandexrenderresourcesbot",
	"sogou web spider",
	"360spider",
	"yisouspider",
	"seznambot",
	"qwantbot",
	"mojeekbot",
	"applebot",
	"coccocbot",
	"naverbot",
	"yeti/",
	// Previews of a link
	"facebookexternalhit",
	"facebookcatalog",
	"facebookbot",
	"twitterbot",
	"linkedinbot",
	"pinterestbot",
	"slackbot",
	"slack-imgproxy",
	"telegrambot",
	"discordbot",
	"redditbot",
	"skypeuripreview",
	"iframely",
	"embedly",
	"snap url preview",
	"vkshare",
	"cardyb",
	"applenewsbot",
	"flipboardproxy",
	"microsoftpreview",
	// SEO and marketing
	"ahrefsbot",
	"ahrefssiteaudit",
	"semrushbot",
	"siteauditbot",
	"splitsignalbot",
	"mj12bot",
	"dotbot",
	"dataforseobot",
	"barkrowler",
	"serankingbacklinksbot",
	"serpstatbot",
	"screaming frog",
	"sitebulb",
	"rogerbot",
	"blexbot",
	"megaindex",
	"awariobot",
	"backlinksextendedbot",
	"trendictionbot",
	"oncrawl",
	"siteimprove",
	"monsidobot",
	"brightedge crawler",
	"clearscopebot",
	"seokicks",
	"leikibot",
	"turnitin",
	"hubspot crawler",
	// Monitors, audits and scanners
	"uptimerobot",
	"pingdom",
	"site24x7",
	"statuscake",
	"better uptime bot",
	"sentryuptimebot",
	"datadogsynthetics",
	"checkly",
	"ruxitsynthetic",
	"gtmetrix",
	"chrome-lighthouse",
	"ptst/",
	"dareboost",
	"newrelicpinger",
	"catchpoint",
	"ghost inspector",
	"grafanasyntheticmonitoring",
	"hetrixtools",
	"freshping",
	"cookiebot",
	"cookiehubscan",
	"cookiescript",
	"onetrust",
	"vercel-screenshot",
	"vercelbot",
	"prerender",
	"zoombot",
	"nessus",
	"censysinspect",
	"zgrab",
	"nmap scripting engine",
	"masscan",
	"internetmeasurement",
	"expanse, a palo alto networks company",
	// Archives
	"ia_archiver",
	"archive.org_bot",
	"archive-it",
	"heritrix",
] as const;

/** Browsers driven by a program, which say so. */
const AUTOMATION = [
	"headlesschrome",
	"headless",
	"phantomjs",
	"lightpanda",
	"puppeteer",
	"playwright",
	"selenium",
	"slimerjs",
	"wkhtmltopdf",
	"cypress",
	"htmlunit",
	"jsdom",
	"happydom",
	"zombie.js",
] as const;

/** HTTP libraries and command-line tools: never a browser's own user agent. */
const HTTP_CLIENTS = [
	"curl/",
	"wget/",
	"python-requests",
	"python-urllib",
	"python-httpx",
	"aiohttp",
	"httpx/",
	"go-http-client",
	"node-fetch",
	"axios/",
	"undici",
	"okhttp",
	"java/",
	"apache-httpclient",
	"libwww-perl",
	"scrapy",
	"guzzlehttp",
	"postmanruntime",
	"insomnia/",
	"httpie/",
	"reqwest/",
	"hackney/",
	"deno/",
	"bun/",
] as const;

/**
 * Words a bot's user agent uses of itself, where its own name is listed
 * nowhere above: a name ending `bot` before its version, a `;`, a `)` or
 * the end, or a `bot.html` page; a crawler, a spider, a scraper; or the
 * `+http` of the page it says describes it. A person's browser uses none
 * of them; but the Cubot phone's model, which is taken out first.
 */
const SELF_DECLARED = /bot(?:\/|;|\)|\.html?|\.php|$)|crawl|spider|scraper|\+https?:/;

/**
 * User agents no browser sends, from PostHog's "impossible browser states"
 * (bot_definitions.py at ce61344ce6, MIT, (c) PostHog Inc.): Chrome without
 * its KHTML clause; Chromium 100 and later with legacy EdgeHTML's token;
 * WebKit's `Safari/537.36` cut to `537.3`; a bare `Mozilla/5.0`; Chrome
 * with a four-digit patch number, which no release has had; a misspelled
 * `Mozlila`. PostHog's whitespace rule is left out: a proxy may pad a
 * person's.
 */
const IMPOSSIBLE = [
	/\) AppleWebKit\/537\.36 Chrome\//,
	/Chrome\/1\d\d\..*Edge\/1[2-8]\./,
	/Safari\/537\.3$/,
	/^Mozilla\/5\.0$/,
	/Chrome\/\d+\.\d+\.\d+\.\d{4,} (?:Mobile )?Safari\/537\.36$/,
	/Mozlila\//,
];

/** What a user agent says of itself: what kind of bot, or nothing. */
export function userAgentReason(
	userAgent: string,
): "ua_bot" | "ua_ai_agent" | "ua_automation" | "ua_http_client" | "ua_impossible" | null {
	const lower = userAgent.toLowerCase();
	if (AI_AGENTS.some((name) => lower.includes(name))) return "ua_ai_agent";
	if (AUTOMATION.some((name) => lower.includes(name))) return "ua_automation";
	if (BOTS.some((name) => lower.includes(name))) return "ua_bot";
	if (HTTP_CLIENTS.some((name) => lower.includes(name))) return "ua_http_client";
	if (SELF_DECLARED.test(lower.replaceAll("cubot", ""))) return "ua_bot";
	if (IMPOSSIBLE.some((pattern) => pattern.test(userAgent))) return "ua_impossible";
	return null;
}

/**
 * Networks built to send people out, which a cloud's ASN in `RELAY_ASNS`
 * would otherwise count: iCloud Private Relay's egress and Akamai's,
 * Cloudflare's WARP, Google's (Chrome's IP Protection proxies), consumer
 * VPNs' own and corporate gateways. A person behind any of them is a
 * person.
 */
const PEOPLE_RELAYS: ReadonlySet<number> = new Set([
	36183, 16625, 20940, 13335, 209242, 54113, 394192, 15169, 136787, 62371, 39351, 22616, 53813,
	55256, 36692, 54538,
]);

/** An organisation named for hosting servers, as `RELAY_ASNS`' companion is, but a VPN or a proxy. */
const HOSTING_ORGANIZATION = /\b(?:hosting|vps|data ?cent(?:er|re)s?|colocation|servers?|cloud)\b/i;

/**
 * Whether a network is a cloud's or a host's, where scrapers run: one of
 * `RELAY_ASNS` not built for people, or an organisation named for hosting.
 */
export function isDatacenterNetwork(network: VisitorNetwork | null | undefined): boolean {
	if (!network || !isRelayNetwork(network)) return false;
	if (network.asn !== null && PEOPLE_RELAYS.has(network.asn)) return false;
	if (network.asn !== null && RELAY_ASNS.has(network.asn)) return true;
	return network.asOrganization !== null && HOSTING_ORGANIZATION.test(network.asOrganization);
}

/**
 * Cloudflare Bot Management's verdict on a request (`request.cf.botManagement`),
 * which only a zone on Enterprise Bot Management has: its score, 1 for
 * automated to 99 for human, and whether it is a bot Cloudflare verified.
 */
export interface CloudflareBotVerdict {
	score: number | null;
	verifiedBot: boolean;
	/** From a corporate proxy, whose score is the proxy's; absent where unknown. */
	corporateProxy?: boolean;
}

/** The verdict a request's `cf` holds; null where its zone has no Bot Management. */
export function cloudflareVerdictOf(cf: unknown): CloudflareBotVerdict | null {
	if (typeof cf !== "object" || cf === null) return null;
	const management = (cf as { botManagement?: unknown }).botManagement;
	if (typeof management !== "object" || management === null) return null;
	const { score, verifiedBot, corporateProxy } = management as Record<string, unknown>;
	const scored =
		typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 99
			? score
			: null;
	if (scored === null && verifiedBot !== true) return null;
	return {
		score: scored,
		verifiedBot: verifiedBot === true,
		...(typeof corporateProxy === "boolean" ? { corporateProxy } : {}),
	};
}

/** What is read of a capture request, once, for every event it carries. */
export interface BotRequest {
	/** The request is a visitor's own; false for a site's own server through the `Site` entrypoint. */
	visitor: boolean;
	/** Passed on by a proxy over the internet: its headers and network are the proxy's. */
	forwarded: boolean;
	userAgent: string | null;
	/** Client Hints name HeadlessChrome. */
	headlessHints: boolean;
	acceptLanguage: boolean;
	secFetch: boolean;
	network: VisitorNetwork | null;
	cloudflare: CloudflareBotVerdict | null;
	/** Where Cloudflare placed it, for the audit's samples. */
	country: string | null;
}

/** What is read of a request, given whether it is a visitor's, their network and Cloudflare's verdict. */
export function botRequestOf(
	request: Request,
	visitor: boolean,
	network: VisitorNetwork | null,
	cloudflare: CloudflareBotVerdict | null,
): BotRequest {
	const headers = request.headers;
	const country = headers.get("cf-ipcountry")?.trim().toUpperCase() ?? "";
	return {
		visitor,
		forwarded: forwardedOnce(headers),
		userAgent: textOf(headers.get("user-agent")),
		headlessHints: /headlesschrome/i.test(headers.get("sec-ch-ua") ?? ""),
		acceptLanguage: textOf(headers.get("accept-language")) !== null,
		secFetch: headers.has("sec-fetch-mode") || headers.has("sec-fetch-site"),
		network,
		cloudflare,
		country: /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1" ? country : null,
	};
}

/**
 * Whether a proxy passed the request on: Cloudflare adds the address it
 * took the request from to an `X-Forwarded-For` already there, so one of
 * more than one address, or whose last is not `CF-Connecting-IP`, came
 * through something else first.
 */
function forwardedOnce(headers: Headers): boolean {
	const forwarded = headers.get("x-forwarded-for");
	if (!forwarded) return false;
	const addresses = forwarded
		.split(",")
		.map((address) => address.trim())
		.filter(Boolean);
	if (addresses.length > 1) return true;
	const connecting = headers.get("cf-connecting-ip")?.trim();
	return connecting !== undefined && addresses.length === 1 && addresses[0] !== connecting;
}

function textOf(value: string | null | undefined): string | null {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * Whether a browser sends `Sec-Fetch-Mode` with every request it makes, a
 * page's capture among them: Chromium, which has since 76, read from 80,
 * and Firefox since 90. Android's WebView is left out, as an app may send
 * through its own stack, and iOS's browsers, which are WebKit whatever
 * they call themselves.
 */
function sendsSecFetch(userAgent: string): boolean {
	if (/; wv\)/.test(userAgent)) return false;
	const chrome = /(?:Chrome|Chromium|CriOS)\/(\d+)\./.exec(userAgent);
	if (chrome && Number(chrome[1]) >= 80 && !/CriOS/.test(userAgent)) return true;
	const firefox = /Firefox\/(\d+)\./.exec(userAgent);
	return firefox !== null && Number(firefox[1]) >= 90 && !/FxiOS/.test(userAgent);
}

/** What the page said it saw (`$bot_signals`), as `@plovent/browser` sends them. */
const CLIENT_SIGNALS: Record<string, BotReason> = {
	webdriver: "client_webdriver",
	automation: "client_automation",
	headless: "client_headless",
	no_languages: "client_no_languages",
};

/** An event read for bots: why, and whether the request said what it is. */
export interface BotScreen {
	/** In `BOT_REASONS`' order: the first is the one it is counted under. */
	reasons: BotReason[];
	/** The request says it is a bot: left out where the project's filter is `drop`. */
	certain: boolean;
	/**
	 * The SDK was told to keep bots, and said whether this is one
	 * (`$browser_type`), or has already marked it (`$bot_pageview`): kept,
	 * whatever is read of it.
	 */
	labelled: boolean;
}

/**
 * An event read for bots: null for one nothing marks; else why, and whether
 * it is certain. Its own user agent is its `$raw_user_agent`, else, for a
 * browser's library, its request's.
 */
export function screenEvent(wire: WireEvent, request: BotRequest): BotScreen | null {
	const properties = wire.properties ?? {};
	const lib = typeof properties.$lib === "string" ? properties.$lib : null;
	const browserType = properties.$browser_type;
	const labelled = typeof browserType === "string" || wire.event === "$bot_pageview";
	const own = textOf(
		typeof properties.$raw_user_agent === "string" ? properties.$raw_user_agent : null,
	);
	const reasons = new Set<BotReason>();
	if (browserType === "bot" || wire.event === "$bot_pageview") reasons.add("client_bot");

	if (lib === null || !BROWSER_LIBS.has(lib)) {
		// A server's or an app's: only the user agent it forwards, and only to mark.
		const said = own === null ? null : userAgentReason(own);
		if (said !== null && said !== "ua_http_client" && said !== "ua_impossible") reasons.add(said);
		return decided(reasons, false, labelled);
	}

	// A browser's: its request is its visitor's, unless a proxy passed it on.
	const fromVisitor =
		request.visitor &&
		!request.forwarded &&
		(own === null || request.userAgent === null || sameAgent(own, request.userAgent));
	const agent = own ?? (request.visitor ? request.userAgent : null);
	if (agent !== null) {
		const said = userAgentReason(agent);
		if (said !== null) reasons.add(said);
	}
	if (fromVisitor) {
		if (request.headlessHints) reasons.add("client_hints_headless");
		if (request.cloudflare?.verifiedBot) reasons.add("cloudflare_verified_bot");
		const score = request.cloudflare?.corporateProxy ? null : (request.cloudflare?.score ?? null);
		if (score === 1) reasons.add("cloudflare_automated");
		else if (score !== null && score < 30) reasons.add("cloudflare_likely_automated");
		if (isDatacenterNetwork(request.network)) reasons.add("datacenter");
		if (!request.acceptLanguage) reasons.add("no_accept_language");
		if (!request.secFetch && agent !== null && sendsSecFetch(agent)) reasons.add("no_sec_fetch");
		if (agent === null) reasons.add("no_user_agent");
	}
	const signals = properties.$bot_signals;
	if (Array.isArray(signals)) {
		for (const signal of signals) {
			const reason = typeof signal === "string" ? CLIENT_SIGNALS[signal] : undefined;
			if (reason) reasons.add(reason);
		}
	}
	return decided(reasons, true, labelled);
}

/** Whether the event's user agent is its request's: one posthog-js cut short at 1,000 characters too. */
function sameAgent(own: string, request: string): boolean {
	if (own === request) return true;
	return own.endsWith("...") && request.startsWith(own.slice(0, -3));
}

/**
 * What reasons add up to: certain where one says so and the request is a
 * browser's; marked where any is certain elsewhere, the SDK said bot, or
 * the signs reach `MARK_SCORE`; else nothing.
 */
function decided(reasons: Set<BotReason>, browser: boolean, labelled: boolean): BotScreen | null {
	if (reasons.size === 0) return null;
	const ordered = BOT_REASONS.filter((reason) => reasons.has(reason));
	const said = ordered.some((reason) => CERTAIN.has(reason));
	if (said || reasons.has("client_bot")) {
		return { reasons: ordered, certain: browser && said, labelled };
	}
	let network = 0;
	let score = 0;
	for (const reason of ordered) {
		const weight = WEIGHTS[reason] ?? 0;
		if (FROM_NETWORK.has(reason)) network += weight;
		else score += weight;
	}
	return score + Math.min(network, NETWORK_MAX) >= MARK_SCORE
		? { reasons: ordered, certain: false, labelled }
		: null;
}

/** An event kept marked: `$browser_type: "bot"` and why, a page view as PostHog's SDKs mark a bot's. */
export function markedEvent(wire: WireEvent, reasons: readonly BotReason[]): WireEvent {
	return {
		...wire,
		...(wire.event === "$pageview" ? { event: "$bot_pageview" } : {}),
		properties: {
			...wire.properties,
			$browser_type: "bot",
			$bot_reason: reasons.join(","),
		},
	};
}
