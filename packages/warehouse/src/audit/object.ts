/**
 * A project's daily site audit (API.md §5.72), as its ad accounts object
 * keeps it (`AdsDO`, `../ads/object.ts`). The hourly cron gives it the
 * project's own hosts and pages a day (`tick`); from `AUDIT_HOUR_UTC` on,
 * once a UTC day, it starts a run: an `AD_READS` Workflow instance named
 * by the run, with `source: "site_audit"`, which reports back here. A run
 * silent six hours is failed as lost; a project whose hosts are gone has
 * its settings dropped and starts none.
 */

import { RUN_LOST_MS } from "../ads/state.ts";
import { dayOf } from "../ads/types.ts";
import type { Sql } from "../store.ts";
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
	tagOf,
} from "./types.ts";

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
	private readonly project: string;
	private readonly starter: AuditRunStarter;
	private readonly now: () => number;

	constructor(sql: Sql, project: string, starter: AuditRunStarter, now: () => number = Date.now) {
		this.state = new AuditState(sql);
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
		this.state.list(listed.urls, run.day, now);
		const turn = this.state.turn(run.day, run.pages_per_day);
		this.state.putRun({
			...run,
			read: listed.read,
			off_host: listed.off_host,
			planned: turn.length,
			requests: run.requests + listed.requests,
		});
		return turn;
	}

	/** A step's pages fetched: each URL's turn moved on, the run's counts added to once a step. */
	fetched(runId: string, step: number, urls: readonly string[], requests: number): void {
		const run = this.state.run(runId);
		if (!run) return;
		const now = this.now();
		this.state.fetched(urls, now);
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
}
