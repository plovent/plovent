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

/**
 * Pages served (`web_served`, API.md §5.46): each page a site's own server
 * served, counted as a plain number by `@plovent/worker` into the
 * deployment's `PAGE_TALLIES` dataset (Workers Analytics Engine), for
 * everyone, a visitor who said no among them: index the project, blobs its
 * host, path and the visitor's country. Read with Analytics Engine's SQL
 * API (`POST /accounts/<id>/analytics_engine/sql`, plain SQL, JSON),
 * counted as `SUM(_sample_interval)`, as sampling asks; the dataset keeps
 * three months. The credential is `ACCOUNT_ANALYTICS_TOKEN` (Account
 * Analytics Read), the account `R2_SQL_ACCOUNT_ID`'s, the dataset
 * `PAGE_TALLIES_DATASET`.
 */
export interface ServedEnv {
	ACCOUNT_ANALYTICS_TOKEN?: string;
	R2_SQL_ACCOUNT_ID?: string;
	PAGE_TALLIES_DATASET?: string;
}

/** Pages served in a window: in all, by day in the project's zone, by page and by country. */
export interface ServedRead {
	status: ReadStatus;
	detail: string | null;
	pages: number;
	days: Array<{ day: string; pages: number }>;
	paths: Array<{ host: string; path: string; pages: number }>;
	countries: Array<{ country: string | null; pages: number }>;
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

/** A time as Analytics Engine's `toDateTime` reads one, in UTC. */
const aeTime = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

/** What is read where the deployment cannot: none of it, and why. */
const servedNone = (status: ReadStatus, detail: string): ServedRead => ({
	status,
	detail,
	pages: 0,
	days: [],
	paths: [],
	countries: [],
});

/** The project's pages served reader (§5.46): kept in the location's cache as the others are. */
export function servedReaderOf(
	env: ServedEnv,
	deps: CrawlerDeps,
	now: () => number,
	project: string,
): ServedReader {
	return async (window, zone) => {
		const token = env.ACCOUNT_ANALYTICS_TOKEN;
		const account = env.R2_SQL_ACCOUNT_ID;
		const dataset = env.PAGE_TALLIES_DATASET;
		if (!token || !account || !dataset) {
			return servedNone(
				"not_configured",
				"pages served are read with ACCOUNT_ANALYTICS_TOKEN (Account Analytics Read), R2_SQL_ACCOUNT_ID and PAGE_TALLIES_DATASET, the PAGE_TALLIES binding's dataset",
			);
		}
		if (!ACCOUNT_ID.test(account) || !DATASET.test(dataset) || !PROJECT.test(project)) {
			return servedNone(
				"not_configured",
				"R2_SQL_ACCOUNT_ID, PAGE_TALLIES_DATASET or the project's id is not one",
			);
		}
		const tz = ZONE_NAME.test(zone) ? zone : "UTC";
		const at = now();
		const key = `web-served:${account}:${dataset}:${project}:${tz}:${window.from.getTime()}:${window.to.getTime()}`;
		const kept = (await deps.cache?.get(key)) as ServedRead | null | undefined;
		if (kept) return kept;
		const fetcher = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
		const where = `WHERE index1 = '${project}' AND timestamp >= toDateTime('${aeTime(window.from)}') AND timestamp < toDateTime('${aeTime(window.to)}')`;
		const sql = async (text: string): Promise<Array<Record<string, unknown>>> => {
			const response = await fetcher(
				`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
				{ method: "POST", headers: { authorization: `Bearer ${token}` }, body: text },
			);
			if (!response.ok) throw new Error(`Analytics Engine answered ${response.status}`);
			const body = (await response.json()) as { data?: unknown };
			return Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
		};
		const number = (value: unknown) => {
			const n = Number(value);
			return Number.isFinite(n) ? Math.round(n) : 0;
		};
		try {
			const [days, paths, countries] = await Promise.all([
				sql(
					`SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY, '${tz}') AS day, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY day ORDER BY day ASC`,
				),
				sql(
					`SELECT blob1 AS host, blob2 AS path, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY host, path ORDER BY pages DESC LIMIT ${SERVED_ROWS}`,
				),
				sql(
					`SELECT blob3 AS country, SUM(_sample_interval) AS pages FROM ${dataset} ${where} GROUP BY country ORDER BY pages DESC LIMIT ${SERVED_ROWS}`,
				),
			]);
			const byDay = days.map((row) => ({
				day: String(row.day ?? "").slice(0, 10),
				pages: number(row.pages),
			}));
			const answer: ServedRead = {
				status: "ok",
				detail: null,
				pages: byDay.reduce((all, row) => all + row.pages, 0),
				days: byDay,
				paths: paths.map((row) => ({
					host: String(row.host ?? ""),
					path: String(row.path ?? ""),
					pages: number(row.pages),
				})),
				countries: countries.map((row) => ({
					country: typeof row.country === "string" && row.country !== "" ? row.country : null,
					pages: number(row.pages),
				})),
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
			return servedNone(
				"unavailable",
				`Analytics Engine was not read (${error instanceof Error ? error.message : "error"})`,
			);
		}
	};
}
