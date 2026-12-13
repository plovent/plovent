/**
 * What Cloudflare already measures of a project's site, read from its
 * GraphQL Analytics API at the account, beside what Plovent stores: Plovent
 * is supplementary to Cloudflare's observability, never a second copy of it.
 *
 * - **Core Web Vitals** (`web_vitals`, API.md §5.50): Cloudflare Web
 *   Analytics' beacon measures LCP, INP and CLS of real visitors' page
 *   loads, `rumWebVitalsEventsAdaptiveGroups` at the account. Read here by
 *   path: each path's page loads (`count`), its 75th percentiles
 *   (`quantiles { largestContentfulPaintP75 interactionToNextPaintP75
 *   cumulativeLayoutShiftP75 }`, times in microseconds), and each metric's
 *   loads good, needing improvement and poor, as web.dev rates them
 *   (LCP 2.5 s and 4 s, INP 200 ms and 500 ms, CLS 0.1 and 0.25), counted
 *   by the same dataset filtered on the metric's value. Cloudflare's bots are
 *   left out (`bot: 0`); a metric not measured on a load (no interaction, no
 *   INP) is left out of its shares, as Cloudflare gives -1 for it. Field
 *   names as Cloudflare's own docs and dashboard queries use them
 *   (developers.cloudflare.com/web-analytics/, read 2026-11-10); the RUM
 *   datasets are beta, so an answer missing a field reads as unmeasured.
 * - **Turnstile** (`GET /v0/bots`, §4.9): `turnstileAdaptiveGroups` at the
 *   account, its events by `eventType` and `hostname` (the page the widget
 *   was on): challenges issued, solved, and what siteverify accepted and
 *   refused. Filtered by `hostname_in`; where Cloudflare refuses that filter,
 *   read whole by hostname and kept to the project's hosts here, and said so
 *   (`filtered`). Its other filters are the widget's `siteKey` and `action`.
 *
 * **Scope.** The account is `R2_SQL_ACCOUNT_ID`'s, as the health check's
 * Pipelines read is; the hosts are the project's `cloudflare_hosts`
 * (`CLOUDFLARE_HOSTS` where the deployment lists no projects). Both datasets
 * are the account's, every site in it, so a project naming no hosts is read
 * nothing: never another site's. **The credential** is
 * `ACCOUNT_ANALYTICS_TOKEN` (Account Analytics Read). **How far back:** as
 * far as each dataset's `settings` say the account's plan keeps, and no
 * wider than it answers a query: vitals, whose percentiles can't be added
 * across spans, read the window's latest span, `partial`; Turnstile's
 * counts are read span by span and added. **Kept** in the location's cache
 * as `web_ai_bots`' are: five minutes for a window reaching the present, an
 * hour for one that ended. Nothing here changes anything on Cloudflare, and
 * nothing read names a person: paths, hosts and counts.
 */

import type { TimeWindow } from "@plovent/query";
import { type CrawlerDeps, type Fetcher, GRAPHQL_URL, listOf } from "./crawlers.ts";

/** What Cloudflare said, and why it said nothing where it did not, as `web_ai_bots`' `cloudflare` says. */
export type ReadStatus = "ok" | "partial" | "not_configured" | "unavailable";

/** What the readers need of the deployment's vars. */
export interface AccountAnalyticsEnv {
	ACCOUNT_ANALYTICS_TOKEN?: string;
	R2_SQL_ACCOUNT_ID?: string;
	CLOUDFLARE_HOSTS?: string;
}

/** An account's id: 32 lowercase hex characters. */
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
/** A host as Cloudflare names one. */
const HOST = /^[a-z0-9.-]{1,253}$/;

const DAY_SECONDS = 86_400;

/** A time as the GraphQL API's `Time` takes it: to the second. */
const graphqlTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Accounts, hosts and times are checked before, so JSON's quoting holds. */
const literal = (value: string) => JSON.stringify(value);
const list = (values: readonly string[]) => `[${values.map(literal).join(", ")}]`;

/** Days, as a sentence says them. */
const daysOf = (seconds: number) => {
	const days = Math.floor(seconds / DAY_SECONDS);
	return days === 1 ? "a day" : `${days} days`;
};

/** A number, from a number or a numeric string; null otherwise. */
const numeric = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value)
		? value
		: typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
			? Number(value)
			: null;

/** Why a read failed, as the answer says it. */
class Refused extends Error {
	readonly messages: string[];
	constructor(message: string, messages: string[] = []) {
		super(message);
		this.messages = messages;
	}
}

interface GraphqlAnswer {
	data?: { viewer?: { accounts?: Array<Record<string, unknown>> | null } | null } | null;
	errors?: Array<{ message?: string }> | null;
}

/** The account's one entry of an account-level query; throws `Refused` where Cloudflare would not answer. */
async function askAccount(
	fetcher: Fetcher,
	token: string,
	query: string,
): Promise<Record<string, unknown>> {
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
	let answer: GraphqlAnswer;
	try {
		answer = (await response.json()) as GraphqlAnswer;
	} catch {
		throw new Refused(`Cloudflare's GraphQL Analytics API answered ${response.status}, not JSON`);
	}
	const errors = (answer?.errors ?? []).map((error) => error?.message ?? "an error");
	if (!response.ok || errors.length > 0) {
		const text = errors.join("; ");
		const hint = /auth|permission|access|not allowed|forbidden/i.test(text)
			? ". The token needs Account Analytics Read (Account, Account Analytics, Read)"
			: "";
		throw new Refused(
			`Cloudflare's GraphQL Analytics API answered ${response.status}${text ? `: ${text}${hint}` : ""}`,
			errors,
		);
	}
	const account = answer?.data?.viewer?.accounts?.[0];
	if (!account || typeof account !== "object") {
		throw new Refused(
			"Cloudflare answered nothing of the account: R2_SQL_ACCOUNT_ID is not this token's to read. The token needs Account Analytics Read on it",
		);
	}
	return account;
}

/** What a dataset's settings say the account's plan answers; null for each it did not say. */
interface DatasetLimits {
	maxDuration: number | null;
	notOlderThan: number | null;
	maxPageSize: number | null;
	enabled: boolean | null;
}

/** The settings query of one account-level dataset. */
export function settingsQuery(account: string, dataset: string): string {
	return `{
  viewer {
    accounts(filter: { accountTag: ${literal(account)} }) {
      settings { ${dataset} { enabled maxDuration notOlderThan maxPageSize } }
    }
  }
}`;
}

/** A dataset's limits, read leniently: a refusal of the settings alone leaves them unknown. */
async function limitsOf(
	fetcher: Fetcher,
	token: string,
	account: string,
	dataset: string,
): Promise<DatasetLimits> {
	const none: DatasetLimits = {
		maxDuration: null,
		notOlderThan: null,
		maxPageSize: null,
		enabled: null,
	};
	let read: Record<string, unknown>;
	try {
		read = await askAccount(fetcher, token, settingsQuery(account, dataset));
	} catch (error) {
		// The token or the account refused: so will the read, which says why.
		if (error instanceof Refused && error.messages.length === 0) throw error;
		return none;
	}
	const settings = (read.settings as Record<string, unknown> | null | undefined)?.[dataset] as
		| Record<string, unknown>
		| null
		| undefined;
	if (!settings) return none;
	return {
		maxDuration: numeric(settings.maxDuration),
		notOlderThan: numeric(settings.notOlderThan),
		maxPageSize: numeric(settings.maxPageSize),
		enabled: typeof settings.enabled === "boolean" ? settings.enabled : null,
	};
}

/** The scope read: the account and the project's hosts; a reason it can't be read otherwise. */
interface Scope {
	account: string;
	hosts: string[];
	token: string;
}

function scopeOf(env: AccountAnalyticsEnv): Scope | string {
	const hosts = listOf(env.CLOUDFLARE_HOSTS);
	if (hosts.length === 0) {
		return "no host is named for this project: give its PROJECTS entry `cloudflare_hosts`, the hosts its site is served on (CLOUDFLARE_HOSTS where the deployment lists no projects). Cloudflare's datasets are the account's, every site in it, so none is read without them";
	}
	const wrong = hosts.find((host) => !HOST.test(host));
	if (wrong) return `${wrong} is not a host name`;
	const account = (env.R2_SQL_ACCOUNT_ID ?? "").trim().toLowerCase();
	if (!ACCOUNT_ID.test(account)) {
		return "reading Cloudflare's analytics needs the account: set R2_SQL_ACCOUNT_ID, its 32-character id";
	}
	const token = env.ACCOUNT_ANALYTICS_TOKEN;
	if (!token) {
		return "reading Cloudflare's analytics needs ACCOUNT_ANALYTICS_TOKEN, a token with Account Analytics Read (Account, Account Analytics, Read)";
	}
	return { account, hosts, token };
}

/** The part of a window the account's plan answers: cut to what it keeps. */
function keptWindow(
	window: TimeWindow,
	now: number,
	limits: DatasetLimits,
): { from: number; to: number; cut: boolean; keeps: number | null } {
	const keeps = limits.notOlderThan;
	// A minute's room at the far end, so a query sent a little after it is built is not too old.
	const oldest = keeps === null ? Number.NEGATIVE_INFINITY : now - keeps * 1000 + 60_000;
	const from = Math.max(window.from.getTime(), oldest);
	const to = Math.min(window.to.getTime(), now);
	return { from, to, cut: from > window.from.getTime(), keeps };
}

// ---------------------------------------------------------------------------
// Core Web Vitals

export const VITALS_DATASET = "rumWebVitalsEventsAdaptiveGroups";

/** web.dev's thresholds, in Cloudflare's units: microseconds for times, a score for CLS. */
export const VITALS_THRESHOLDS = {
	lcp: { field: "largestContentfulPaint", good: 2_500_000, poor: 4_000_000, measured: "_gt: 0" },
	inp: { field: "interactionToNextPaint", good: 200_000, poor: 500_000, measured: "_gt: 0" },
	cls: { field: "cumulativeLayoutShift", good: 0.1, poor: 0.25, measured: "_geq: 0" },
} as const;

export type Vital = keyof typeof VITALS_THRESHOLDS;
const VITALS = Object.keys(VITALS_THRESHOLDS) as Vital[];

/** How a metric's loads rated: counted, and their shares of those measured. */
export interface VitalRatings {
	/** Loads it was measured on. */
	measured: number;
	good: number | null;
	needs_improvement: number | null;
	poor: number | null;
}

/** A path's vitals, as Cloudflare measured them. */
export interface PathVitals {
	path: string;
	/** Page loads Cloudflare's beacon measured, as Cloudflare estimates them from its sample. */
	page_loads: number;
	/** 75th percentiles: LCP and INP in milliseconds, CLS a score; null where not measured. */
	lcp_p75_ms: number | null;
	inp_p75_ms: number | null;
	cls_p75: number | null;
	lcp: VitalRatings;
	inp: VitalRatings;
	cls: VitalRatings;
}

export interface VitalsRead {
	status: ReadStatus;
	detail: string | null;
	hosts: string[];
	/** The part of the window read, epoch ms: null where none was. */
	read: { from: number; to: number } | null;
	pages: PathVitals[];
	/** Whether Cloudflare gave as many paths as were asked: the least visited may be missing. */
	truncated: boolean;
}

/** Reads a window's vitals of the project's hosts, or of one of them, `host`. */
export type VitalsReader = (window: TimeWindow, host?: string) => Promise<VitalsRead>;

/** The paths read of Cloudflare: the most loaded first. */
export const VITALS_PATHS = 200;

/**
 * The vitals query: each path's loads and percentiles, and each metric's
 * loads measured, good and poor, by path, in aliased reads.
 */
export function vitalsQuery(
	account: string,
	hosts: readonly string[],
	span: { from: number; to: number },
	limit: number,
): string {
	// Both bounds are kept, to the second.
	const base = `datetime_geq: ${literal(graphqlTime(span.from))}, datetime_leq: ${literal(graphqlTime(span.to - 1000))}, requestHost_in: ${list(hosts)}, bot: 0`;
	const read = (alias: string, extra: string, fields: string) =>
		`${alias}: ${VITALS_DATASET}(limit: ${limit}, orderBy: [count_DESC], filter: { ${base}${extra} }) { ${fields} }`;
	const reads = [
		read(
			"pages",
			"",
			"count quantiles { largestContentfulPaintP75 interactionToNextPaintP75 cumulativeLayoutShiftP75 } dimensions { requestPath }",
		),
		...VITALS.flatMap((vital) => {
			const { field, good, poor, measured } = VITALS_THRESHOLDS[vital];
			const counted = "count dimensions { requestPath }";
			return [
				read(`${vital}_measured`, `, ${field}${measured}`, counted),
				read(`${vital}_good`, `, ${field}${measured}, ${field}_leq: ${good}`, counted),
				read(`${vital}_poor`, `, ${field}_gt: ${poor}`, counted),
			];
		}),
	];
	return `{
  viewer {
    accounts(filter: { accountTag: ${literal(account)} }) {
      ${reads.join("\n      ")}
    }
  }
}`;
}

type Group = { count?: unknown; dimensions?: Record<string, unknown> | null; quantiles?: unknown };

const groupsOf = (value: unknown): Group[] =>
	Array.isArray(value) ? (value.filter((one) => one && typeof one === "object") as Group[]) : [];

/** A path as both sides key it: no query, and no trailing slash but the root's. */
export function pathKey(path: string): string {
	const bare = path.split(/[?#]/, 1)[0] ?? "";
	const trimmed = bare.length > 1 ? bare.replace(/\/+$/, "") : bare;
	return trimmed === "" ? "/" : trimmed;
}

/** A share, 0 to 1, to four places; null of nothing. */
const shareOf = (part: number, whole: number) =>
	whole > 0 ? Math.round((Math.min(part, whole) / whole) * 10_000) / 10_000 : null;

/** A time's percentile in milliseconds, to one place; null where it was not measured. */
const millisecondsOf = (value: unknown) => {
	const n = numeric(value);
	return n === null || n <= 0 ? null : Math.round(n / 100) / 10;
};

/** Cloudflare's answer, read by path; lenient on what is missing. */
export function readVitalsAnswer(account: Record<string, unknown>): {
	pages: PathVitals[];
	groups: number;
} {
	const counts = new Map<string, Record<string, number>>();
	const countOf = (alias: string, groups: Group[]) => {
		for (const group of groups) {
			const path = group.dimensions?.requestPath;
			if (typeof path !== "string") continue;
			const key = pathKey(path);
			const row = counts.get(key) ?? {};
			row[alias] = (row[alias] ?? 0) + (numeric(group.count) ?? 0);
			counts.set(key, row);
		}
	};
	for (const vital of VITALS) {
		for (const kind of ["measured", "good", "poor"]) {
			countOf(`${vital}_${kind}`, groupsOf(account[`${vital}_${kind}`]));
		}
	}
	const pages = groupsOf(account.pages);
	const byPath = new Map<string, PathVitals>();
	for (const group of pages) {
		const path = group.dimensions?.requestPath;
		if (typeof path !== "string") continue;
		const key = pathKey(path);
		const quantiles = (group.quantiles ?? {}) as Record<string, unknown>;
		const cls = numeric(quantiles.cumulativeLayoutShiftP75);
		const row = counts.get(key) ?? {};
		const ratings = (vital: Vital): VitalRatings => {
			const measured = row[`${vital}_measured`] ?? 0;
			const good = row[`${vital}_good`] ?? 0;
			const poor = row[`${vital}_poor`] ?? 0;
			return {
				measured,
				good: shareOf(good, measured),
				needs_improvement: shareOf(Math.max(0, measured - good - poor), measured),
				poor: shareOf(poor, measured),
			};
		};
		const loads = numeric(group.count) ?? 0;
		const kept = byPath.get(key);
		// Two of Cloudflare's paths for one key (`/a` and `/a/`): the most loaded one's percentiles.
		if (kept && kept.page_loads >= loads) {
			kept.page_loads += loads;
			continue;
		}
		byPath.set(key, {
			path: key,
			page_loads: loads + (kept?.page_loads ?? 0),
			lcp_p75_ms: millisecondsOf(quantiles.largestContentfulPaintP75),
			inp_p75_ms: millisecondsOf(quantiles.interactionToNextPaintP75),
			cls_p75: cls === null || cls < 0 ? null : Math.round(cls * 1000) / 1000,
			lcp: ratings("lcp"),
			inp: ratings("inp"),
			cls: ratings("cls"),
		});
	}
	return {
		pages: [...byPath.values()].sort((a, b) => b.page_loads - a.page_loads),
		groups: pages.length,
	};
}

/** Reads the scope's vitals over a window, now being `now`. Never throws: a refusal is its `detail`. */
export async function readVitals(
	scope: Scope,
	window: TimeWindow,
	now: number,
	fetcher: Fetcher,
	limit = VITALS_PATHS,
): Promise<VitalsRead> {
	const base = { hosts: [...scope.hosts], pages: [], truncated: false };
	try {
		const limits = await limitsOf(fetcher, scope.token, scope.account, VITALS_DATASET);
		if (limits.enabled === false) {
			throw new Refused("Cloudflare does not offer Web Analytics' Core Web Vitals on this account");
		}
		const kept = keptWindow(window, now, limits);
		if (kept.from >= kept.to) {
			return {
				...base,
				status: "unavailable",
				detail: `Cloudflare keeps ${daysOf(kept.keeps ?? 0)} of Web Analytics on this account, and the window ended before that`,
				read: null,
			};
		}
		// Percentiles can't be added across spans: the window's latest span its plan answers.
		const span = limits.maxDuration === null ? null : limits.maxDuration * 1000;
		const from = span !== null && kept.to - kept.from > span ? kept.to - span : kept.from;
		const size = Math.min(limit, limits.maxPageSize ?? limit);
		const account = await askAccount(
			fetcher,
			scope.token,
			vitalsQuery(scope.account, scope.hosts, { from, to: kept.to }, size),
		);
		const { pages, groups } = readVitalsAnswer(account);
		const cut = from > window.from.getTime();
		const truncated = groups >= size;
		return {
			...base,
			status: cut ? "partial" : "ok",
			detail: cut
				? `Cloudflare answers ${daysOf((kept.to - from) / 1000)} of Web Analytics a query on this account: its side is from ${new Date(from).toISOString()} on`
				: truncated
					? `Cloudflare gave its ${size} most loaded paths: the least loaded are missing`
					: null,
			read: { from, to: kept.to },
			pages,
			truncated,
		};
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		return { ...base, status: "unavailable", detail: error.message, read: null };
	}
}

// ---------------------------------------------------------------------------
// Turnstile

export const TURNSTILE_DATASET = "turnstileAdaptiveGroups";

/** A Turnstile event type, and how many Cloudflare counted. */
export interface TurnstileEvents {
	event_type: string;
	count: number;
}

/** Turnstile's outcomes on the project's hosts. */
export interface TurnstileOutcomes {
	/** Challenges issued: `challenge_issued`. */
	issued: number;
	/** Solved, with or without interaction: `challenge_*_solved`, siteverify's aside. */
	solved: number;
	/** Issued and never solved, failed or left: issued less solved, never below 0. */
	unsolved: number;
	solve_rate: number | null;
	/** What siteverify, the site's server, accepted and refused. */
	siteverify: { passed: number; refused: number };
	/** Every event type, the most first: Cloudflare's names, so a new one is never lost. */
	events: TurnstileEvents[];
	/** Each host's issued and solved, the most issued first. */
	hosts: Array<{ host: string; issued: number; solved: number }>;
}

export interface TurnstileRead extends TurnstileOutcomes {
	status: ReadStatus;
	detail: string | null;
	/** The hosts asked for. */
	scope: string[];
	/**
	 * `hostname`: Cloudflare kept to the hosts (`hostname_in`); `read`: it
	 * refused that filter, so every host's events were read and kept to the
	 * hosts here; null where nothing was read.
	 */
	filtered: "hostname" | "read" | null;
	read: { from: number; to: number } | null;
	truncated: boolean;
}

export type TurnstileReader = (window: TimeWindow) => Promise<TurnstileRead>;

/** The groups asked a span: event types by host. */
const TURNSTILE_GROUPS = 1_000;
/** Spans asked in one request. */
const SPANS_A_REQUEST = 4;
/** The most spans a window is split into. */
const MAX_SPANS = 60;

/** The Turnstile query, for some spans: events by type and host, kept to `hosts` unless null. */
export function turnstileQuery(
	account: string,
	hosts: readonly string[] | null,
	spans: ReadonlyArray<{ from: number; to: number }>,
	limit: number,
	first = 0,
): string {
	const reads = spans.map((span, i) => {
		const filter = `datetime_geq: ${literal(graphqlTime(span.from))}, datetime_leq: ${literal(graphqlTime(span.to - 1000))}${hosts ? `, hostname_in: ${list(hosts)}` : ""}`;
		return `t${first + i}: ${TURNSTILE_DATASET}(limit: ${limit}, orderBy: [count_DESC], filter: { ${filter} }) { count dimensions { eventType hostname } }`;
	});
	return `{
  viewer {
    accounts(filter: { accountTag: ${literal(account)} }) {
      ${reads.join("\n      ")}
    }
  }
}`;
}

const SITEVERIFY_REFUSED = /siteverify_(failed|ratelimited)/;

/** Events by type and host, as outcomes: lenient on the names Cloudflare adds. */
export function turnstileOutcomes(
	counted: ReadonlyArray<{ event_type: string; host: string; count: number }>,
): TurnstileOutcomes {
	const byType = new Map<string, number>();
	const byHost = new Map<string, { host: string; issued: number; solved: number }>();
	let issued = 0;
	let solved = 0;
	let passed = 0;
	let refused = 0;
	for (const { event_type, host, count } of counted) {
		byType.set(event_type, (byType.get(event_type) ?? 0) + count);
		const row = byHost.get(host) ?? { host, issued: 0, solved: 0 };
		if (event_type === "challenge_issued") {
			issued += count;
			row.issued += count;
		} else if (event_type.includes("siteverify")) {
			if (event_type.endsWith("_solved")) passed += count;
			else if (SITEVERIFY_REFUSED.test(event_type)) refused += count;
		} else if (event_type.startsWith("challenge_") && event_type.endsWith("_solved")) {
			solved += count;
			row.solved += count;
		}
		byHost.set(host, row);
	}
	return {
		issued,
		solved,
		unsolved: Math.max(0, issued - solved),
		solve_rate: issued > 0 ? Math.min(1, Math.round((solved / issued) * 10_000) / 10_000) : null,
		siteverify: { passed, refused },
		events: [...byType]
			.map(([event_type, count]) => ({ event_type, count }))
			.sort((a, b) => b.count - a.count || a.event_type.localeCompare(b.event_type)),
		hosts: [...byHost.values()]
			.filter((row) => row.issued + row.solved > 0)
			.sort((a, b) => b.issued - a.issued || a.host.localeCompare(b.host)),
	};
}

const EMPTY_OUTCOMES: TurnstileOutcomes = turnstileOutcomes([]);

/** Whether Cloudflare's refusal is of the `hostname_in` filter alone. */
const refusesHostFilter = (error: Refused) =>
	error.messages.some((message) => /hostname/i.test(message));

/** Reads Turnstile's events on the scope's hosts over a window. Never throws: a refusal is its `detail`. */
export async function readTurnstile(
	scope: Scope,
	window: TimeWindow,
	now: number,
	fetcher: Fetcher,
): Promise<TurnstileRead> {
	const base = {
		...EMPTY_OUTCOMES,
		scope: [...scope.hosts],
		filtered: null,
		truncated: false,
	};
	try {
		const limits = await limitsOf(fetcher, scope.token, scope.account, TURNSTILE_DATASET);
		if (limits.enabled === false) {
			throw new Refused("Cloudflare does not offer Turnstile's analytics on this account");
		}
		const kept = keptWindow(window, now, limits);
		if (kept.from >= kept.to) {
			return {
				...base,
				status: "unavailable",
				detail: `Cloudflare keeps ${daysOf(kept.keeps ?? 0)} of Turnstile's events on this account, and the window ended before that`,
				read: null,
			};
		}
		const span = (limits.maxDuration ?? 7 * DAY_SECONDS) * 1000;
		const limit = Math.min(TURNSTILE_GROUPS, limits.maxPageSize ?? TURNSTILE_GROUPS);
		const spans: Array<{ from: number; to: number }> = [];
		for (let at = kept.from; at < kept.to && spans.length < MAX_SPANS; at += span) {
			spans.push({ from: at, to: Math.min(at + span, kept.to) });
		}
		const readAll = async (hosts: readonly string[] | null) => {
			const counted: Array<{ event_type: string; host: string; count: number }> = [];
			let truncated = false;
			for (let i = 0; i < spans.length; i += SPANS_A_REQUEST) {
				const account = await askAccount(
					fetcher,
					scope.token,
					turnstileQuery(scope.account, hosts, spans.slice(i, i + SPANS_A_REQUEST), limit, i),
				);
				for (const [alias, value] of Object.entries(account)) {
					if (!/^t\d+$/.test(alias)) continue;
					const groups = groupsOf(value);
					if (groups.length >= limit) truncated = true;
					for (const group of groups) {
						const type = group.dimensions?.eventType;
						const host = group.dimensions?.hostname;
						if (typeof type !== "string") continue;
						counted.push({
							event_type: type,
							host: typeof host === "string" ? host.toLowerCase() : "",
							count: numeric(group.count) ?? 0,
						});
					}
				}
			}
			return { counted, truncated };
		};
		let filtered: "hostname" | "read" = "hostname";
		let result: Awaited<ReturnType<typeof readAll>>;
		try {
			result = await readAll(scope.hosts);
		} catch (error) {
			if (!(error instanceof Refused) || !refusesHostFilter(error)) throw error;
			filtered = "read";
			result = await readAll(null);
			result.counted = result.counted.filter((one) => scope.hosts.includes(one.host));
		}
		const cut = kept.from > window.from.getTime();
		const outcomes = turnstileOutcomes(result.counted);
		const notes = [
			...(cut
				? [
						`Cloudflare keeps ${daysOf(kept.keeps ?? 0)} of Turnstile's events on this account: its side is from ${new Date(kept.from).toISOString()} on`,
					]
				: []),
			...(filtered === "read"
				? [
						"Cloudflare would not keep Turnstile's events to the project's hosts (`hostname_in`), so the account's were read by hostname and kept to them here",
					]
				: []),
			...(result.truncated
				? ["Cloudflare gave as many groups as a query may: the rarest event types may be missing"]
				: []),
		];
		return {
			...base,
			...outcomes,
			status: cut ? "partial" : "ok",
			detail: notes.length > 0 ? notes.join(". ") : null,
			filtered,
			read: { from: kept.from, to: kept.to },
			truncated: result.truncated,
		};
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		return { ...base, status: "unavailable", detail: error.message, read: null };
	}
}

// ---------------------------------------------------------------------------
// Readers

/** Five minutes for a window reaching the present, an hour for one that ended (§3.8). */
const FRESH_SECONDS = 300;
const SETTLED_SECONDS = 3600;

/** A reader of the project's scope, kept in the location's cache; `not_configured` with what to set. */
function readerOf<T extends { status: ReadStatus }>(
	name: string,
	env: AccountAnalyticsEnv,
	deps: CrawlerDeps,
	now: () => number,
	none: (detail: string, hosts: string[]) => T,
	read: (scope: Scope, window: TimeWindow, at: number, fetcher: Fetcher) => Promise<T>,
): (window: TimeWindow, host?: string) => Promise<T> {
	const all = scopeOf(env);
	return async (window, host) => {
		if (typeof all === "string") return none(all, listOf(env.CLOUDFLARE_HOSTS));
		const one = host?.toLowerCase();
		// One of the project's hosts, never another site of the account's.
		if (one !== undefined && !all.hosts.includes(one)) {
			return none(
				`${one} is not one of this project's hosts (${all.hosts.join(", ")}): its PROJECTS entry's \`cloudflare_hosts\` names them`,
				all.hosts,
			);
		}
		const scope = one === undefined ? all : { ...all, hosts: [one] };
		const at = now();
		const key = `${name}:${scope.account}:${scope.hosts.join(",")}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as T | null | undefined;
		if (kept) return kept;
		const answer = await read(scope, window, at, deps.fetch ?? ((url, init) => fetch(url, init)));
		// A refusal is asked again next time: a token fixed is read at once.
		if (deps.cache && (answer.status === "ok" || answer.status === "partial")) {
			await deps.cache.put(key, answer, window.to.getTime() > at ? FRESH_SECONDS : SETTLED_SECONDS);
		}
		return answer;
	};
}

/** The project's Core Web Vitals reader (§5.50). */
export function vitalsReaderOf(
	env: AccountAnalyticsEnv,
	deps: CrawlerDeps,
	now: () => number,
): VitalsReader {
	return readerOf(
		"web-vitals",
		env,
		deps,
		now,
		(detail, hosts) => ({
			status: "not_configured",
			detail,
			hosts,
			read: null,
			pages: [],
			truncated: false,
		}),
		(scope, window, at, fetcher) => readVitals(scope, window, at, fetcher),
	);
}

/** The project's Turnstile reader (§4.9). */
export function turnstileReaderOf(
	env: AccountAnalyticsEnv,
	deps: CrawlerDeps,
	now: () => number,
): TurnstileReader {
	return readerOf(
		"turnstile",
		env,
		deps,
		now,
		(detail, hosts) => ({
			...EMPTY_OUTCOMES,
			status: "not_configured",
			detail,
			scope: hosts,
			filtered: null,
			read: null,
			truncated: false,
		}),
		(scope, window, at, fetcher) => readTurnstile(scope, window, at, fetcher),
	);
}

// ---------------------------------------------------------------------------
// Pages served

/**
 * Pages served (`web_served`, API.md §5.46): each page a site served,
 * counted as a plain number for everyone, a visitor who said no among them,
 * by one of two counters, chosen by host without being told:
 *
 * - **The site's own Worker** (`@plovent/worker`'s `servedPages`), into the
 *   deployment's `PAGE_TALLIES` dataset (Workers Analytics Engine): index
 *   the project, blobs its host, path and the visitor's country, `blob4`
 *   empty (an agent's request names its kind there:
 *   `agentRequestsReaderOf`; a search crawl and a page not found theirs:
 *   `crawlsReaderOf`). Read with
 *   Analytics Engine's SQL API (`POST /accounts/<id>/analytics_engine/sql`,
 *   plain SQL, JSON), counted as `SUM(_sample_interval)`, as sampling asks;
 *   the dataset keeps three months. A host it counted any page of in the
 *   window is read from it alone.
 * - **Cloudflare, which serves the site**, for each of the project's
 *   `cloudflare_hosts` no Worker counted: a static site's, a Pages
 *   project's, any whose pages no Worker of Plovent's sees. Read from the
 *   account's `httpRequestsAdaptiveGroups` (GraphQL Analytics API), the
 *   requests of every zone in it by host, which Account Analytics Read
 *   reads with no zone's permission and no zone's id: a page served is a
 *   `GET` from a real client (`requestSource: "eyeball"`) answered 200 with
 *   HTML over HTTP/2 or HTTP/3, as every browser reaches Cloudflare, which
 *   leaves out many scripts (Python's and Node's own clients, not Go's); Cloudflare's verified bots are left out, and
 *   the user agents the deployment's bot filter names (`isBotAgent`),
 *   read first by user agent. What it cannot see, a request's other
 *   headers and its network, a Worker reads, so it counts more of the bots
 *   that pass for browsers. Its counts are Cloudflare's, adaptively
 *   sampled; it keeps at least 31 days on every plan, as `settings` says.
 *
 * The credential is `ACCOUNT_ANALYTICS_TOKEN` (Account Analytics Read), the
 * account `R2_SQL_ACCOUNT_ID`'s, the dataset `PAGE_TALLIES_DATASET`.
 */
export interface ServedEnv {
	ACCOUNT_ANALYTICS_TOKEN?: string;
	R2_SQL_ACCOUNT_ID?: string;
	PAGE_TALLIES_DATASET?: string;
	CLOUDFLARE_HOSTS?: string;
}

/** What counted a host's pages: the site's own Worker, or Cloudflare, which serves it. */
export type ServedSource = "worker" | "cloudflare";

/** What Cloudflare said of the hosts no Worker counted, and why it said nothing where it did not. */
export interface CloudflareServed {
	status: ReadStatus;
	detail: string | null;
	/** The hosts read of Cloudflare: the project's that no Worker counted. */
	hosts: string[];
	/** The part of the window read, epoch ms: null where none was. */
	read: { from: number; to: number } | null;
	/** Whether a read came back with as many groups as it may, or more bots than are left out by name. */
	truncated: boolean;
}

/** Pages served in a window: in all, by day in the project's zone, by page and by country. */
export interface ServedRead {
	status: ReadStatus;
	detail: string | null;
	pages: number;
	days: Array<{ day: string; pages: number }>;
	paths: Array<{ host: string; path: string; pages: number }>;
	countries: Array<{ country: string | null; pages: number }>;
	/** Each host counted, and by what. */
	sources: Array<{ host: string; source: ServedSource; pages: number }>;
	/** Cloudflare's part, where the project names hosts no Worker counted; null where it names none. */
	cloudflare: CloudflareServed | null;
}

/** Reads a window's pages served, its days in `zone` (an IANA name). */
export type ServedReader = (window: TimeWindow, zone: string) => Promise<ServedRead>;

/** A dataset's name, as Analytics Engine takes one. */
const DATASET = /^[A-Za-z0-9_]{1,64}$/;
/** A project's id, as the dataset is indexed by it: nothing that could close a string. */
const PROJECT = /^[A-Za-z0-9_.:-]{1,96}$/;
/** An IANA zone's name. */
const ZONE_NAME = /^[A-Za-z0-9_+\-/]{1,64}$/;

/** The most pages and countries a window names. */
const SERVED_ROWS = 50;

/** The dataset Cloudflare's count of a host's pages is read from, at the account. */
export const SERVED_DATASET = "httpRequestsAdaptiveGroups";

/** The most of the bots' user agents a read leaves out by name: the most frequent. */
export const SERVED_BOT_AGENTS = 500;

/** The most paths and countries read of Cloudflare a span, before the window's are cut to `SERVED_ROWS`. */
const SERVED_GROUPS = 1000;

/** The most spans a window is split into: Cloudflare keeps a month or so. */
const SERVED_SPANS = 40;

/** Spans asked in one request. */
const SERVED_SPANS_A_REQUEST = 4;

/** A time as Analytics Engine's `toDateTime` reads one, in UTC. */
const aeTime = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

/** A count, rounded: from a number or a numeric string, else none. */
const countOf = (value: unknown) => Math.round(numeric(value) ?? 0);

/** A country as Cloudflare places a visitor: two letters, else unknown. */
const countryOf = (value: unknown): string | null =>
	typeof value === "string" && /^[A-Z]{2}$/.test(value) && value !== "XX" && value !== "T1"
		? value
		: null;

/** The day an instant falls on in `zone`, `YYYY-MM-DD`. */
function dayIn(zone: string): (ms: number) => string {
	const format = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	return (ms) => format.format(new Date(ms));
}

/**
 * A page served, as Cloudflare's requests say one: a real client's `GET`,
 * answered 200 with HTML, over HTTP/2 or HTTP/3, no verified bot's, of the
 * hosts named, and none of `bots`' user agents.
 */
function servedFilter(
	hosts: readonly string[],
	span: { from: number; to: number },
	bots: readonly string[],
): string {
	// Both bounds are kept, to the second.
	return [
		`datetime_geq: ${literal(graphqlTime(span.from))}`,
		`datetime_leq: ${literal(graphqlTime(span.to - 1000))}`,
		`requestSource: "eyeball"`,
		`verifiedBotCategory: ""`,
		`clientRequestHTTPMethodName: "GET"`,
		`edgeResponseStatus: 200`,
		`edgeResponseContentTypeName: "html"`,
		`clientRequestHTTPProtocol_in: ["HTTP/2", "HTTP/3"]`,
		`clientRequestHTTPHost_in: ${list(hosts)}`,
		...(bots.length > 0 ? [`userAgent_notin: ${list(bots)}`] : []),
	].join(", ");
}

const accountQuery = (account: string, reads: readonly string[]) => `{
  viewer {
    accounts(filter: { accountTag: ${literal(account)} }) {
      ${reads.join("\n      ")}
    }
  }
}`;

/** The user agents of the hosts' pages served, a span each: the bots among them are left out after. */
export function servedAgentsQuery(
	account: string,
	hosts: readonly string[],
	spans: ReadonlyArray<{ from: number; to: number }>,
	limit: number,
	first = 0,
): string {
	return accountQuery(
		account,
		spans.map(
			(span, i) =>
				`a${first + i}: ${SERVED_DATASET}(limit: ${limit}, orderBy: [count_DESC], filter: { ${servedFilter(hosts, span, [])} }) { count dimensions { userAgent } }`,
		),
	);
}

/** The hosts' pages served, a span each: by host and hour, by host and path, and by host and country. */
export function servedPagesQuery(
	account: string,
	hosts: readonly string[],
	spans: ReadonlyArray<{ from: number; to: number }>,
	limit: number,
	bots: readonly string[],
	first = 0,
): string {
	const groups = Math.min(limit, SERVED_GROUPS);
	return accountQuery(
		account,
		spans.flatMap((span, i) => {
			const filter = servedFilter(hosts, span, bots);
			const read = (alias: string, size: number, dimensions: string) =>
				`${alias}${first + i}: ${SERVED_DATASET}(limit: ${size}, orderBy: [count_DESC], filter: { ${filter} }) { count dimensions { ${dimensions} } }`;
			return [
				read("d", limit, "clientRequestHTTPHost datetimeHour"),
				read("p", groups, "clientRequestHTTPHost clientRequestPath"),
				read("c", groups, "clientRequestHTTPHost clientCountryName"),
			];
		}),
	);
}

/** What was read of one counter: its pages by host and day, by host and path, by host and country. */
interface Counted {
	days: Map<string, Map<string, number>>;
	paths: Map<string, number>;
	countries: Map<string, number>;
}

const counted = (): Counted => ({ days: new Map(), paths: new Map(), countries: new Map() });

const add = (map: Map<string, number>, key: string, pages: number) =>
	map.set(key, (map.get(key) ?? 0) + pages);

/** Two keys in one: a host and its path or country. */
const pair = (host: string, rest: string) => `${host}\n${rest}`;
const unpair = (key: string): [string, string] => {
	const at = key.indexOf("\n");
	return [key.slice(0, at), key.slice(at + 1)];
};

/** Cloudflare's count of the hosts' pages served over a window. Never throws: a refusal is its `detail`. */
export async function readCloudflareServed(
	scope: { account: string; hosts: readonly string[]; token: string },
	window: TimeWindow,
	now: number,
	zone: string,
	fetcher: Fetcher,
	isBotAgent: ((userAgent: string) => boolean) | undefined,
): Promise<{ part: CloudflareServed; counted: Counted }> {
	const hosts = [...scope.hosts];
	const none = (status: ReadStatus, detail: string) => ({
		part: { status, detail, hosts, read: null, truncated: false },
		counted: counted(),
	});
	try {
		const limits = await limitsOf(fetcher, scope.token, scope.account, SERVED_DATASET);
		if (limits.enabled === false) {
			return none(
				"unavailable",
				"Cloudflare does not offer the account's requests by host on its plan",
			);
		}
		const kept = keptWindow(window, now, limits);
		if (kept.from >= kept.to) {
			return none(
				"unavailable",
				`Cloudflare keeps ${daysOf(kept.keeps ?? 0)} of the account's requests on its plan, and the window ended before that`,
			);
		}
		const length = (limits.maxDuration ?? DAY_SECONDS) * 1000;
		const spans: Array<{ from: number; to: number }> = [];
		for (let at = kept.from; at < kept.to && spans.length < SERVED_SPANS; at += length) {
			spans.push({ from: at, to: Math.min(at + length, kept.to) });
		}
		const limit = Math.min(limits.maxPageSize ?? 10_000, 10_000);
		let truncated = false;
		// The bots among the hosts' user agents, the most frequent first: left out by name.
		const bots: string[] = [];
		if (isBotAgent) {
			const agents = new Map<string, number>();
			for (let i = 0; i < spans.length; i += SERVED_SPANS_A_REQUEST) {
				const read = await askAccount(
					fetcher,
					scope.token,
					servedAgentsQuery(
						scope.account,
						hosts,
						spans.slice(i, i + SERVED_SPANS_A_REQUEST),
						limit,
						i,
					),
				);
				for (const [alias, value] of Object.entries(read)) {
					if (!/^a\d+$/.test(alias)) continue;
					const groups = groupsOf(value);
					if (groups.length >= limit) truncated = true;
					for (const group of groups) {
						const agent = group.dimensions?.userAgent;
						if (typeof agent === "string") add(agents, agent, countOf(group.count));
					}
				}
			}
			const named = [...agents].filter(([agent]) => isBotAgent(agent)).sort((a, b) => b[1] - a[1]);
			if (named.length > SERVED_BOT_AGENTS) truncated = true;
			bots.push(...named.slice(0, SERVED_BOT_AGENTS).map(([agent]) => agent));
		}
		const into = counted();
		const day = dayIn(zone);
		for (let i = 0; i < spans.length; i += SERVED_SPANS_A_REQUEST) {
			const read = await askAccount(
				fetcher,
				scope.token,
				servedPagesQuery(
					scope.account,
					hosts,
					spans.slice(i, i + SERVED_SPANS_A_REQUEST),
					limit,
					bots,
					i,
				),
			);
			for (const [alias, value] of Object.entries(read)) {
				const kind = /^([dpc])\d+$/.exec(alias)?.[1];
				if (!kind) continue;
				const groups = groupsOf(value);
				if (groups.length >= (kind === "d" ? limit : Math.min(limit, SERVED_GROUPS))) {
					truncated = true;
				}
				for (const group of groups) {
					const dimensions = group.dimensions ?? {};
					const host =
						typeof dimensions.clientRequestHTTPHost === "string"
							? dimensions.clientRequestHTTPHost.toLowerCase()
							: "";
					const pages = countOf(group.count);
					if (host === "" || pages === 0) continue;
					if (kind === "d") {
						const hour = Date.parse(String(dimensions.datetimeHour ?? ""));
						if (Number.isNaN(hour)) continue;
						const days = into.days.get(host) ?? new Map<string, number>();
						add(days, day(hour), pages);
						into.days.set(host, days);
					} else if (kind === "p") {
						const path = dimensions.clientRequestPath;
						if (typeof path === "string" && path !== "") add(into.paths, pair(host, path), pages);
					} else {
						add(into.countries, pair(host, countryOf(dimensions.clientCountryName) ?? ""), pages);
					}
				}
			}
		}
		const read = { from: kept.from, to: kept.to };
		const detail = kept.cut
			? `Cloudflare keeps ${daysOf(kept.keeps ?? 0)} of the account's requests on its plan: its count is from ${new Date(kept.from).toISOString()} on`
			: truncated
				? "Cloudflare gave as many groups as a read may, or more bots than are left out by name: the rarest pages and countries may be missing, or a few bots counted"
				: null;
		return {
			part: { status: kept.cut ? "partial" : "ok", detail, hosts, read, truncated },
			counted: into,
		};
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		return none("unavailable", error.message);
	}
}

/** What the site's own Workers counted, as Analytics Engine answers: by host and day, by page, by country. */
async function readWorkerServed(
	scope: { account: string; dataset: string; project: string; token: string },
	window: TimeWindow,
	zone: string,
	fetcher: Fetcher,
): Promise<{ status: "ok"; counted: Counted } | { status: "unavailable"; detail: string }> {
	const { account, dataset, project, token } = scope;
	// A page served leaves `blob4` empty; an agent's request names its kind there (`agentRequestsReaderOf`).
	const where = `WHERE index1 = '${project}' AND blob4 = '' AND timestamp >= toDateTime('${aeTime(window.from)}') AND timestamp < toDateTime('${aeTime(window.to)}')`;
	const sql = async (text: string): Promise<Array<Record<string, unknown>>> => {
		const response = await fetcher(
			`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
			{ method: "POST", headers: { authorization: `Bearer ${token}` }, body: text },
		);
		if (!response.ok) throw new Error(`Analytics Engine answered ${response.status}`);
		const body = (await response.json()) as { data?: unknown };
		return Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
	};
	try {
		const [days, paths, countries] = await Promise.all([
			sql(
				`SELECT blob1 AS host, toStartOfInterval(timestamp, INTERVAL '1' DAY, '${zone}') AS day, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY host, day ORDER BY day ASC`,
			),
			sql(
				`SELECT blob1 AS host, blob2 AS path, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY host, path ORDER BY pages DESC LIMIT ${SERVED_ROWS}`,
			),
			sql(
				`SELECT blob1 AS host, blob3 AS country, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY host, country ORDER BY pages DESC LIMIT ${SERVED_ROWS}`,
			),
		]);
		const into = counted();
		for (const row of days) {
			const host = String(row.host ?? "");
			const map = into.days.get(host) ?? new Map<string, number>();
			add(map, String(row.day ?? "").slice(0, 10), countOf(row.pages));
			into.days.set(host, map);
		}
		for (const row of paths) {
			add(into.paths, pair(String(row.host ?? ""), String(row.path ?? "")), countOf(row.pages));
		}
		for (const row of countries) {
			const country = typeof row.country === "string" ? row.country : "";
			add(into.countries, pair(String(row.host ?? ""), country), countOf(row.pages));
		}
		return { status: "ok", counted: into };
	} catch (error) {
		return {
			status: "unavailable",
			detail: `Analytics Engine was not read (${error instanceof Error ? error.message : "error"})`,
		};
	}
}

/** The window's pages served of what each counter counted: its Worker's hosts, then Cloudflare's. */
function servedOf(worker: Counted, cloudflare: Counted, cloudflareHosts: readonly string[]) {
	const days = new Map<string, number>();
	const sources: ServedRead["sources"] = [];
	const total = (map: Map<string, number> | undefined) =>
		[...(map ?? new Map<string, number>()).values()].reduce((all, pages) => all + pages, 0);
	for (const [host, map] of worker.days) {
		for (const [day, pages] of map) add(days, day, pages);
		sources.push({ host, source: "worker", pages: total(map) });
	}
	for (const host of cloudflareHosts) {
		const map = cloudflare.days.get(host);
		for (const [day, pages] of map ?? []) add(days, day, pages);
		sources.push({ host, source: "cloudflare", pages: total(map) });
	}
	const kept = new Set(cloudflareHosts);
	const paths = [
		...[...worker.paths].map(([key, pages]) => ({ key, pages })),
		...[...cloudflare.paths]
			.filter(([key]) => kept.has(unpair(key)[0]))
			.map(([key, pages]) => ({ key, pages })),
	]
		.sort((a, b) => b.pages - a.pages)
		.slice(0, SERVED_ROWS)
		.map(({ key, pages }) => {
			const [host, path] = unpair(key);
			return { host, path, pages };
		});
	const countries = new Map<string, number>();
	for (const [key, pages] of worker.countries) add(countries, unpair(key)[1], pages);
	for (const [key, pages] of cloudflare.countries) {
		const [host, country] = unpair(key);
		if (kept.has(host)) add(countries, country, pages);
	}
	const byDay = [...days]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([day, pages]) => ({ day, pages }));
	return {
		pages: byDay.reduce((all, row) => all + row.pages, 0),
		days: byDay,
		paths,
		countries: [...countries]
			.sort((a, b) => b[1] - a[1])
			.slice(0, SERVED_ROWS)
			.map(([country, pages]) => ({ country: country === "" ? null : country, pages })),
		sources: sources.sort((a, b) => b.pages - a.pages),
	};
}

/** What is read where the deployment cannot: none of it, and why. */
const servedNone = (status: ReadStatus, detail: string): ServedRead => ({
	status,
	detail,
	pages: 0,
	days: [],
	paths: [],
	countries: [],
	sources: [],
	cloudflare: null,
});

/**
 * The project's pages served reader (§5.46), kept in the location's cache
 * as the others are, but for a part that failed, read again next time.
 */
export function servedReaderOf(
	env: ServedEnv,
	deps: CrawlerDeps,
	now: () => number,
	project: string,
): ServedReader {
	return async (window, zone) => {
		const token = env.ACCOUNT_ANALYTICS_TOKEN;
		const account = (env.R2_SQL_ACCOUNT_ID ?? "").trim().toLowerCase();
		const dataset = env.PAGE_TALLIES_DATASET;
		const hosts = listOf(env.CLOUDFLARE_HOSTS).filter((host) => HOST.test(host));
		if (!token || !ACCOUNT_ID.test(account)) {
			return servedNone(
				"not_configured",
				"pages served are read with ACCOUNT_ANALYTICS_TOKEN (Account Analytics Read) at R2_SQL_ACCOUNT_ID's account: a site's Worker's count from PAGE_TALLIES_DATASET, the PAGE_TALLIES binding's dataset, and Cloudflare's of the project's other `cloudflare_hosts`",
			);
		}
		const workerReady = dataset !== undefined && DATASET.test(dataset) && PROJECT.test(project);
		if (!workerReady && hosts.length === 0) {
			return servedNone(
				"not_configured",
				"no counter of pages served is set: a site's Worker's needs PAGE_TALLIES_DATASET, the PAGE_TALLIES binding's dataset; Cloudflare's needs the hosts the project's site is served on, its PROJECTS entry's `cloudflare_hosts` (CLOUDFLARE_HOSTS where the deployment lists no projects)",
			);
		}
		const tz = ZONE_NAME.test(zone) ? zone : "UTC";
		const at = now();
		const key = `web-served:${account}:${dataset ?? ""}:${project}:${hosts.join(",")}:${tz}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as ServedRead | null | undefined;
		if (kept) return kept;
		const fetcher = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
		const [worker, cloudflare] = await Promise.all([
			workerReady
				? readWorkerServed({ account, dataset, project, token }, window, tz, fetcher)
				: Promise.resolve(null),
			hosts.length > 0
				? readCloudflareServed({ account, hosts, token }, window, at, tz, fetcher, deps.isBotAgent)
				: Promise.resolve(null),
		]);
		const workerCounted = worker?.status === "ok" ? worker.counted : counted();
		// A host the site's Worker counted a page of is its alone; Cloudflare's count is of the rest.
		const workerHosts = new Set(
			[...workerCounted.days]
				.filter(([, days]) => [...days.values()].some((n) => n > 0))
				.map(([host]) => host),
		);
		const rest = hosts.filter((host) => !workerHosts.has(host));
		const cloudflarePart: CloudflareServed | null =
			cloudflare && rest.length > 0 ? { ...cloudflare.part, hosts: rest } : null;
		const read = cloudflarePart?.status === "ok" || cloudflarePart?.status === "partial";
		const served = servedOf(
			workerCounted,
			read && cloudflare ? cloudflare.counted : counted(),
			read ? rest : [],
		);
		const failed = [
			...(worker?.status === "unavailable" ? [worker.detail] : []),
			...(cloudflarePart?.status === "unavailable" ? [cloudflarePart.detail ?? ""] : []),
		];
		const nothingRead = worker?.status !== "ok" && !read;
		const status: ReadStatus = nothingRead
			? "unavailable"
			: failed.length > 0 || cloudflarePart?.status === "partial"
				? "partial"
				: "ok";
		const detail =
			[...failed, ...(cloudflarePart?.status === "partial" ? [cloudflarePart.detail ?? ""] : [])]
				.filter(Boolean)
				.join("; ") || null;
		const answer: ServedRead = { status, detail, ...served, cloudflare: cloudflarePart };
		if (deps.cache && failed.length === 0) {
			await deps.cache.put(key, answer, window.to.getTime() > at ? FRESH_SECONDS : SETTLED_SECONDS);
		}
		return answer;
	};
}

// ---------------------------------------------------------------------------
// Agents' requests

/** What an agent asked of the site, as `@plovent/worker` counts it (`@plovent/edge`'s `served.ts`). */
export type AgentKind = "markdown" | "md" | "llms_txt";

const AGENT_KINDS: ReadonlySet<string> = new Set<AgentKind>(["markdown", "md", "llms_txt"]);

/** How an agent's request was known to be its own. */
export type AgentIdentityKind = "signed" | "verified" | "claimed" | "none";

const IDENTITIES: ReadonlySet<string> = new Set<AgentIdentityKind>([
	"signed",
	"verified",
	"claimed",
	"none",
]);

/** One group of agents' requests, as Analytics Engine counts them. */
export interface AgentRequestGroup {
	kind: AgentKind;
	/** The bot its user agent named; null where none. */
	agent: string | null;
	/** Cloudflare's verified bot category; null where none. */
	category: string | null;
	identity: AgentIdentityKind;
	requests: number;
}

/** Agents' requests of a window, counted by the site's own Worker into `PAGE_TALLIES`. */
export interface AgentRequestsRead {
	status: ReadStatus;
	detail: string | null;
	groups: AgentRequestGroup[];
	/** The busiest paths asked, by kind. */
	paths: Array<{ kind: AgentKind; host: string; path: string; requests: number }>;
	/** The hosts Web Bot Auth's `Signature-Agent` named, busiest first. */
	signature_agents: Array<{ host: string; requests: number }>;
	/** Whether a read came back with as many rows as it may. */
	truncated: boolean;
}

/** Reads a window's agents' requests. */
export type AgentRequestsReader = (window: TimeWindow) => Promise<AgentRequestsRead>;

/** The most groups an agents' read names. */
const AGENT_GROUPS = 200;

const agentsNone = (status: ReadStatus, detail: string): AgentRequestsRead => ({
	status,
	detail,
	groups: [],
	paths: [],
	signature_agents: [],
	truncated: false,
});

/**
 * The project's agents' requests (API.md §5.49): what its
 * site's own Worker counted into `PAGE_TALLIES` beside its pages served,
 * each with its kind in `blob4` (`markdown`, `md`, `llms_txt`), then the
 * bot its user agent named, Cloudflare's verified bot category, how it was
 * known (`signed`, `verified`, `claimed`, `none`) and its
 * `Signature-Agent`'s host. Read with Analytics Engine's SQL API, as the
 * pages served are, kept in the location's cache as they are. Only what a
 * Worker of Plovent's served: Cloudflare's own Markdown for Agents' count
 * (`markdownForAgentsAdaptiveGroups`) is the zone's, and not read.
 */
export function agentRequestsReaderOf(
	env: ServedEnv,
	deps: CrawlerDeps,
	now: () => number,
	project: string,
): AgentRequestsReader {
	return async (window) => {
		const token = env.ACCOUNT_ANALYTICS_TOKEN;
		const account = (env.R2_SQL_ACCOUNT_ID ?? "").trim().toLowerCase();
		const dataset = env.PAGE_TALLIES_DATASET;
		if (!token || !ACCOUNT_ID.test(account)) {
			return agentsNone(
				"not_configured",
				"agents' requests are read with ACCOUNT_ANALYTICS_TOKEN (Account Analytics Read) at R2_SQL_ACCOUNT_ID's account, from PAGE_TALLIES_DATASET",
			);
		}
		if (dataset === undefined || !DATASET.test(dataset) || !PROJECT.test(project)) {
			return agentsNone(
				"not_configured",
				"agents' requests are counted by the site's own Worker (`@plovent/worker`) into the PAGE_TALLIES binding's dataset: set PAGE_TALLIES_DATASET to its name",
			);
		}
		const at = now();
		const key = `agent-requests:${account}:${dataset}:${project}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as AgentRequestsRead | null | undefined;
		if (kept) return kept;
		const fetcher = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
		// Agents' kinds alone: a crawl and a page not found share the dataset (`crawlsReaderOf`).
		const where = `WHERE index1 = '${project}' AND blob4 IN ('markdown', 'md', 'llms_txt') AND timestamp >= toDateTime('${aeTime(window.from)}') AND timestamp < toDateTime('${aeTime(window.to)}')`;
		const sql = async (text: string): Promise<Array<Record<string, unknown>>> => {
			const response = await fetcher(
				`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
				{ method: "POST", headers: { authorization: `Bearer ${token}` }, body: text },
			);
			if (!response.ok) throw new Error(`Analytics Engine answered ${response.status}`);
			const body = (await response.json()) as { data?: unknown };
			return Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
		};
		try {
			const [groups, paths, signers] = await Promise.all([
				sql(
					`SELECT blob4 AS kind, blob5 AS agent, blob6 AS category, blob7 AS identity, SUM(_sample_interval) AS requests FROM ${dataset} ${where} GROUP BY kind, agent, category, identity ORDER BY requests DESC LIMIT ${AGENT_GROUPS}`,
				),
				sql(
					`SELECT blob4 AS kind, blob1 AS host, blob2 AS path, SUM(_sample_interval) AS requests FROM ${dataset} ${where} GROUP BY kind, host, path ORDER BY requests DESC LIMIT ${SERVED_ROWS}`,
				),
				sql(
					`SELECT blob8 AS host, SUM(_sample_interval) AS requests FROM ${dataset} ${where} AND blob8 != '' GROUP BY host ORDER BY requests DESC LIMIT ${SERVED_ROWS}`,
				),
			]);
			const kindOf = (value: unknown): AgentKind | null =>
				typeof value === "string" && AGENT_KINDS.has(value) ? (value as AgentKind) : null;
			const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
			const answer: AgentRequestsRead = {
				status: "ok",
				detail: null,
				groups: groups.flatMap((row) => {
					const kind = kindOf(row.kind);
					if (!kind) return [];
					const identity =
						typeof row.identity === "string" && IDENTITIES.has(row.identity)
							? (row.identity as AgentIdentityKind)
							: "none";
					return [
						{
							kind,
							agent: text(row.agent),
							category: text(row.category),
							identity,
							requests: countOf(row.requests),
						},
					];
				}),
				paths: paths.flatMap((row) => {
					const kind = kindOf(row.kind);
					return kind
						? [
								{
									kind,
									host: String(row.host ?? ""),
									path: String(row.path ?? ""),
									requests: countOf(row.requests),
								},
							]
						: [];
				}),
				signature_agents: signers.map((row) => ({
					host: String(row.host ?? ""),
					requests: countOf(row.requests),
				})),
				truncated: groups.length >= AGENT_GROUPS,
			};
			if (deps.cache) {
				await deps.cache.put(
					key,
					answer,
					window.to.getTime() > at ? FRESH_SECONDS : SETTLED_SECONDS,
				);
			}
			return answer;
		} catch (error) {
			return agentsNone(
				"unavailable",
				`Analytics Engine was not read (${error instanceof Error ? error.message : "error"})`,
			);
		}
	};
}

// ---------------------------------------------------------------------------
// What crawlers got, and pages not found

/** One crawler's crawls of a window: how it was known, and what it was answered. */
export interface CrawlerGroup {
	/** The bot its user agent named; null where none. */
	agent: string | null;
	/** Cloudflare's verified bot category; null where none. */
	category: string | null;
	identity: AgentIdentityKind;
	requests: number;
	/** Answered anything but 2xx: a redirect, a 304, an error. */
	non_2xx: number;
	/** Answered 4xx or 5xx. */
	errors: number;
	redirects: number;
	/** Pages that said noindex, by `X-Robots-Tag` or a robots meta tag. */
	noindex: number;
	/** Pages whose canonical pointed elsewhere: another path or host. */
	canonical_elsewhere: number;
}

/** One path as one crawler was answered it in a window. */
export interface CrawlPath extends Omit<CrawlerGroup, "identity"> {
	host: string;
	path: string;
	/** The status of its latest crawl. */
	last_status: number | null;
	/** When it was last crawled, ISO 8601. */
	last_at: string | null;
	/** Its latest crawl's redirect: a path on the host, or another host; null for none. */
	redirect: string | null;
	/** Its latest crawl's canonical: `self`, `none`, a path or a host; null where none was read. */
	canonical: string | null;
}

/** A page not found that people asked for, and where the links to it were. */
export interface MissingPath {
	host: string;
	path: string;
	requests: number;
	last_status: number | null;
	/** The referring page's path where it was the site's own, else its host; null for none. */
	referrers: Array<{ referrer: string | null; internal: boolean; requests: number }>;
}

/** What search crawlers were answered in a window, and the pages not found people asked for (§5.49). */
export interface CrawlsRead {
	status: ReadStatus;
	detail: string | null;
	requests: number;
	days: Array<{ day: string; requests: number; errors: number }>;
	crawlers: CrawlerGroup[];
	/** The busiest paths, and those answered an error, noindex or a canonical elsewhere. */
	paths: CrawlPath[];
	missing: { requests: number; paths: MissingPath[] };
	/** Whether a read came back with as many rows as it may. */
	truncated: boolean;
}

/** Reads a window's crawls, its days in `zone`, kept to a host or a crawler where named. */
export type CrawlsReader = (
	window: TimeWindow,
	zone: string,
	filter?: { host?: string; crawler?: string },
) => Promise<CrawlsRead>;

/** The most paths a crawls' read names of each list. */
const CRAWL_PATHS = 100;
/** The most crawlers a crawls' read names. */
const CRAWLERS = 100;
/** The most referrers read of the pages not found. */
const MISSING_REFERRERS = 500;

/** A crawler's name as a filter may name one: nothing that could close a string. */
const CRAWLER_NAME = /^[^'\\\n]{1,60}$/u;

/** What a crawl was answered, as `@plovent/edge` writes it beside the agents' (`served.ts`). */
const CRAWL_IS = {
	non2xx: "double2 < 200 OR double2 >= 300",
	error: "double2 >= 400",
	redirect: "blob9 != ''",
	noindex: "blob10 = '1'",
	elsewhere: "blob11 NOT IN ('', 'self', 'none')",
} as const;

const crawlsNone = (status: ReadStatus, detail: string | null): CrawlsRead => ({
	status,
	detail,
	requests: 0,
	days: [],
	crawlers: [],
	paths: [],
	missing: { requests: 0, paths: [] },
	truncated: false,
});

/** An Analytics Engine time (`YYYY-MM-DD hh:mm:ss`, UTC) as ISO 8601; null for none. */
const isoOfAe = (value: unknown): string | null =>
	typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
		? `${value.slice(0, 19).replace(" ", "T")}Z`
		: null;

/** The SQL of a window's crawls and pages not found, as `crawlsReaderOf` asks Analytics Engine. */
export function crawlsQueries(
	dataset: string,
	project: string,
	window: TimeWindow,
	zone: string,
	filter: { host?: string; crawler?: string } = {},
): {
	days: string;
	crawlers: string;
	paths: string;
	problems: string;
	missing: string;
	referrers: string;
} {
	const base = `index1 = '${project}' AND timestamp >= toDateTime('${aeTime(window.from)}') AND timestamp < toDateTime('${aeTime(window.to)}')${filter.host ? ` AND blob1 = '${filter.host}'` : ""}`;
	const crawl = `WHERE ${base} AND blob4 = 'crawl'${filter.crawler ? ` AND blob5 = '${filter.crawler}'` : ""}`;
	const missing = `WHERE ${base} AND blob4 = 'missing'`;
	const counts = `SUM(_sample_interval) AS requests, sumIf(_sample_interval, ${CRAWL_IS.non2xx}) AS non_2xx, sumIf(_sample_interval, ${CRAWL_IS.error}) AS errors, sumIf(_sample_interval, ${CRAWL_IS.redirect}) AS redirects, sumIf(_sample_interval, ${CRAWL_IS.noindex}) AS noindex, sumIf(_sample_interval, ${CRAWL_IS.elsewhere}) AS canonical_elsewhere`;
	const pathColumns = `blob1 AS host, blob2 AS path, blob5 AS agent, blob6 AS category, ${counts}, argMax(double2, timestamp) AS last_status, max(timestamp) AS last_at, argMax(blob9, timestamp) AS redirect, argMax(blob11, timestamp) AS canonical`;
	return {
		days: `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY, '${zone}') AS day, SUM(_sample_interval) AS requests, sumIf(_sample_interval, ${CRAWL_IS.error}) AS errors FROM ${dataset} ${crawl} GROUP BY day ORDER BY day ASC`,
		crawlers: `SELECT blob5 AS agent, blob6 AS category, blob7 AS identity, ${counts} FROM ${dataset} ${crawl} GROUP BY agent, category, identity ORDER BY requests DESC LIMIT ${CRAWLERS}`,
		paths: `SELECT ${pathColumns} FROM ${dataset} ${crawl} GROUP BY host, path, agent, category ORDER BY requests DESC LIMIT ${CRAWL_PATHS}`,
		problems: `SELECT ${pathColumns} FROM ${dataset} ${crawl} AND (${CRAWL_IS.error} OR ${CRAWL_IS.noindex} OR ${CRAWL_IS.elsewhere}) GROUP BY host, path, agent, category ORDER BY requests DESC LIMIT ${CRAWL_PATHS}`,
		missing: `SELECT blob1 AS host, blob2 AS path, SUM(_sample_interval) AS requests, argMax(double2, timestamp) AS last_status FROM ${dataset} ${missing} GROUP BY host, path ORDER BY requests DESC LIMIT ${CRAWL_PATHS}`,
		referrers: `SELECT blob1 AS host, blob2 AS path, blob12 AS referrer, SUM(_sample_interval) AS requests FROM ${dataset} ${missing} GROUP BY host, path, referrer ORDER BY requests DESC LIMIT ${MISSING_REFERRERS}`,
	};
}

/**
 * The project's search crawls and pages not found (API.md §5.49, `crawls`):
 * what its site's own Worker counted into `PAGE_TALLIES` beside its pages
 * served, `blob4` `crawl` (the crawler in `blob5` to `blob7` as an agent's
 * request is, then the redirect, noindex and canonical in `blob9` to
 * `blob11`, the status the second double) or `missing` (the referrer in
 * `blob12`, the status the second double). Read with Analytics Engine's
 * SQL API, as the pages served are, kept in the location's cache as they
 * are. A point written before a Worker counted crawls has none of these,
 * and is not read here.
 */
export function crawlsReaderOf(
	env: ServedEnv,
	deps: CrawlerDeps,
	now: () => number,
	project: string,
): CrawlsReader {
	return async (window, zone, filter = {}) => {
		const token = env.ACCOUNT_ANALYTICS_TOKEN;
		const account = (env.R2_SQL_ACCOUNT_ID ?? "").trim().toLowerCase();
		const dataset = env.PAGE_TALLIES_DATASET;
		if (!token || !ACCOUNT_ID.test(account)) {
			return crawlsNone(
				"not_configured",
				"crawls are read with ACCOUNT_ANALYTICS_TOKEN (Account Analytics Read) at R2_SQL_ACCOUNT_ID's account, from PAGE_TALLIES_DATASET",
			);
		}
		if (dataset === undefined || !DATASET.test(dataset) || !PROJECT.test(project)) {
			return crawlsNone(
				"not_configured",
				"crawls are counted by the site's own Worker (`@plovent/worker`) into the PAGE_TALLIES binding's dataset: set PAGE_TALLIES_DATASET to its name",
			);
		}
		const host = filter.host?.toLowerCase();
		const crawler = filter.crawler;
		if (
			(host !== undefined && !HOST.test(host)) ||
			(crawler !== undefined && !CRAWLER_NAME.test(crawler))
		) {
			return crawlsNone("ok", null);
		}
		const tz = ZONE_NAME.test(zone) ? zone : "UTC";
		const at = now();
		const key = `crawls:${account}:${dataset}:${project}:${tz}:${host ?? ""}:${crawler ?? ""}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as CrawlsRead | null | undefined;
		if (kept) return kept;
		const fetcher = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
		const sql = async (text: string): Promise<Array<Record<string, unknown>>> => {
			const response = await fetcher(
				`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
				{ method: "POST", headers: { authorization: `Bearer ${token}` }, body: text },
			);
			if (!response.ok) throw new Error(`Analytics Engine answered ${response.status}`);
			const body = (await response.json()) as { data?: unknown };
			return Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
		};
		const queries = crawlsQueries(dataset, project, window, tz, {
			...(host ? { host } : {}),
			...(crawler ? { crawler } : {}),
		});
		try {
			const [days, crawlers, paths, problems, missing, referrers] = await Promise.all([
				sql(queries.days),
				sql(queries.crawlers),
				sql(queries.paths),
				sql(queries.problems),
				sql(queries.missing),
				sql(queries.referrers),
			]);
			const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
			const status = (value: unknown) => {
				const number = numeric(value);
				return number === null || number === 0 ? null : Math.round(number);
			};
			const countsOf = (row: Record<string, unknown>) => ({
				requests: countOf(row.requests),
				non_2xx: countOf(row.non_2xx),
				errors: countOf(row.errors),
				redirects: countOf(row.redirects),
				noindex: countOf(row.noindex),
				canonical_elsewhere: countOf(row.canonical_elsewhere),
			});
			const byPath = new Map<string, CrawlPath>();
			for (const row of [...paths, ...problems]) {
				const one: CrawlPath = {
					host: String(row.host ?? ""),
					path: String(row.path ?? ""),
					agent: text(row.agent),
					category: text(row.category),
					...countsOf(row),
					last_status: status(row.last_status),
					last_at: isoOfAe(row.last_at),
					redirect: text(row.redirect),
					canonical: text(row.canonical),
				};
				byPath.set(JSON.stringify([one.host, one.path, one.agent, one.category]), one);
			}
			const referred = new Map<string, MissingPath["referrers"]>();
			for (const row of referrers) {
				const pathKey = JSON.stringify([String(row.host ?? ""), String(row.path ?? "")]);
				const referrer = text(row.referrer);
				const list = referred.get(pathKey) ?? [];
				list.push({
					referrer,
					internal: referrer?.startsWith("/") ?? false,
					requests: countOf(row.requests),
				});
				referred.set(pathKey, list);
			}
			const byDay = days.map((row) => ({
				day: String(row.day ?? "").slice(0, 10),
				requests: countOf(row.requests),
				errors: countOf(row.errors),
			}));
			const missingPaths = missing.map((row) => {
				const one = { host: String(row.host ?? ""), path: String(row.path ?? "") };
				return {
					...one,
					requests: countOf(row.requests),
					last_status: status(row.last_status),
					referrers: (referred.get(JSON.stringify([one.host, one.path])) ?? []).slice(0, 10),
				};
			});
			const answer: CrawlsRead = {
				status: "ok",
				detail: null,
				requests: byDay.reduce((all, row) => all + row.requests, 0),
				days: byDay,
				crawlers: crawlers.map((row) => ({
					agent: text(row.agent),
					category: text(row.category),
					identity:
						typeof row.identity === "string" && IDENTITIES.has(row.identity)
							? (row.identity as AgentIdentityKind)
							: "none",
					...countsOf(row),
				})),
				paths: [...byPath.values()].sort(
					(a, b) => b.errors + b.noindex - (a.errors + a.noindex) || b.requests - a.requests,
				),
				missing: {
					requests: missingPaths.reduce((all, row) => all + row.requests, 0),
					paths: missingPaths,
				},
				truncated:
					crawlers.length >= CRAWLERS ||
					paths.length >= CRAWL_PATHS ||
					problems.length >= CRAWL_PATHS ||
					missing.length >= CRAWL_PATHS,
			};
			if (deps.cache) {
				await deps.cache.put(
					key,
					answer,
					window.to.getTime() > at ? FRESH_SECONDS : SETTLED_SECONDS,
				);
			}
			return answer;
		} catch (error) {
			return crawlsNone(
				"unavailable",
				`Analytics Engine was not read (${error instanceof Error ? error.message : "error"})`,
			);
		}
	};
}
