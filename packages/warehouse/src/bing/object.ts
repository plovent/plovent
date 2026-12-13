/**
 * A project's Bing Webmaster Tools connections (API.md §5.72), as the
 * project's ad accounts object keeps them (`AdsDO`, `../ads/object.ts`):
 * connected, changed, tested, read now and weekly, disconnected. Each run
 * is an `AD_READS` Workflow instance named by the run, with `source:
 * "bing_webmaster"`, which reports back here.
 */

import { uuidT } from "@plovent/schema";
import { nextDailyRead, RUN_LOST_MS } from "../ads/state.ts";
import { dayOf, type SetupProblem } from "../ads/types.ts";
import type { Sql } from "../store.ts";
import { BingState } from "./state.ts";
import type { BingTableKind } from "./tables.ts";
import {
	BING_MANUAL_RUNS_A_DAY,
	BING_THROTTLE_RETRY_MS,
	type BingConnection,
	type BingCredentialHint,
	type BingReadParams,
	type BingRun,
	type BingRunOutcome,
	newBingConnectionId,
} from "./types.ts";

/** What starts a run's Workflow. */
export interface BingRunStarter {
	start(params: BingReadParams): Promise<void>;
}

/**
 * What a test of a connection said: the verified sites it reads, or what
 * to do first. `refuse`: the key or the sites as given can never be read
 * (the key refused, a site asked for that the account has not verified).
 */
export type BingTest =
	| { ok: true; sites: string[]; requests: number }
	| {
			ok: false;
			kind: "setup" | "rate_limited" | "invalid";
			problem: SetupProblem;
			refuse?: boolean;
			requests: number;
	  };

/** A key to connect, sealed to its id (`newBingConnectionId`). */
export interface NewBingConnection {
	id?: string;
	sites: string[];
	credential: BingCredentialHint;
	by: string | null;
}

/** A change to a connection: its sites, paused or not, a new key. */
export interface BingConnectionChange {
	sites?: string[];
	paused?: boolean;
	credential?: BingCredentialHint;
}

/** Why a run was not started. */
export type BingNotStarted = { refused: "running" | "too_many" | "paused"; detail: string };

/** The run's context, while it is running: the connection and its sealed key. */
export interface BingRunContext {
	run: BingRun;
	connection: BingConnection;
	sealed: string;
}

export class BingWebmasters {
	readonly state: BingState;
	private readonly project: string;
	private readonly starter: BingRunStarter;
	private readonly now: () => number;
	private readonly newId: () => string;

	constructor(
		sql: Sql,
		project: string,
		starter: BingRunStarter,
		now: () => number = Date.now,
		newId: () => string = () => uuidT(Date.now()),
	) {
		this.state = new BingState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
		this.newId = newId;
	}

	/** Connects a key: kept sealed, read at once where its test passed. */
	async connect(
		input: NewBingConnection,
		sealed: string,
		test: BingTest | null,
	): Promise<BingConnection> {
		const now = this.now();
		const passed = test?.ok === true;
		const setup = test && !test.ok && test.kind === "setup" ? test.problem : null;
		const id = input.id ?? newBingConnectionId(this.newId());
		const connection: BingConnection = {
			id,
			sites: input.sites,
			credential: input.credential,
			status: setup ? "needs_setup" : "active",
			setup,
			created_at: now,
			created_by: input.by,
			updated_at: now,
			next_read_at: passed ? now : nextDailyRead(id, now),
			read_sites: passed ? test.sites : [],
			read_through: {},
			last_success_at: null,
		};
		this.state.putConnection(connection, sealed);
		if (passed) await this.startDue();
		return this.state.connection(connection.id) ?? connection;
	}

	/** A test's outcome kept: the sites where it passed, the setup problem where not. */
	recordTest(id: string, test: BingTest): BingConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		const now = this.now();
		const next: BingConnection = { ...connection, updated_at: now };
		if (test.ok) {
			next.read_sites = test.sites;
			if (next.status === "needs_setup") {
				next.status = "active";
				next.setup = null;
				next.next_read_at = now;
			}
		} else if (test.kind === "setup" && next.status !== "paused") {
			next.status = "needs_setup";
			next.setup = test.problem;
		}
		return this.state.putConnection(next);
	}

	update(id: string, change: BingConnectionChange, sealed?: string): BingConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		const now = this.now();
		const next: BingConnection = {
			...connection,
			...(change.sites ? { sites: change.sites } : {}),
			...(change.credential ? { credential: change.credential } : {}),
			updated_at: now,
		};
		// Sites changed are read soon, not next week.
		if (change.sites && next.status === "active")
			next.next_read_at = Math.min(next.next_read_at ?? now, now);
		if (change.paused === true) {
			next.status = "paused";
			next.next_read_at = null;
		} else if (change.paused === false && connection.status === "paused") {
			next.status = connection.setup ? "needs_setup" : "active";
			next.next_read_at = nextDailyRead(id, now);
		}
		if (sealed) {
			next.setup = null;
			if (next.status === "needs_setup") next.status = "active";
		}
		return this.state.putConnection(next, sealed);
	}

	/** Disconnects it: gone with its runs, a read still running stopped at its next step; its tables' rows kept. */
	remove(id: string): BingConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		this.state.deleteConnection(id);
		return connection;
	}

	/** A read now, where none is running and the day's reads by hand allow one. */
	async syncNow(id: string, by: string | null): Promise<BingRun | BingNotStarted | null> {
		const connection = this.state.connection(id);
		if (!connection) return null;
		return this.startFor(connection, "manual", by);
	}

	private runId(connection: BingConnection, trigger: BingRun["trigger"]): string {
		const day = dayOf(this.now());
		const n = this.state.runsOn(connection.id, day) + 1;
		return `bwr_${connection.id.slice(4, 20)}_${day.replaceAll("-", "")}_${trigger[0]}${n}`;
	}

	private async startFor(
		connection: BingConnection,
		trigger: BingRun["trigger"],
		by: string | null,
	): Promise<BingRun | BingNotStarted> {
		const now = this.now();
		const day = dayOf(now);
		if (connection.status === "paused" && trigger === "weekly")
			return { refused: "paused", detail: "the connection is paused" };
		const running = this.state.running(connection.id);
		if (running) return { refused: "running", detail: `a read is running: ${running.id}` };
		if (
			trigger === "manual" &&
			this.state.runsOn(connection.id, day, "manual") >= BING_MANUAL_RUNS_A_DAY
		) {
			return {
				refused: "too_many",
				detail: `${BING_MANUAL_RUNS_A_DAY} reads of the connection have been started by hand today, the most a day: the weekly read goes on`,
			};
		}
		const run: BingRun = {
			id: this.runId(connection, trigger),
			connection: connection.id,
			trigger,
			day,
			sites: [],
			status: "running",
			started_at: now,
			finished_at: null,
			created_by: by,
			rows: {},
			requests: 0,
			error: null,
		};
		this.state.putRun(run);
		// Not due again until it ends, which sets when; lost after six hours.
		this.state.putConnection({ ...connection, next_read_at: nextDailyRead(connection.id, now) });
		try {
			await this.starter.start({
				project: this.project,
				account: connection.id,
				run: run.id,
				source: "bing_webmaster",
			});
		} catch (error) {
			if (!/already.exists/i.test(error instanceof Error ? error.message : "")) {
				this.state.finish(
					run.id,
					{
						status: "deferred",
						error: {
							code: "not_started",
							message:
								error instanceof Error
									? error.message.slice(0, 200)
									: "the Workflow was not started",
							fix: "Nothing: it is tried again within the hour.",
						},
						retry_after_ms: BING_THROTTLE_RETRY_MS,
						rows: {},
						requests: 0,
						sites: [],
						through: {},
					},
					this.now(),
				);
			}
		}
		return this.state.run(run.id) ?? run;
	}

	/** Every connection due started; runs silent too long failed. */
	async startDue(): Promise<void> {
		const now = this.now();
		for (const connection of this.state.connections()) {
			const running = this.state.running(connection.id);
			if (running && running.started_at + RUN_LOST_MS <= now) {
				this.state.finish(
					running.id,
					{
						status: "failed",
						error: {
							code: "run_lost",
							message: "the read said nothing for six hours",
							fix: "Nothing: it is read again tomorrow.",
						},
						setup: false,
						rows: running.rows,
						requests: running.requests,
						sites: [],
						through: {},
					},
					now,
				);
			}
			const fresh = this.state.connection(connection.id);
			if (!fresh || fresh.next_read_at === null || fresh.next_read_at > now) continue;
			if (fresh.status !== "active" && fresh.status !== "needs_setup") continue;
			await this.startFor(fresh, "weekly", null);
		}
	}

	/** The run's context, while it is running and its connection is kept. */
	startRun(runId: string): BingRunContext | null {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return null;
		const connection = this.state.connection(run.connection);
		const sealed = this.state.sealed(run.connection);
		if (!connection || !sealed) return null;
		return { run, connection, sealed };
	}

	/** Whether the run may go on: still running, its connection still kept. */
	active(runId: string): boolean {
		const run = this.state.run(runId);
		return !!run && run.status === "running" && this.state.connection(run.connection) !== null;
	}

	finishRun(runId: string, outcome: BingRunOutcome): BingRun | null {
		return this.state.finish(runId, outcome, this.now());
	}

	tablesMade(kinds: readonly BingTableKind[]): void {
		this.state.markTables(kinds, this.now());
	}
}
