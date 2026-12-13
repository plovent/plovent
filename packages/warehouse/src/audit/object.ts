/**
 * A project's daily site audit (API.md §5.72), as its ad accounts object
 * keeps it (`AdsDO`, `../ads/object.ts`). The hourly cron gives it the
 * project's own hosts and pages a day (`tick`); from `AUDIT_HOUR_UTC` on,
 * once a UTC day, it starts a run: an `AD_READS` Workflow instance named
 * by the run, with `source: "site_audit"`, which reports back here. A run
 * silent six hours is failed as lost; a project whose hosts are gone has
 * its settings dropped and starts none.
 *
 * **URL Inspection.** Where one of the project's Search Console connections
 * (`../search/`, kept in the same object) covers a URL, a run asks Google's
 * index status of up to `inspect_per_day` URLs: first the pages with the
 * most impressions over the last 28 days read, then the sitemap URLs the
 * audit found something of at their latest fetch, then the other sitemap
 * URLs, those never inspected first. A URL inspected in the last seven days
 * is not asked again unless it has a finding it did not have then.
 *
 * **IndexNow.** Where the project sets `indexnow`, the sitemap URLs a run
 * finds new, or whose `lastmod` moved, wait to be posted (`indexnow.ts`).
 * The first run with it on, or with a new key, takes the sitemaps as they
 * are and posts nothing: what was there before is not news. A post taken,
 * or refused for good, ends its URLs' wait; one refused for now (the key
 * file not reachable, too many posts, no answer) leaves them for the next
 * run. Turned off, nothing waits, and turned on again it starts over.
 */

import { RUN_LOST_MS } from "../ads/state.ts";
import { dayOf, type SetupProblem } from "../ads/types.ts";
import { propertyCoversUrl } from "../search/property.ts";
import { SearchState } from "../search/state.ts";
import type { SearchConnection } from "../search/types.ts";
import type { Sql } from "../store.ts";
import {
	type IndexNowPlan,
	type IndexNowPost,
	type IndexNowState,
	INDEXNOW_URLS_PER_POST,
	indexNowKeyLocation,
	indexNowOutcomeOf,
	isIndexNowKey,
} from "./indexnow.ts";
import { AuditState } from "./state.ts";
import type { AuditTableKind } from "./tables.ts";
import {
	AUDIT_HOUR_UTC,
	type AuditConfig,
	type AuditHostRead,
	type AuditReadParams,
	type AuditRun,
	type AuditRunContext,
	type AuditRunOutcome,
	type AuditUrl,
	INSPECT_AGAIN_DAYS,
	type InspectPlan,
	type InspectTarget,
	inspectPerDayOf,
	tagOf,
} from "./types.ts";

const DAY = 86_400_000;
/** Inspections remembered: past this, a URL is as if never inspected. */
const INSPECTED_KEPT_DAYS = 90;

/** What starts a run's Workflow. */
export interface AuditRunStarter {
	start(params: AuditReadParams): Promise<void>;
}

/** What a tick did: a run started, or why none was. */
export type AuditTick =
	| { started: AuditRun }
	| { started: null; reason: "no_hosts" | "not_yet" | "ran_today" | "running" | "not_started" };

/** What a run's sitemaps listed, as its Workflow reports it. */
export interface AuditListed {
	read: AuditHostRead[];
	urls: AuditUrl[];
	off_host: number;
	requests: number;
}

export class SiteAudits {
	readonly state: AuditState;
	/** The project's Search Console connections and pages by impressions, kept beside it. */
	private readonly search: SearchState;
	private readonly project: string;
	private readonly starter: AuditRunStarter;
	private readonly now: () => number;

	constructor(sql: Sql, project: string, starter: AuditRunStarter, now: () => number = Date.now) {
		this.state = new AuditState(sql);
		this.search = new SearchState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
	}

	/**
	 * The hourly cron's call: what the audit reads kept (none, where the
	 * project names no host), a lost run failed, and the day's run started
	 * where it is due.
	 */
	async tick(config: AuditConfig | null): Promise<AuditTick> {
		const now = this.now();
		const running = this.state.running();
		if (running && running.started_at + RUN_LOST_MS <= now) {
			this.state.putRun({
				...running,
				status: "failed",
				finished_at: now,
				error: {
					code: "run_lost",
					message: "the audit said nothing for six hours",
					fix: "Nothing: tomorrow's run fetches the pages it did not.",
				},
			});
		}
		this.state.putConfig(config && config.hosts.length > 0 ? config : null);
		if (!config || config.hosts.length === 0) return { started: null, reason: "no_hosts" };
		if (new Date(now).getUTCHours() < AUDIT_HOUR_UTC) return { started: null, reason: "not_yet" };
		if (this.state.running()) return { started: null, reason: "running" };
		const day = dayOf(now);
		if (this.state.runsOn(day) > 0) return { started: null, reason: "ran_today" };
		return this.start(config, day, now);
	}

	private async start(config: AuditConfig, day: string, now: number): Promise<AuditTick> {
		const run: AuditRun = {
			id: `aud_${tagOf(this.project)}_${day.replaceAll("-", "")}_d${this.state.runsOn(day) + 1}`,
			trigger: "daily",
			day,
			hosts: config.hosts,
			pages_per_day: config.pages_per_day,
			inspect_per_day: inspectPerDayOf(config.inspect_per_day),
			inspection: null,
			indexnow_key: isIndexNowKey(config.indexnow?.key) ? config.indexnow.key : null,
			indexnow: null,
			status: "running",
			started_at: now,
			finished_at: null,
			read: [],
			off_host: 0,
			planned: 0,
			fetched: 0,
			requests: 0,
			steps: [],
			error: null,
		};
		this.state.putRun(run);
		try {
			await this.starter.start({
				project: this.project,
				account: "site_audit",
				run: run.id,
				source: "site_audit",
			});
		} catch (error) {
			if (!/already.exists/i.test(error instanceof Error ? error.message : "")) {
				// Failed at once: the next hour's tick starts no other today, so tomorrow's is the next.
				this.state.putRun({
					...run,
					status: "failed",
					finished_at: this.now(),
					error: {
						code: "not_started",
						message:
							error instanceof Error ? error.message.slice(0, 200) : "the Workflow was not started",
						fix: "Nothing: tomorrow's run is started as usual.",
					},
				});
				return { started: null, reason: "not_started" };
			}
		}
		return { started: this.state.run(run.id) ?? run };
	}

	/** The run's context, while it is running. */
	startRun(runId: string): AuditRunContext | null {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return null;
		return { run };
	}

	/** Whether the run may go on: still running. */
	active(runId: string): boolean {
		return this.state.run(runId)?.status === "running";
	}

	/**
	 * What the run's sitemaps listed, kept to rotate through, and the URLs it
	 * fetches today: those never fetched first, then the longest since, as
	 * many as the project's pages a day.
	 */
	listed(runId: string, listed: AuditListed): AuditUrl[] {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return [];
		const now = this.now();
		const changes = this.state.list(listed.urls, run.day, now);
		const turn = this.state.turn(run.day, run.pages_per_day);
		const key = run.indexnow_key ?? null;
		let indexnow: AuditRun["indexnow"] = null;
		if (!key) this.state.putIndexNowBaseline(null);
		else if (this.state.indexNowBaseline()?.key !== key) {
			// The first run with it on: the sitemaps as they are, nothing posted.
			this.state.putIndexNowBaseline({ key, day: run.day });
			indexnow = { baseline: true, changed: 0, posted: 0, posts: [] };
		} else {
			const changed = [...changes.added, ...changes.moved];
			this.state.putPending(changed, now);
			indexnow = { baseline: false, changed: changed.length, posted: 0, posts: [] };
		}
		this.state.putRun({
			...run,
			indexnow,
			read: listed.read,
			off_host: listed.off_host,
			planned: turn.length,
			requests: run.requests + listed.requests,
		});
		return turn;
	}

	/**
	 * A step's pages fetched: each URL's turn moved on and its own findings
	 * kept (by URL, the kinds found of it alone), the run's counts added to
	 * once a step.
	 */
	fetched(
		runId: string,
		step: number,
		urls: readonly string[],
		requests: number,
		findings: Readonly<Record<string, readonly string[]>> = {},
	): void {
		const run = this.state.run(runId);
		if (!run) return;
		const now = this.now();
		this.state.fetched(urls, now);
		for (const url of urls) this.state.putFindings(url, findings[url] ?? [], now);
		if (run.steps.includes(step)) return;
		this.state.putRun({
			...run,
			fetched: run.fetched + urls.length,
			requests: run.requests + requests,
			steps: [...run.steps, step],
		});
	}

	finishRun(runId: string, outcome: AuditRunOutcome): AuditRun | null {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return run;
		return this.state.putRun({
			...run,
			status: outcome.status,
			finished_at: this.now(),
			error: outcome.error,
		});
	}

	tablesMade(kinds: readonly AuditTableKind[]): void {
		this.state.markTables(kinds, this.now());
	}

	// ---- IndexNow ------------------------------------------------------------------------

	/** What the run posts to IndexNow: each host's URLs waiting, one post's worth; none where it is off or the baseline. */
	indexNowPlan(runId: string): IndexNowPlan | null {
		const run = this.state.run(runId);
		if (!run || run.status !== "running" || !run.indexnow_key || !run.indexnow) return null;
		if (run.indexnow.baseline) return null;
		if (this.state.indexNowBaseline()?.key !== run.indexnow_key) return null;
		const hosts = new Set(run.hosts);
		// One post a host a run: a host posted already (a step tried again) waits for the next.
		for (const one of run.indexnow.posts) hosts.delete(one.host);
		const posts = this.state
			.pendingByHost(INDEXNOW_URLS_PER_POST)
			.filter((one) => hosts.has(one.host) && one.urls.length > 0);
		return posts.length > 0 ? { key: run.indexnow_key, hosts: posts } : null;
	}

	/**
	 * A host's post answered: kept, its URLs no longer waiting where it was
	 * taken or refused for good, the run's record added to. A host posted
	 * already this run is not posted again (a step tried again).
	 */
	indexNowPosted(
		runId: string,
		post: { host: string; urls: string[]; status: number | null },
	): IndexNowPost | null {
		const run = this.state.run(runId);
		if (!run || !run.indexnow_key || !run.indexnow) return null;
		if (run.indexnow.posts.some((one) => one.host === post.host)) return null;
		const location = indexNowKeyLocation(post.host, run.indexnow_key);
		const said = indexNowOutcomeOf(post.status, location);
		const kept: IndexNowPost = {
			at: this.now(),
			day: run.day,
			run: run.id,
			host: post.host,
			count: post.urls.length,
			status: post.status,
			outcome: said.outcome,
			message: said.message,
			key_location: location,
			retried: said.retried,
		};
		this.state.putPost(kept);
		if (!said.retried) this.state.dropPending(post.urls);
		this.state.putRun({
			...run,
			indexnow: {
				...run.indexnow,
				posted:
					run.indexnow.posted +
					(said.outcome === "accepted" || said.outcome === "pending_key" ? post.urls.length : 0),
				posts: [
					...run.indexnow.posts,
					{ host: post.host, count: post.urls.length, status: post.status, outcome: said.outcome },
				],
			},
		});
		return kept;
	}

	/** The project's IndexNow as kept: since when, what waits, its posts, the latest first. */
	indexNow(limit = 20): IndexNowState {
		return {
			baseline_day: this.state.indexNowBaseline()?.day ?? null,
			pending: this.state.pendingCount(),
			posts: this.state.posts(limit),
		};
	}

	// ---- URL Inspection ------------------------------------------------------------

	/**
	 * The run's URLs to ask URL Inspection about, each with the connection
	 * whose property covers it, and those connections' sealed keys: none
	 * where no active connection covers any.
	 */
	inspectPlan(runId: string): InspectPlan {
		const none: InspectPlan = { targets: [], connections: [] };
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return none;
		const limit = run.inspect_per_day ?? 0;
		// A URL-prefix property first, the longest; a domain property last.
		const connections = this.search
			.connections()
			.filter((one) => one.status === "active")
			.sort(
				(a, b) =>
					Number(a.property.startsWith("sc-domain:")) -
						Number(b.property.startsWith("sc-domain:")) || b.property.length - a.property.length,
			);
		if (limit <= 0 || connections.length === 0) {
			this.state.putRun({ ...run, inspection: null });
			return none;
		}
		const covering = (url: string): SearchConnection | null =>
			connections.find((one) => propertyCoversUrl(one.property, url)) ?? null;
		this.state.forgetInspections(this.now() - INSPECTED_KEPT_DAYS * DAY);
		const inspected = this.state.inspected();
		const again = new Date(Date.parse(`${run.day}T00:00:00Z`) - INSPECT_AGAIN_DAYS * DAY)
			.toISOString()
			.slice(0, 10);
		const findings = new Map(this.state.urlFindings().map((one) => [one.url, one.kinds]));
		const due = (url: string) => {
			const last = inspected.get(url);
			if (!last) return true;
			if (last.day <= again) return true;
			// A finding it did not have when last asked: asked again now.
			return (findings.get(url) ?? []).some((kind) => !last.kinds.includes(kind));
		};
		const targets: InspectTarget[] = [];
		const chosen = new Set<string>();
		const take = (url: string, reason: InspectTarget["reason"], sitemap: string | null) => {
			if (targets.length >= limit || chosen.has(url) || !due(url)) return;
			const connection = covering(url);
			if (!connection) return;
			chosen.add(url);
			targets.push({ url, connection: connection.id, reason, sitemap });
		};
		for (const page of this.search.topPages(
			connections.map((one) => one.property),
			limit * 2,
		))
			take(page.page, "impressions", this.state.sitemapOf(page.page));
		for (const one of findings.keys()) take(one, "findings", this.state.sitemapOf(one));
		for (const one of this.state.listedByInspection(run.day)) {
			if (targets.length >= limit) break;
			take(one.url, "sitemap", one.sitemap);
		}
		const used = new Set(targets.map((one) => one.connection));
		this.state.putRun({
			...run,
			inspection: { planned: targets.length, inspected: 0, requests: 0, problems: [], steps: [] },
		});
		return {
			targets,
			connections: connections
				.filter((one) => used.has(one.id))
				.flatMap((one) => {
					const sealed = this.search.sealed(one.id);
					return sealed ? [{ id: one.id, property: one.property, sealed }] : [];
				}),
		};
	}

	/**
	 * A step's URLs inspected: each marked with the day and the findings it
	 * had, the run's counts and any property's problem added to once a step.
	 */
	inspected(
		runId: string,
		step: number,
		urls: readonly string[],
		requests: number,
		problems: ReadonlyArray<{ property: string; problem: SetupProblem }>,
	): void {
		const run = this.state.run(runId);
		if (!run) return;
		const now = this.now();
		for (const url of urls) this.state.markInspected(url, run.day, now);
		const inspection = run.inspection ?? {
			planned: 0,
			inspected: 0,
			requests: 0,
			problems: [],
			steps: [],
		};
		if (inspection.steps.includes(step)) return;
		this.state.putRun({
			...run,
			inspection: {
				...inspection,
				inspected: inspection.inspected + urls.length,
				requests: inspection.requests + requests,
				problems: [...inspection.problems, ...problems],
				steps: [...inspection.steps, step],
			},
		});
	}
}
