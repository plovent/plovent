/**
 * One run of a project's daily site audit (API.md §5.72), in steps a
 * Workflow keeps (`../ads/workflow.ts`, the ad reads' `AD_READS`, with
 * `source: "site_audit"`):
 *
 * 1. **start**: the run is the project's ad accounts object's to make;
 * 2. **sitemaps**: each host's `robots.txt` read, its sitemaps found (its
 *    `Sitemap:` lines, else `/sitemap.xml`, else `/sitemap-index.xml`) and
 *    indexes walked, 50 sitemaps a run at most, written to
 *    `site_audit_sitemaps`; the URLs listed told to the object, which keeps
 *    them and answers the day's turn, those never fetched first;
 * 3. **indexnow**, where the project sets `indexnow` (`indexnow.ts`): the
 *    sitemap URLs found new or with a `lastmod` moved since the run before
 *    posted to IndexNow, one post a host, its answer told to the object;
 * 4. **pages**, 20 a step, one at a time: each fetched as `PloventAudit`
 *    (never as Googlebot), redirects followed and each hop kept, unless
 *    `robots.txt` keeps the audit out; read as `seocheck`'s pages are;
 *    written to `site_audit_pages`, the URL's row of the day replaced;
 * 5. **finish**: the outcome told to the object.
 *
 * Only the project's own hosts are fetched (`refusalOf`), a sitemap URL on
 * any other left unfetched and counted. A further step between the pages
 * and the end (Google's own view of a page, asked of Search Console) reads
 * the turn and the rows as they are here. Network failures are a page's
 * row, never thrown; a catalog's failure is thrown, for the Workflow to
 * retry the step.
 */

import type { AdSteps } from "../ads/read.ts";
import { AdReadError, type GoogleServiceAccount, type SetupProblem } from "../ads/types.ts";
import { type AdTarget, replaceRowsByKey } from "../ads/write.ts";
import { type Fetch, searchToken, type SearchWho } from "../search/google.ts";
import { inspectionRowOf, inspectThrottle, inspectUrl } from "../search/inspect.ts";
import {
	type FetchBudget,
	type Fetched,
	fetchPage,
	MAX_REDIRECTS,
	refusalOf,
	type SiteFetcher,
} from "./fetch.ts";
import { auditFindings, auditPageRowOf } from "./findings.ts";
import { type IndexNowPlan, postIndexNow } from "./indexnow.ts";
import type { AuditListed } from "./object.ts";
import { readPage } from "./page.ts";
import { parseRobots, type Robots, robotsAllows } from "./robots.ts";
import { parseSitemap } from "./sitemap.ts";
import {
	AUDIT_TABLES,
	type AuditTableKind,
	auditDayKey,
	auditInspectKey,
	auditPageKey,
	auditTableName,
} from "./tables.ts";
import {
	AUDIT_AGENT,
	AUDIT_PAGES_PER_STEP,
	AUDIT_ROBOTS_TOKEN,
	AUDIT_SITEMAP_READ_BYTES,
	AUDIT_SITEMAPS_MAX,
	AUDIT_URLS_KEPT,
	type AuditHostRead,
	type AuditReadParams,
	type AuditRunContext,
	type AuditRunOutcome,
	type AuditUrl,
	GOOGLEBOT_TOKEN,
	INSPECT_PER_STEP,
	type InspectPlan,
} from "./types.ts";

export interface AuditReadObject {
	startRun(run: string): Promise<AuditRunContext | null>;
	/** Whether the run may go on: still running. */
	active(run: string): Promise<boolean>;
	/** What the sitemaps listed: the day's turn answered. */
	listed(run: string, listed: AuditListed): Promise<AuditUrl[]>;
	/** A step's pages fetched, and by URL the kinds found of each page alone. */
	fetched(
		run: string,
		step: number,
		urls: string[],
		requests: number,
		findings: Record<string, string[]>,
	): Promise<unknown>;
	/** The URLs to ask URL Inspection about, and the connections whose keys ask. */
	inspectPlan(run: string): Promise<InspectPlan>;
	/** A step's URLs inspected, and the properties that stopped. */
	inspected(
		run: string,
		step: number,
		urls: string[],
		requests: number,
		problems: Array<{ property: string; problem: SetupProblem }>,
	): Promise<unknown>;
	finishRun(run: string, outcome: AuditRunOutcome): Promise<unknown>;
	/** Tables the run made or wrote: SQL may read them from now on. */
	tablesMade(kinds: AuditTableKind[]): Promise<unknown>;
	/** What the run posts to IndexNow; null where nothing is. */
	indexNowPlan(run: string): Promise<IndexNowPlan | null>;
	/** A host's IndexNow post answered. */
	indexNowPosted(
		run: string,
		post: { host: string; urls: string[]; status: number | null },
	): Promise<unknown>;
}

export interface AuditReadDeps {
	object: AuditReadObject;
	fetch: SiteFetcher;
	now: () => number;
	target(): AdTarget;
	/** How Google is asked about the pages: absent, no URL Inspection. */
	inspection?: {
		/** A connection's key, opened. */
		credential(connection: { id: string; sealed: string }): Promise<GoogleServiceAccount>;
		fetch: Fetch;
		/** Waits within a step, between paced calls. */
		wait: (ms: number) => Promise<void>;
	};
}

/** `robots.txt` as a step keeps it: the groups naming Googlebot, the audit or everyone. */
type RobotsKept = Record<string, Robots | null>;

/** What of `robots.txt` is read: Google reads 500 KiB. */
const ROBOTS_MAX_BYTES = 512_000;
/** What of a text field is kept. */
const TEXT_KEPT = 1_000;
/** What of a page's JSON-LD shapes is kept, as text. */
const JSONLD_KEPT = 16_000;

const XML_ACCEPT = "application/xml, text/xml;q=0.9, */*;q=0.1";

/** The groups a page's turn is read against: Googlebot's, the audit's, everyone's. */
function kept(robots: Robots): Robots {
	const wanted = new Set([GOOGLEBOT_TOKEN, AUDIT_ROBOTS_TOKEN, "*"]);
	return {
		groups: robots.groups
			.filter((group) => group.agents.some((agent) => wanted.has(agent)))
			.map((group) => ({ ...group, agents: group.agents.filter((agent) => wanted.has(agent)) })),
		sitemaps: robots.sitemaps,
		signals: [],
	};
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** A response's size: its `Content-Length` where it says one, else what was read. */
function sizeOf(fetched: Fetched): number {
	const said = Number(fetched.headers?.get("content-length") ?? Number.NaN);
	const read = fetched.html === null ? 0 : byteLength(fetched.html);
	return Number.isFinite(said) && said > read ? said : read;
}

/**
 * Whether `X-Robots-Tag` tells Googlebot not to index the page: a
 * directive for every crawler, or one for `googlebot`.
 */
export function headerNoindex(header: string | null | undefined): boolean {
	if (!header) return false;
	return header.split(/,(?=\s*[a-z][a-z-]*\s*:)/iu).some((part) => {
		const named = /^\s*([a-z][a-z-]*)\s*:\s*(.*)$/iu.exec(part);
		const agent =
			named && named[1] !== undefined && named[1].toLowerCase() !== "unavailable_after"
				? named[1]
				: null;
		const directives = agent !== null ? (named?.[2] ?? "") : part;
		return (
			(agent === null || agent.toLowerCase() === GOOGLEBOT_TOKEN) &&
			/\b(noindex|none)\b/iu.test(directives)
		);
	});
}

/** Each host's `robots.txt` and sitemaps read: the sitemaps' rows and the page URLs they list. */
async function readSitemaps(
	deps: AuditReadDeps,
	run: AuditRunContext["run"],
	budget: FetchBudget,
): Promise<{
	rows: Record<string, unknown>[];
	listed: AuditListed;
	robots: RobotsKept;
}> {
	const hosts = new Set(run.hosts);
	const rows: Record<string, unknown>[] = [];
	const robotsKept: RobotsKept = {};
	const read: AuditHostRead[] = [];
	const urls = new Map<string, AuditUrl>();
	let offHost = 0;
	let sitemapsRead = 0;
	const own = (raw: string): URL | null => {
		try {
			const url = new URL(raw);
			url.hash = "";
			return refusalOf(url, hosts) === null ? url : null;
		} catch {
			return null;
		}
	};
	for (const host of run.hosts) {
		const origin = `https://${host}`;
		const robotsFetched = await fetchPage(deps.fetch, `${origin}/robots.txt`, {
			agent: AUDIT_AGENT,
			hosts,
			budget,
			anyType: true,
			maxBytes: ROBOTS_MAX_BYTES,
			accept: "text/plain, */*;q=0.1",
		});
		const robots =
			robotsFetched.status === 200 && !robotsFetched.failed
				? parseRobots(robotsFetched.html ?? "")
				: null;
		robotsKept[host] = robots ? kept(robots) : null;
		const named = new Set<string>();
		for (const line of robots?.sitemaps ?? []) {
			const url = own(line);
			if (url) named.add(url.href);
		}
		const hostRead: AuditHostRead = {
			host,
			robots_status: robotsFetched.status,
			sitemaps: 0,
			listed: 0,
		};
		read.push(hostRead);
		// Named in robots.txt, else the usual paths, the second only where the first is no sitemap.
		const fallbacks =
			named.size > 0 ? [] : [`${origin}/sitemap.xml`, `${origin}/sitemap-index.xml`];
		const queue: Array<{ url: string; parent: string | null }> = [...named].map((url) => ({
			url,
			parent: null,
		}));
		const seen = new Set<string>(queue.map((one) => one.url));
		let found = false;
		const walk = async (): Promise<void> => {
			while (queue.length > 0 && sitemapsRead < AUDIT_SITEMAPS_MAX) {
				const { url, parent } = queue.shift() as { url: string; parent: string | null };
				sitemapsRead += 1;
				hostRead.sitemaps += 1;
				const fetched = await fetchPage(deps.fetch, url, {
					agent: AUDIT_AGENT,
					hosts,
					budget,
					anyType: true,
					maxBytes: AUDIT_SITEMAP_READ_BYTES,
					accept: XML_ACCEPT,
					gunzip: true,
				});
				const ok = fetched.status === 200 && !fetched.failed;
				const parsed =
					ok && !fetched.gunzipError ? parseSitemap(fetched.html ?? "", AUDIT_URLS_KEPT) : null;
				const error = fetched.failed
					? `${fetched.failed.code}: ${fetched.failed.detail}`
					: fetched.status !== 200
						? `answered ${fetched.status}`
						: fetched.gunzipError
							? `gzipped, but it does not decompress: ${fetched.gunzipError}`
							: fetched.truncated
								? `only its first ${AUDIT_SITEMAP_READ_BYTES / 1_048_576} MiB were read${fetched.gunzipped ? " decompressed" : ""}${parsed?.error ? `; ${parsed.error}` : ""}`
								: (parsed?.error ?? null);
				if (parsed?.kind) found = true;
				rows.push({
					date: run.day,
					host,
					url,
					parent,
					fetched_at: deps.now(),
					status: fetched.status,
					kind: parsed?.kind ?? null,
					url_count: parsed?.count ?? null,
					bytes: sizeOf(fetched),
					truncated: fetched.truncated,
					parse_error: error,
					in_robots: named.has(url),
					run: run.id,
					day_key: auditDayKey(host, run.day),
				});
				for (const entry of parsed?.entries ?? []) {
					const target = own(entry.loc);
					if (!target) {
						offHost += 1;
						continue;
					}
					if (parsed?.kind === "sitemapindex") {
						if (seen.has(target.href)) continue;
						seen.add(target.href);
						queue.push({ url: target.href, parent: url });
						continue;
					}
					hostRead.listed += 1;
					if (urls.has(target.href) || urls.size >= AUDIT_URLS_KEPT) continue;
					urls.set(target.href, {
						url: target.href,
						host: target.hostname.toLowerCase(),
						sitemap: url,
						lastmod: entry.lastmod,
					});
				}
			}
		};
		await walk();
		for (const fallback of fallbacks) {
			if (found || sitemapsRead >= AUDIT_SITEMAPS_MAX) break;
			seen.add(fallback);
			queue.push({ url: fallback, parent: null });
			await walk();
		}
	}
	return {
		rows,
		robots: robotsKept,
		listed: { read, urls: [...urls.values()], off_host: offHost, requests: budget.used },
	};
}

/** A page's row: fetched as the audit, read as `seocheck` reads one; robots.txt's word kept. */
async function pageRow(
	deps: AuditReadDeps,
	run: AuditRunContext["run"],
	page: AuditUrl,
	robots: Robots | null,
	budget: FetchBudget,
): Promise<Record<string, unknown>> {
	const url = new URL(page.url);
	const path = `${url.pathname}${url.search}`;
	const row: Record<string, unknown> = {
		date: run.day,
		host: page.host,
		url: page.url,
		sitemap: page.sitemap,
		lastmod: page.lastmod,
		fetched_at: deps.now(),
		robots_blocked: robots ? !robotsAllows(robots, GOOGLEBOT_TOKEN, path) : false,
		noindex: false,
		hops: 0,
		truncated: false,
		run: run.id,
		page_key: auditPageKey(run.day, page.url),
	};
	if (robots && !robotsAllows(robots, AUDIT_ROBOTS_TOKEN, path)) {
		row.error = "robots: robots.txt keeps PloventAudit from the page, so it was not fetched";
		return row;
	}
	const fetched = await fetchPage(deps.fetch, page.url, {
		agent: AUDIT_AGENT,
		hosts: new Set(run.hosts),
		budget,
	});
	row.status = fetched.status;
	row.final_url = fetched.final;
	row.hops = fetched.hops.length;
	row.hop_statuses = fetched.hops.map((hop) => hop.status).join(",") || null;
	row.content_type = fetched.headers?.get("content-type")?.split(";")[0]?.trim() ?? null;
	row.error = fetched.failed ? `${fetched.failed.code}: ${fetched.failed.detail}` : null;
	row.truncated = fetched.truncated;
	if (fetched.html === null) return row;
	const signals = readPage(fetched.html, fetched.final);
	const header = headerNoindex(fetched.headers?.get("x-robots-tag"));
	const cut = (text: string | null) => (text === null ? null : text.slice(0, TEXT_KEPT));
	row.noindex = signals.noindex || header;
	row.noindex_source =
		[...(signals.noindex ? ["meta"] : []), ...(header ? ["header"] : [])].join(",") || null;
	row.canonical = cut(signals.canonical);
	row.title = cut(signals.title);
	row.description = cut(signals.description);
	row.h1 = cut(signals.h1);
	row.h1_count = signals.h1_count;
	const types = [
		...new Set(
			signals.jsonld.flatMap((item) => {
				const type = item["@type"];
				return typeof type === "string" ? [type] : Array.isArray(type) ? type : [];
			}),
		),
	];
	row.jsonld_types = types.length > 0 ? JSON.stringify(types) : null;
	// The shapes kept whole, as many as fit: a cut one would read as missing what it holds.
	const shapes: unknown[] = [];
	let size = 2;
	for (const shape of signals.jsonld) {
		const text = JSON.stringify(shape);
		if (size + text.length + 1 > JSONLD_KEPT) break;
		shapes.push(shape);
		size += text.length + 1;
	}
	row.jsonld = shapes.length > 0 ? JSON.stringify(shapes) : null;
	row.jsonld_errors =
		signals.jsonld_errors.length > 0 ? JSON.stringify(signals.jsonld_errors) : null;
	row.hreflang = signals.hreflang.length > 0 ? JSON.stringify(signals.hreflang) : null;
	row.bytes = byteLength(fetched.html);
	return row;
}

/** One run of the audit, in steps. */
export async function runSiteAudit(
	steps: AdSteps,
	deps: AuditReadDeps,
	params: AuditReadParams,
): Promise<void> {
	const context = await steps.do("start", () => deps.object.startRun(params.run));
	if (!context) return;
	const { run } = context;
	const made = new Set<AuditTableKind>();
	const target = () => deps.target();
	let requests = 0;
	let fetched = 0;

	const discovered = await steps.do("sitemaps", async () => {
		const budget: FetchBudget = {
			used: 0,
			max: (AUDIT_SITEMAPS_MAX + run.hosts.length) * (MAX_REDIRECTS + 1),
		};
		const { rows, listed, robots } = await readSitemaps(deps, run, budget);
		await replaceRowsByKey(
			target(),
			AUDIT_TABLES.sitemaps,
			auditTableName(target().project, "sitemaps"),
			{
				column: AUDIT_TABLES.sitemaps.key,
				replaced: run.hosts.map((host) => auditDayKey(host, run.day)),
				rows,
				batch: `audit:${run.id}:sitemaps`,
				summary: { "plovent.site-audit": run.id },
			},
		);
		const turn = await deps.object.listed(run.id, listed);
		return { turn, robots, requests: budget.used };
	});
	made.add("sitemaps");
	requests += discovered.requests;

	// IndexNow, where the project sets it: what changed in the sitemaps, one post a host.
	await steps.do("indexnow", async () => {
		const plan = await deps.object.indexNowPlan(run.id);
		if (!plan) return 0;
		for (const one of plan.hosts) {
			const status = await postIndexNow(deps.fetch, plan.key, one.host, one.urls);
			await deps.object.indexNowPosted(run.id, { host: one.host, urls: one.urls, status });
		}
		return plan.hosts.length;
	});

	const turn = discovered.turn;
	for (let step = 0; step * AUDIT_PAGES_PER_STEP < turn.length; step++) {
		const pages = turn.slice(step * AUDIT_PAGES_PER_STEP, (step + 1) * AUDIT_PAGES_PER_STEP);
		const done = await steps.do(`pages ${step + 1}`, async () => {
			if (!(await deps.object.active(run.id))) return { stopped: true, rows: 0, requests: 0 };
			const budget: FetchBudget = { used: 0, max: pages.length * (MAX_REDIRECTS + 1) };
			const rows: Record<string, unknown>[] = [];
			// One at a time: a host is never asked two pages at once.
			for (const page of pages) {
				rows.push(await pageRow(deps, run, page, discovered.robots[page.host] ?? null, budget));
			}
			await replaceRowsByKey(
				target(),
				AUDIT_TABLES.pages,
				auditTableName(target().project, "pages"),
				{
					column: AUDIT_TABLES.pages.key,
					replaced: rows.map((row) => String(row.page_key)),
					rows,
					batch: `audit:${run.id}:pages:${step + 1}`,
					summary: { "plovent.site-audit": run.id },
				},
			);
			// Each page's own findings, warnings and errors: what URL Inspection asks Google about next.
			const findings: Record<string, string[]> = {};
			for (const row of rows) {
				const kinds = auditFindings([auditPageRowOf(row)], [])
					.filter((finding) => finding.severity !== "info")
					.map((finding) => finding.kind);
				if (kinds.length > 0) findings[String(row.url)] = kinds;
			}
			await deps.object.fetched(
				run.id,
				step + 1,
				pages.map((page) => page.url),
				budget.used,
				findings,
			);
			return { stopped: false, rows: rows.length, requests: budget.used };
		});
		if (done.stopped) return;
		made.add("pages");
		fetched += done.rows;
		requests += done.requests;
	}

	if (deps.inspection) {
		const inspected = await inspect(steps, deps, run, deps.inspection);
		if (inspected === "stopped") return;
		if (inspected) made.add("inspection");
	}

	await steps.do("finish", async () => {
		if (made.size > 0) await deps.object.tablesMade([...made]);
		await deps.object.finishRun(run.id, {
			status: "completed",
			fetched,
			requests,
			error: null,
		});
		return true;
	});
}

/** What an inspect step did: never the key, never Google's whole answer. */
type InspectStep = {
	stopped: boolean;
	rows: number;
	requests: number;
	/** Connections asked no more this run. */
	ended: string[];
};

/**
 * The run's URL Inspection: the object's choice, then 50 URLs a step. Its
 * end: whether any row was written, or `stopped` where the run was.
 */
async function inspect(
	steps: AdSteps,
	deps: AuditReadDeps,
	run: AuditRunContext["run"],
	google: NonNullable<AuditReadDeps["inspection"]>,
): Promise<boolean | "stopped"> {
	const plan = await steps.do("inspection", () => deps.object.inspectPlan(run.id));
	if (plan.targets.length === 0) return false;
	const connections = new Map(plan.connections.map((one) => [one.id, one]));
	const ended = new Set<string>();
	let wrote = false;
	for (let step = 0; step * INSPECT_PER_STEP < plan.targets.length; step++) {
		const batch = plan.targets.slice(step * INSPECT_PER_STEP, (step + 1) * INSPECT_PER_STEP);
		const stoppedBefore = [...ended];
		const done = await steps.do<InspectStep>(`inspect ${step + 1}`, async () => {
			if (!(await deps.object.active(run.id)))
				return { stopped: true, rows: 0, requests: 0, ended: [] };
			const callDeps = { fetch: google.fetch, now: deps.now, wait: google.wait };
			const throttle = inspectThrottle(callDeps);
			const off = new Set(stoppedBefore);
			const newlyEnded: string[] = [];
			const problems: Array<{ property: string; problem: SetupProblem }> = [];
			const tokens = new Map<string, { who: SearchWho; token: string }>();
			const rows: Record<string, unknown>[] = [];
			const asked: string[] = [];
			let requests = 0;
			const counted = () => {
				requests++;
			};
			const stop = (id: string, property: string, problem: SetupProblem) => {
				off.add(id);
				newlyEnded.push(id);
				problems.push({ property, problem });
			};
			for (const target of batch) {
				const connection = connections.get(target.connection);
				if (!connection || off.has(connection.id)) continue;
				try {
					let open = tokens.get(connection.id);
					if (!open) {
						let key: GoogleServiceAccount;
						try {
							key = await google.credential(connection);
						} catch {
							stop(connection.id, connection.property, {
								code: "credential_unreadable",
								message: "The connection's key could not be opened",
								fix: "Give the connection its key again (PATCH /v0/search_console/{id}), then test it.",
							});
							continue;
						}
						const who: SearchWho = { property: connection.property, key };
						open = { who, token: await searchToken(key, callDeps) };
						tokens.set(connection.id, open);
					}
					const result = await inspectUrl(
						open.token,
						open.who,
						target.url,
						callDeps,
						throttle,
						counted,
					);
					rows.push(
						inspectionRow(run, target, connection.property, deps.now(), inspectionRowOf(result)),
					);
					asked.push(target.url);
				} catch (error) {
					if (!(error instanceof AdReadError)) throw error;
					// Google refused the URL alone (a 400): its row says so, the rest are asked.
					if (error.kind === "invalid") {
						rows.push(
							inspectionRow(run, target, connection.property, deps.now(), {
								error: `${error.problem.code}: ${error.problem.message}`,
							}),
						);
						asked.push(target.url);
						continue;
					}
					stop(connection.id, connection.property, error.problem);
				}
			}
			if (rows.length > 0) {
				await replaceRowsByKey(
					deps.target(),
					AUDIT_TABLES.inspection,
					auditTableName(deps.target().project, "inspection"),
					{
						column: AUDIT_TABLES.inspection.key,
						replaced: rows.map((row) => String(row.inspect_key)),
						rows,
						batch: `audit:${run.id}:inspect:${step + 1}`,
						summary: { "plovent.site-audit": run.id },
					},
				);
			}
			await deps.object.inspected(run.id, step + 1, asked, requests, problems);
			return { stopped: false, rows: rows.length, requests, ended: newlyEnded };
		});
		if (done.stopped) return "stopped";
		if (done.rows > 0) wrote = true;
		for (const id of done.ended) ended.add(id);
		if (plan.connections.every((one) => ended.has(one.id))) break;
	}
	return wrote;
}

/** An inspection's row: the URL's day, why it was asked, and Google's answer as kept. */
function inspectionRow(
	run: AuditRunContext["run"],
	target: InspectPlan["targets"][number],
	property: string,
	at: number,
	answer: Record<string, unknown>,
): Record<string, unknown> {
	return {
		date: run.day,
		url: target.url,
		property,
		inspected_at: at,
		reason: target.reason,
		audit_sitemap: target.sitemap,
		...answer,
		run: run.id,
		inspect_key: auditInspectKey(run.day, target.url),
	};
}
