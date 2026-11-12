/**
 * Cloudflare's side of the AI bots report (API.md §5.49): the requests AI
 * companies' verified bots made of a project's zones, read from Cloudflare's
 * GraphQL Analytics API, which the site's own capture never sees, as
 * crawlers run no JavaScript.
 *
 * - **What is read:** each zone's `httpRequestsAdaptiveGroups`, the
 *   zone-level dataset Cloudflare's own AI Crawl Control queries
 *   (developers.cloudflare.com/ai-crawl-control/reference/graphql-api, read
 *   2026-11-04): requests from real clients (`requestSource: "eyeball"`)
 *   whose verified bot category is any, by that category and the user
 *   agent; and again, those answered 200 with HTML, the pages read. Both
 *   dimensions are on every plan; a bot's detection ids, which would name it
 *   without its user agent, need Bot Management. Its counts are Cloudflare's
 *   own, adaptively sampled.
 * - **Which zones:** the project's `cloudflare_zones`, by id, and where
 *   `cloudflare_hosts` names hosts, requests to those alone
 *   (`clientRequestHTTPHost_in`): one zone can serve several sites. A
 *   deployment that lists no projects names them in `CLOUDFLARE_ZONES` and
 *   `CLOUDFLARE_HOSTS`.
 * - **The credential:** `ACCOUNT_ANALYTICS_TOKEN`, the deployment's
 *   analytics token, which the health check reads Pipelines' drops with.
 *   Zone analytics need its zone permission too, Analytics Read on the
 *   zones (Zone, Analytics, Read): the installer asks for it on every zone
 *   of the account, and where Cloudflare refuses it, the report says so and
 *   shows the site's side alone.
 * - **How far back:** as far as each zone's plan keeps, and no wider a
 *   span a query than its plan answers: both read first from the dataset's
 *   `settings` (developers.cloudflare.com/analytics/graphql-api/features/
 *   discovery/settings), the strictest zone's, the window cut to the one
 *   and split by the other. A window cut short says so, and the report's
 *   ratios are left out: its two sides would be of different days.
 * - **Kept** in the location's cache as a question's answer is (§3.8): five
 *   minutes for a window reaching the present, an hour for one that ended.
 *
 * Nothing here changes anything on Cloudflare: GraphQL reads alone.
 */

import type { BotRequests, TimeWindow } from "@plovent/query";
import type { EndpointCache } from "./endpoints.ts";

export const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

/** A zone's id: 32 lowercase hex characters, as its dashboard's overview shows it. */
export const ZONE_ID = /^[0-9a-f]{32}$/;

/** What the reader is asked for: the project's zones, and their hosts if it names any. */
export interface CrawlerScope {
	zones: readonly string[];
	hosts: readonly string[];
}

/** What Cloudflare said of the window, and why it said nothing where it did not. */
export interface CrawlerRead {
	/**
	 * `ok`, the whole window read; `partial`, only its latest part, as far
	 * back as the zone's plan keeps; `not_configured`, no zone or no token;
	 * `unavailable`, Cloudflare refused or could not be reached.
	 */
	status: "ok" | "partial" | "not_configured" | "unavailable";
	/** Why it is not `ok`, in a sentence a person can act on. */
	detail: string | null;
	zones: string[];
	hosts: string[];
	/** The part of the window read, epoch ms: null where none was. */
	read: { from: number; to: number } | null;
	/** Each verified bot's requests, by its category and user agent. */
	bots: BotRequests[];
	/** Whether a query came back with as many groups as it may: some bots may be missing. */
	truncated: boolean;
}

export type CrawlerReader = (window: TimeWindow) => Promise<CrawlerRead>;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface CrawlerDeps {
	/** Cloudflare's API is asked with this: the global `fetch` unless a test says. */
	fetch?: Fetcher;
	/** Where a location keeps what was read: the Cache API. Without it, every question asks. */
	cache?: EndpointCache;
	/**
	 * Whether a user agent is a bot's, as the deployment's bot filter reads
	 * one (`userAgentReason` in `@plovent/edge`): pages served that Cloudflare
	 * counted are read without them (API.md §5.46). Without it, only
	 * Cloudflare's verified bots are left out.
	 */
	isBotAgent?: (userAgent: string) => boolean;
}

/** What the reader needs of the deployment's vars. */
export interface CrawlerEnv {
	ACCOUNT_ANALYTICS_TOKEN?: string;
	CLOUDFLARE_ZONES?: string;
	CLOUDFLARE_HOSTS?: string;
}

/** A comma-separated var as its parts, trimmed, in lower case. */
export const listOf = (value: string | undefined): string[] =>
	(value ?? "")
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);

/** A day's span: what a zone's plan is taken to answer a query when it does not say. */
const DAY_SECONDS = 86_400;

/** Spans asked in one request, each two aliased reads a zone. */
const SPANS_A_REQUEST = 4;

/** The most spans a window is split into: a year of days, at most. */
const MAX_SPANS = 366;

/** A time as the GraphQL API's `Time` takes it: to the second. */
const graphqlTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A value as GraphQL writes it: zone ids, hosts and times are checked before, so JSON's quoting holds. */
const literal = (value: string) => JSON.stringify(value);
const list = (values: readonly string[]) => `[${values.map(literal).join(", ")}]`;

interface GraphqlAnswer<T> {
	data?: { viewer?: { zones?: T[] } } | null;
	errors?: Array<{ message?: string }> | null;
}

interface ZoneSettings {
	zoneTag?: string;
	settings?: {
		httpRequestsAdaptiveGroups?: {
			enabled?: boolean;
			maxDuration?: number;
			notOlderThan?: number;
			maxPageSize?: number;
		} | null;
	} | null;
}

type Groups = Array<{
	count?: number;
	dimensions?: { verifiedBotCategory?: string | null; userAgent?: string | null };
}>;

/** Why a read failed, as the report says it. */
class Refused extends Error {}

/** Adds a hint where Cloudflare's refusal reads as the token lacking zone analytics. */
function hinted(messages: string[]): string {
	const text = messages.join("; ");
	return /auth|permission|access|not allowed|forbidden/i.test(text)
		? `${text}. The token needs Analytics Read on the zones (Zone, Analytics, Read)`
		: text;
}

async function ask<T>(fetcher: Fetcher, token: string, query: string): Promise<T[]> {
	let response: Response;
	try {
		response = await fetcher(GRAPHQL_URL, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ query }),
		});
	} catch (error) {
		throw new Refused(
			`Cloudflare's GraphQL Analytics API could not be reached (${error instanceof Error ? error.name : "error"})`,
		);
	}
	let answer: GraphqlAnswer<T>;
	try {
		answer = (await response.json()) as GraphqlAnswer<T>;
	} catch {
		throw new Refused(`Cloudflare's GraphQL Analytics API answered ${response.status}, not JSON`);
	}
	const errors = (answer.errors ?? []).map((error) => error.message ?? "an error");
	if (!response.ok || errors.length > 0) {
		throw new Refused(
			`Cloudflare's GraphQL Analytics API answered ${response.status}${errors.length > 0 ? `: ${hinted(errors)}` : ""}`,
		);
	}
	return answer.data?.viewer?.zones ?? [];
}

/** The settings query: what each zone's plan answers of the dataset. */
export function settingsQuery(zones: readonly string[]): string {
	return `{
  viewer {
    zones(filter: { zoneTag_in: ${list(zones)} }) {
      zoneTag
      settings { httpRequestsAdaptiveGroups { enabled maxDuration notOlderThan maxPageSize } }
    }
  }
}`;
}

/** The requests query, for some spans: two reads a span, every request and the HTML pages. */
export function requestsQuery(
	scope: CrawlerScope,
	spans: ReadonlyArray<{ from: number; to: number }>,
	limit: number,
	first = 0,
): string {
	const hosts = scope.hosts.length > 0 ? `, clientRequestHTTPHost_in: ${list(scope.hosts)}` : "";
	const reads = spans.flatMap((span, i) => {
		// Both bounds are kept, to the second: a span ends a second before the next begins.
		const filter = `datetime_geq: ${literal(graphqlTime(span.from))}, datetime_leq: ${literal(graphqlTime(span.to - 1000))}, requestSource: "eyeball", verifiedBotCategory_neq: ""${hosts}`;
		const fields = "count dimensions { verifiedBotCategory userAgent }";
		return [
			`r${first + i}: httpRequestsAdaptiveGroups(limit: ${limit}, filter: { ${filter} }) { ${fields} }`,
			`h${first + i}: httpRequestsAdaptiveGroups(limit: ${limit}, filter: { ${filter}, edgeResponseContentTypeName: "html", edgeResponseStatus: 200 }) { ${fields} }`,
		];
	});
	return `{
  viewer {
    zones(filter: { zoneTag_in: ${list(scope.zones)} }) {
      zoneTag
      ${reads.join("\n      ")}
    }
  }
}`;
}

/** Days, as a sentence says them. */
const daysOf = (seconds: number) => {
	const days = Math.floor(seconds / DAY_SECONDS);
	return days === 1 ? "a day" : `${days} days`;
};

/**
 * Reads the bots' requests of the scope's zones over a window, now being
 * `now`: what `CrawlerRead` says. Never throws: a refusal is its `detail`.
 */
export async function readCrawlers(
	scope: CrawlerScope,
	token: string,
	window: TimeWindow,
	now: number,
	fetcher: Fetcher,
): Promise<CrawlerRead> {
	const base = { zones: [...scope.zones], hosts: [...scope.hosts], bots: [], truncated: false };
	try {
		const settings = await ask<ZoneSettings>(fetcher, token, settingsQuery(scope.zones));
		const missing = scope.zones.filter((zone) => !settings.some((one) => one.zoneTag === zone));
		if (missing.length > 0) {
			throw new Refused(
				`Cloudflare answered nothing of ${missing.join(", ")}: the zone is not this token's to read, or there is none with that id. The token needs Analytics Read on it (Zone, Analytics, Read)`,
			);
		}
		const limits = settings.map((one) => one.settings?.httpRequestsAdaptiveGroups ?? {});
		if (limits.some((one) => one.enabled === false)) {
			throw new Refused("Cloudflare does not offer this zone's requests by bot on its plan");
		}
		const least = (key: "maxDuration" | "notOlderThan" | "maxPageSize", fallback: number) =>
			Math.min(
				...limits.map((one) => (typeof one[key] === "number" ? (one[key] as number) : fallback)),
			);
		const span = least("maxDuration", DAY_SECONDS) * 1000;
		const keeps = least("notOlderThan", 30 * DAY_SECONDS);
		const limit = least("maxPageSize", 10_000);
		// A minute's room at the far end, so a query sent a little after it is built is not too old.
		const oldest = now - keeps * 1000 + 60_000;
		const from = Math.max(window.from.getTime(), oldest);
		const to = Math.min(window.to.getTime(), now);
		if (from >= to) {
			return {
				...base,
				status: "unavailable",
				detail: `Cloudflare keeps ${daysOf(keeps)} of these zones' requests on their plan, and the window ended before that`,
				read: null,
			};
		}
		const spans: Array<{ from: number; to: number }> = [];
		for (let at = from; at < to && spans.length < MAX_SPANS; at += span) {
			spans.push({ from: at, to: Math.min(at + span, to) });
		}
		const counts = new Map<string, BotRequests>();
		let truncated = false;
		for (let i = 0; i < spans.length; i += SPANS_A_REQUEST) {
			const zones = await ask<Record<string, unknown>>(
				fetcher,
				token,
				requestsQuery(scope, spans.slice(i, i + SPANS_A_REQUEST), limit, i),
			);
			for (const zone of zones) {
				for (const [alias, value] of Object.entries(zone)) {
					const html = alias.startsWith("h");
					if (!/^[rh]\d+$/.test(alias) || !Array.isArray(value)) continue;
					const groups = value as Groups;
					if (groups.length >= limit) truncated = true;
					for (const group of groups) {
						const category = group.dimensions?.verifiedBotCategory || null;
						const agent = group.dimensions?.userAgent ?? "";
						const key = `${category ?? ""}\n${agent}`;
						const row = counts.get(key) ?? {
							category,
							user_agent: agent,
							requests: 0,
							html_pages: 0,
						};
						if (html) row.html_pages += group.count ?? 0;
						else row.requests += group.count ?? 0;
						counts.set(key, row);
					}
				}
			}
		}
		const cut = from > window.from.getTime();
		return {
			...base,
			status: cut ? "partial" : "ok",
			detail: cut
				? `Cloudflare keeps ${daysOf(keeps)} of these zones' requests on their plan: its side is from ${new Date(from).toISOString()} on`
				: truncated
					? "Cloudflare gave as many groups as a query may: the rarest bots may be missing"
					: null,
			read: { from, to },
			bots: [...counts.values()].sort((a, b) => b.requests - a.requests),
			truncated,
		};
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		return { ...base, status: "unavailable", detail: error.message, read: null };
	}
}

/** Five minutes for a window reaching the present, an hour for one that ended (§3.8). */
const FRESH_SECONDS = 300;
const SETTLED_SECONDS = 3600;

/**
 * The project's reader: its zones and hosts from the vars it is answered
 * with, `ACCOUNT_ANALYTICS_TOKEN` to read them with, and what is read kept.
 * A project with no zone, or a deployment with no token, is `not_configured`
 * with what to set.
 */
export function crawlerReaderOf(
	env: CrawlerEnv,
	deps: CrawlerDeps,
	now: () => number,
): CrawlerReader {
	const scope: CrawlerScope = {
		zones: listOf(env.CLOUDFLARE_ZONES),
		hosts: listOf(env.CLOUDFLARE_HOSTS),
	};
	const token = env.ACCOUNT_ANALYTICS_TOKEN;
	return async (window) => {
		const none = (detail: string): CrawlerRead => ({
			status: "not_configured",
			detail,
			zones: [...scope.zones],
			hosts: [...scope.hosts],
			read: null,
			bots: [],
			truncated: false,
		});
		if (scope.zones.length === 0) {
			return none(
				"no Cloudflare zone is named for this project: give its PROJECTS entry `cloudflare_zones`, the ids of the zones its site is served from (CLOUDFLARE_ZONES where the deployment lists no projects)",
			);
		}
		const wrong = scope.zones.find((zone) => !ZONE_ID.test(zone));
		if (wrong)
			return none(`${wrong} is not a zone id: 32 hex characters, as a zone's overview shows it`);
		if (!token) {
			return none(
				"reading Cloudflare's analytics needs ACCOUNT_ANALYTICS_TOKEN, a token with Analytics Read on the zones (Zone, Analytics, Read)",
			);
		}
		const at = now();
		const key = `ai-bots:${scope.zones.join(",")}:${scope.hosts.join(",")}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as CrawlerRead | null | undefined;
		if (kept) return kept;
		const read = await readCrawlers(
			scope,
			token,
			window,
			at,
			deps.fetch ?? ((url, init) => fetch(url, init)),
		);
		// A refusal is asked again next time: a token fixed is read at once.
		if (deps.cache && (read.status === "ok" || read.status === "partial")) {
			await deps.cache.put(key, read, window.to.getTime() > at ? FRESH_SECONDS : SETTLED_SECONDS);
		}
		return read;
	};
}
