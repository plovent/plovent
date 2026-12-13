/**
 * A project's Search Console connections (API.md §5.72), as the project's
 * ad accounts object keeps them (`AdsDO`, `../ads/object.ts`): connected,
 * changed, tested, read now and daily, disconnected. Each run is an
 * `AD_READS` Workflow instance named by the run, with `source:
 * "search_console"`, which reports back here.
 */

import { uuidT } from "@plovent/schema";
import { nextDailyRead, RUN_LOST_MS } from "../ads/state.ts";
import { dayOf, type SetupProblem } from "../ads/types.ts";
import type { Sql } from "../store.ts";
import { SearchState } from "./state.ts";
import type { SearchTableKind } from "./tables.ts";
import {
	MANUAL_RUNS_A_DAY,
	newSearchConnectionId,
	pacificDay,
	planWindows,
	type SearchConnection,
	type SearchCredentialHint,
	type SearchReadParams,
	type SearchRun,
	type SearchRunOutcome,
	type SearchType,
} from "./types.ts";

/** What starts a run's Workflow. */
export interface SearchRunStarter {
	start(params: SearchReadParams): Promise<void>;
}

/**
 * What a test of a connection said: the service account's permission on
 * the property, or what to do first. `refuse`: the property as given can
 * never be read (Search Console's own address, a near miss of a listed
 * property, a property the service account is an unverified user of).
 */
export type SearchTest =
	| { ok: true; permission: string | null; notes: string[]; requests: number }
	| {
			ok: false;
			kind: "setup" | "rate_limited" | "invalid";
			problem: SetupProblem;
			refuse?: boolean;
			requests: number;
	  };

/** A property to connect, its key already sealed to its id (`newSearchConnectionId`). */
export interface NewSearchConnection {
	id?: string;
	property: string;
	search_types: SearchType[];
	credential: SearchCredentialHint;
	by: string | null;
}

/** A change to a connection: its search types, paused or not, a new key. */
export interface SearchConnectionChange {
	search_types?: SearchType[];
	paused?: boolean;
	credential?: SearchCredentialHint;
}

/** Why a run was not started. */
export type SearchNotStarted = {
	refused: "running" | "too_many" | "paused" | "nothing";
	detail: string;
};

/** The run's context, while it is running: the connection and its sealed key. */
export interface SearchRunContext {
	run: SearchRun;
	connection: SearchConnection;
	sealed: string;
}

export class SearchConsoles {
	readonly state: SearchState;
	private readonly project: string;
	private readonly starter: SearchRunStarter;
	private readonly now: () => number;
	private readonly newId: () => string;

	constructor(
		sql: Sql,
		project: string,
		starter: SearchRunStarter,
		now: () => number = Date.now,
		newId: () => string = () => uuidT(Date.now()),
	) {
		this.state = new SearchState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
		this.newId = newId;
	}

	/** Connects a property: kept with its sealed key, read at once where its test passed. */
	async connect(
		input: NewSearchConnection,
		sealed: string,
		test: SearchTest | null,
	): Promise<SearchConnection> {
		const now = this.now();
		const passed = test?.ok === true;
		const setup = test && !test.ok && test.kind === "setup" ? test.problem : null;
		const id = input.id ?? newSearchConnectionId(this.newId());
		const connection: SearchConnection = {
			id,
			property: input.property,
			search_types: input.search_types,
			credential: input.credential,
			permission: passed ? test.permission : null,
			status: setup ? "needs_setup" : "active",
			setup,
			created_at: now,
			created_by: input.by,
			updated_at: now,
			next_read_at: passed ? now : nextDailyRead(id, now),
			read_through: {},
			sitemaps_day: null,
			last_success_at: null,
		};
		this.state.putConnection(connection, sealed);
		if (passed) await this.startDue();
		return this.state.connection(connection.id) ?? connection;
	}

	/** A test's outcome kept: the permission where it passed, the setup problem where not. */
	recordTest(id: string, test: SearchTest): SearchConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		const now = this.now();
		const next: SearchConnection = { ...connection, updated_at: now };
		if (test.ok) {
			next.permission = test.permission;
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

	update(id: string, change: SearchConnectionChange, sealed?: string): SearchConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		const now = this.now();
		const next: SearchConnection = {
			...connection,
			...(change.search_types ? { search_types: change.search_types } : {}),
			...(change.credential ? { credential: change.credential } : {}),
			updated_at: now,
		};
		if (change.search_types) {
			// A type added is read from its first day soon, not tomorrow.
			const added = change.search_types.some((type) => !connection.search_types.includes(type));
			if (added && next.status === "active")
				next.next_read_at = Math.min(next.next_read_at ?? now, now);
		}
		if (change.paused === true) {
			next.status = "paused";
			next.next_read_at = null;
		} else if (change.paused === false && connection.status === "paused") {
			next.status = connection.setup ? "needs_setup" : "active";
			next.next_read_at = nextDailyRead(id, now);
		}
		if (sealed) {
			// A new key: what was wrong may be mended; a test says.
			next.setup = null;
			if (next.status === "needs_setup") next.status = "active";
		}
		return this.state.putConnection(next, sealed);
	}

	/** Disconnects it: gone with its runs, a read still running stopped at its next step; its tables' rows kept. */
	remove(id: string): SearchConnection | null {
		const connection = this.state.connection(id);
		if (!connection) return null;
		this.state.deleteConnection(id);
		return connection;
	}

	/** A read now, where none is running and the day's reads by hand allow one. */
	async syncNow(id: string, by: string | null): Promise<SearchRun | SearchNotStarted | null> {
		const connection = this.state.connection(id);
		if (!connection) return null;
		return this.startFor(connection, "manual", by);
	}

	private runId(connection: SearchConnection, trigger: SearchRun["trigger"]): string {
		const day = dayOf(this.now());
		const n = this.state.runsOn(connection.id, day) + 1;
		return `scr_${connection.id.slice(4, 20)}_${day.replaceAll("-", "")}_${trigger[0]}${n}`;
	}

	private async startFor(
		connection: SearchConnection,
		trigger: SearchRun["trigger"],
		by: string | null,
	): Promise<SearchRun | SearchNotStarted> {
		const now = this.now();
		const day = dayOf(now);
		if (connection.status === "paused" && trigger === "daily")
			return { refused: "paused", detail: "the connection is paused" };
		const running = this.state.running(connection.id);
		if (running) return { refused: "running", detail: `a read is running: ${running.id}` };
		if (
			trigger === "manual" &&
			this.state.runsOn(connection.id, day, "manual") >= MANUAL_RUNS_A_DAY
		) {
			return {
				refused: "too_many",
				detail: `${MANUAL_RUNS_A_DAY} reads of the property have been started by hand today, the most a day: the daily read goes on`,
			};
		}
		const windows = planWindows(connection, pacificDay(now));
		const sitemaps = connection.sitemaps_day !== day;
		if (windows.length === 0 && !sitemaps) {
			if (trigger === "daily")
				this.state.putConnection({
					...connection,
					next_read_at: nextDailyRead(connection.id, now),
				});
			return { refused: "nothing", detail: "every day Google has final data for is read already" };
		}
		const run: SearchRun = {
			id: this.runId(connection, trigger),
			connection: connection.id,
			trigger,
			day,
			windows,
			sitemaps,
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
				source: "search_console",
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
						retry_after_ms: 3_600_000,
						rows: {},
						requests: 0,
						through: {},
						sitemaps_read: false,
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
							fix: "Nothing: the next read starts where it stopped.",
						},
						setup: false,
						rows: running.rows,
						requests: running.requests,
						through: {},
						sitemaps_read: false,
					},
					now,
				);
			}
			const fresh = this.state.connection(connection.id);
			if (!fresh || fresh.next_read_at === null || fresh.next_read_at > now) continue;
			if (fresh.status !== "active" && fresh.status !== "needs_setup") continue;
			await this.startFor(fresh, "daily", null);
		}
	}

	/** The run's context, while it is running and its connection is kept. */
	startRun(runId: string): SearchRunContext | null {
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

	finishRun(runId: string, outcome: SearchRunOutcome): SearchRun | null {
		return this.state.finish(runId, outcome, this.now());
	}

	tablesMade(kinds: readonly SearchTableKind[]): void {
		this.state.markTables(kinds, this.now());
	}

	/** A run's `web` days of pages by impressions, kept for the site audit's URL Inspection. */
	pageImpressions(runId: string, days: readonly SearchPageDay[]): void {
		const run = this.state.run(runId);
		const connection = run ? this.state.connection(run.connection) : null;
		if (!connection) return;
		for (const day of days) this.state.putPageImpressions(connection.property, day.date, day.pages);
	}
}

/** A day's pages by impressions, as a read tells them: `[page, impressions]`. */
export interface SearchPageDay {
	date: string;
	pages: Array<[string, number]>;
}
