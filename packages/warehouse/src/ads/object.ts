/**
 * A project's ad accounts' Durable Object (`ADS`): the accounts, their
 * sealed credentials, their runs and Google's operations a day
 * (`state.ts`), its alarm the next account due. Each run is a Workflow
 * (`AD_READS`, `workflow.ts`) the object starts, with the run's id as the
 * instance's, which reports back here. The project's Search Console
 * connections (API.md §5.72, `../search/`) are kept here too, a kind of
 * their own in the same SQLite, read by the same Workflow and alarm; and
 * its daily site audit (§5.72, `../audit/`), started by the hourly cron's
 * call and run by the same Workflow; and its Bing Webmaster Tools
 * connections (§5.72, `../bing/`), read weekly by the same Workflow and alarm;
 * and its AI visibility (§5.72, `../visibility/`), started by the hourly
 * cron's call and run by the same Workflow.
 */

import { objectSql, uuidT } from "@plovent/schema";
import { DurableObject } from "cloudflare:workers";
import { type AuditListed, SiteAudits } from "../audit/object.ts";
import type { AuditTableKind } from "../audit/tables.ts";
import type { AuditConfig, AuditRunOutcome } from "../audit/types.ts";
import {
	type BingConnectionChange,
	type BingTest,
	BingWebmasters,
	type NewBingConnection,
} from "../bing/object.ts";
import type { BingTableKind } from "../bing/tables.ts";
import type { BingRunOutcome } from "../bing/types.ts";
import { type AiProviderChange, AiVisibility, type NewAiProvider } from "../visibility/object.ts";
import type {
	AiCheck,
	AiEngineId,
	AiProvider,
	AiStop,
	AiVisibilityConfig,
} from "../visibility/types.ts";
import type { Sql } from "../store.ts";
import {
	type NewSearchConnection,
	type SearchConnectionChange,
	SearchConsoles,
	type SearchPageDay,
	type SearchTest,
} from "../search/object.ts";
import type { SearchTableKind } from "../search/tables.ts";
import type { SearchRunOutcome } from "../search/types.ts";
import type { AccountRead, AdTest } from "./read.ts";
import {
	AdsState,
	GOOGLE_RESERVED,
	nextDailyRead,
	RUN_LOST_MS,
	RUNS_A_DAY,
	RUNS_KEPT,
	windowFor,
} from "./state.ts";
import type { AdTableKind } from "./tables.ts";
import {
	type AdAccount,
	type AdAccountSettings,
	type AdPlatform,
	type AdReadParams,
	type AdRun,
	type AdRunOutcome,
	type CredentialHint,
	dayOf,
	type SetupProblem,
} from "./types.ts";

/** What starts a run's Workflow. */
export interface AdRunStarter {
	start(params: AdReadParams): Promise<void>;
}

/** An account to connect, its credential already sealed to its id (`newAdAccountId`). */
export interface NewAdAccount {
	/** Its id: made first, as its credential is sealed to it. */
	id?: string;
	platform: AdPlatform;
	account_id: string;
	login_customer_id: string | null;
	credential: CredentialHint;
	settings: AdAccountSettings;
	by: string | null;
}

/** A change to an account: its settings, paused or not, a new credential. */
export interface AdAccountChange {
	login_customer_id?: string | null;
	settings?: Partial<AdAccountSettings>;
	paused?: boolean;
	credential?: CredentialHint;
}

/** Why a run was not started. */
export type NotStarted = {
	refused: "running" | "too_many" | "operations" | "paused" | "removing";
	detail: string;
};

/** An account's id, from a new time-ordered uuid. */
export const newAdAccountId = (uuid: string) => `ada_${uuid.replaceAll("-", "")}`;

export class AdAccounts {
	readonly state: AdsState;
	private readonly project: string;
	private readonly starter: AdRunStarter;
	private readonly now: () => number;
	private readonly newId: () => string;

	constructor(
		sql: Sql,
		project: string,
		starter: AdRunStarter,
		now: () => number = Date.now,
		newId: () => string = () => uuidT(Date.now()),
	) {
		this.state = new AdsState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
		this.newId = newId;
	}

	/** Connects an account: kept with its sealed credential, read at once where its test passed. */
	async connect(input: NewAdAccount, sealed: string, test: AdTest | null): Promise<AdAccount> {
		const now = this.now();
		const passed = test?.ok === true;
		const account: AdAccount = {
			id: input.id ?? newAdAccountId(this.newId()),
			platform: input.platform,
			account_id: passed && test.account.account_id ? test.account.account_id : input.account_id,
			login_customer_id: input.login_customer_id,
			name: passed ? test.account.name : null,
			currency: passed ? test.account.currency : null,
			time_zone: passed ? test.account.time_zone : null,
			credential: input.credential,
			settings: input.settings,
			status: test && !test.ok && test.kind === "setup" ? "needs_setup" : "active",
			setup: test && !test.ok && test.kind === "setup" ? test.problem : null,
			created_at: now,
			created_by: input.by,
			updated_at: now,
			next_read_at: passed ? now : nextDailyRead(`${input.platform}:${input.account_id}`, now),
			last_read_day: null,
			last_success_at: null,
			backfilled: false,
		};
		this.state.putAccount(account, sealed);
		if (test) this.countTest(account, test);
		if (passed) await this.startDue();
		return this.state.account(account.id) ?? account;
	}

	/** A test's outcome kept: the account's name and the rest where it passed, its setup problem where not. */
	recordTest(id: string, test: AdTest): AdAccount | null {
		const account = this.state.account(id);
		if (!account) return null;
		this.countTest(account, test);
		const next: AdAccount = { ...account, updated_at: this.now() };
		if (test.ok) {
			next.name = test.account.name ?? next.name;
			next.currency = test.account.currency ?? next.currency;
			next.time_zone = test.account.time_zone ?? next.time_zone;
			if (next.status === "needs_setup") {
				next.status = "active";
				next.setup = null;
				next.next_read_at = this.now();
			}
		} else if (test.kind === "setup" && next.status !== "paused" && next.status !== "removing") {
			next.status = "needs_setup";
			next.setup = test.problem;
		}
		return this.state.putAccount(next);
	}

	private countTest(account: AdAccount, test: AdTest): void {
		if (account.platform !== "google") return;
		const key = account.credential.cloud_project ?? account.credential.hint;
		this.state.addOperations(key, dayOf(this.now()), test.requests);
	}

	update(id: string, change: AdAccountChange, sealed?: string): AdAccount | null {
		const account = this.state.account(id);
		if (!account || account.status === "removing") return account;
		const now = this.now();
		const next: AdAccount = {
			...account,
			...(change.login_customer_id !== undefined
				? { login_customer_id: change.login_customer_id }
				: {}),
			...(change.credential ? { credential: change.credential } : {}),
			settings: { ...account.settings, ...change.settings },
			updated_at: now,
		};
		if (change.paused === true) {
			next.status = "paused";
			next.next_read_at = null;
		} else if (change.paused === false && account.status === "paused") {
			next.status = account.setup ? "needs_setup" : "active";
			next.next_read_at = nextDailyRead(id, now);
		}
		if (sealed) {
			// A new credential: what was wrong may be mended; a test says.
			next.setup = null;
			if (next.status === "needs_setup") next.status = "active";
		}
		return this.state.putAccount(next, sealed);
	}

	/**
	 * Starts deleting the account's rows; the account is gone once they are.
	 * A read still running is let finish first, its rows deleted with the
	 * rest: a purge begun beside it would run before the read's last writes.
	 */
	async remove(id: string, by: string | null): Promise<AdAccount | null> {
		const account = this.state.account(id);
		if (!account) return null;
		if (account.status === "removing") return account;
		const now = this.now();
		const removing = this.state.putAccount({
			...account,
			status: "removing",
			next_read_at: null,
			updated_at: now,
		});
		if (!this.state.running(id)) await this.purge(removing, by);
		return removing;
	}

	/** The purge of a removed account's rows: every day any read of it could have written. */
	private async purge(account: AdAccount, by: string | null): Promise<void> {
		const now = this.now();
		const day = dayOf(now);
		// The earliest day a read started for, and its backfill's and its runs' kept, whichever is
		// first: a backfill lowered or a look-back longer since never leaves a day behind.
		const from = [
			account.read_from,
			account.created_at
				? dayOf(account.created_at - account.settings.backfill_days * 86_400_000)
				: day,
			...this.state
				.runs(account.id, RUNS_KEPT)
				.filter((one) => one.trigger !== "remove")
				.map((one) => one.from),
		]
			.filter((one): one is string => typeof one === "string")
			.reduce((least, one) => (one < least ? one : least), day);
		const run: AdRun = {
			id: this.runId(account, "remove"),
			account: account.id,
			trigger: "remove",
			day,
			from,
			to: day,
			status: "running",
			started_at: now,
			finished_at: null,
			created_by: by,
			rows: {},
			requests: 0,
			error: null,
		};
		await this.begin(run, true);
	}

	/** A read of the account now, where none is running and the day's runs allow one. */
	async syncNow(id: string, by: string | null): Promise<AdRun | NotStarted | null> {
		const account = this.state.account(id);
		if (!account) return null;
		return this.startFor(account, "manual", by);
	}

	private runId(account: AdAccount, trigger: AdRun["trigger"]): string {
		const day = dayOf(this.now()).replaceAll("-", "");
		const n = this.state.runsOn(account.id, dayOf(this.now())) + 1;
		return `adr_${account.id.slice(4, 20)}_${day}_${trigger[0]}${n}`;
	}

	private async startFor(
		account: AdAccount,
		trigger: "daily" | "manual",
		by: string | null,
	): Promise<AdRun | NotStarted> {
		const now = this.now();
		const day = dayOf(now);
		if (account.status === "removing")
			return { refused: "removing", detail: "the account is being removed" };
		if (account.status === "paused" && trigger === "daily")
			return { refused: "paused", detail: "the account is paused" };
		const running = this.state.running(account.id);
		if (running) return { refused: "running", detail: `a read is running: ${running.id}` };
		if (this.state.runsOn(account.id, day) >= RUNS_A_DAY) {
			return {
				refused: "too_many",
				detail: `${RUNS_A_DAY} reads of the account have started today, the most a day: Meta's Limited tier and Google's operations are the account's to keep`,
			};
		}
		const window = windowFor(account, day);
		const run: AdRun = {
			id: this.runId(account, trigger),
			account: account.id,
			trigger,
			day,
			...window,
			status: "running",
			started_at: now,
			finished_at: null,
			created_by: by,
			rows: {},
			requests: 0,
			error: null,
		};
		if (account.platform === "google") {
			const key = account.credential.cloud_project ?? account.credential.hint;
			if (
				!this.state.reserveOperations(
					key,
					day,
					GOOGLE_RESERVED,
					account.settings.google_daily_operations,
				)
			) {
				const problem: SetupProblem = {
					code: "operations_budget",
					message: `the read's ${GOOGLE_RESERVED} operations would pass the ${account.settings.google_daily_operations} a day this project's reads may use of the Cloud project's`,
					fix: "Nothing: it is read tomorrow. To read more today, raise the account's `google_daily_operations` (Explorer access allows 2,880 a day in all).",
				};
				if (trigger === "daily") {
					this.state.putRun({ ...run, status: "deferred", finished_at: now, error: problem });
					this.state.putAccount({
						...account,
						next_read_at: nextDailyRead(account.id, now),
						updated_at: now,
					});
				}
				return { refused: "operations", detail: problem.message };
			}
			run.reserved = true;
		}
		await this.begin(run, false);
		if (trigger === "daily") {
			const fresh = this.state.account(account.id) ?? account;
			this.state.putAccount({ ...fresh, next_read_at: nextDailyRead(account.id, now) });
		}
		return run;
	}

	private async begin(run: AdRun, purge: boolean): Promise<void> {
		this.state.putRun(run);
		const account = this.state.account(run.account);
		// The earliest day a read started for, kept before it may write: what a removal deletes from.
		if (!purge && account && !(account.read_from && account.read_from <= run.from)) {
			this.state.putAccount({ ...account, read_from: run.from });
		}
		try {
			await this.starter.start({
				project: this.project,
				account: run.account,
				run: run.id,
				...(purge ? { purge } : {}),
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
					},
					null,
					this.now(),
				);
			}
		}
	}

	/** Every account due started; runs silent too long failed. */
	async startDue(): Promise<void> {
		const now = this.now();
		for (const account of this.state.accounts()) {
			const running = this.state.running(account.id);
			if (running && running.started_at + RUN_LOST_MS <= now) {
				this.state.finish(
					running.id,
					{
						status: "failed",
						error: {
							code: "run_lost",
							message: "the read said nothing for six hours",
							fix: "Nothing: the next read starts as usual.",
						},
						setup: false,
						rows: running.rows,
						requests: running.requests,
					},
					null,
					now,
				);
			}
			if (account.status === "removing") {
				// Its purge, once nothing runs: after a read it waited for, or one that did not complete.
				const due = account.next_read_at === null || account.next_read_at <= now;
				const fresh = this.state.account(account.id);
				if (due && fresh && !this.state.running(account.id)) await this.purge(fresh, null);
				continue;
			}
			if (account.next_read_at === null || account.next_read_at > now) continue;
			if (account.status !== "active" && account.status !== "needs_setup") continue;
			await this.startFor(account, "daily", null);
		}
	}

	/** The run's context, while it is running: the account and its sealed credential. */
	startRun(runId: string) {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return null;
		const account = this.state.account(run.account);
		const sealed = this.state.sealed(run.account);
		if (!account || !sealed) return null;
		return { run, account, sealed };
	}

	async finishRun(
		runId: string,
		outcome: AdRunOutcome,
		read: AccountRead | null,
	): Promise<AdRun | null> {
		const run = this.state.run(runId);
		const finished = this.state.finish(runId, outcome, read, this.now());
		// A removal done: the account goes with its rows.
		if (run?.trigger === "remove" && outcome.status === "completed") {
			this.state.deleteAccount(run.account);
			return finished;
		}
		// A read a removal waited for: its purge now, its rows among those it deletes.
		const account = run ? this.state.account(run.account) : null;
		if (account?.status === "removing" && !this.state.running(account.id)) {
			await this.purge(account, null);
		}
		return finished;
	}

	tablesMade(kinds: readonly AdTableKind[]): void {
		this.state.markTables(kinds, this.now());
	}
}

export interface AdsEnv {
	AD_READS?: Workflow<AdReadParams>;
	SQL_LIMITS_STRICT?: string | boolean;
}

/** The Durable Object: the accounts over its own SQLite, its alarm the next due. */
export class AdsDO<Env extends AdsEnv = AdsEnv> extends DurableObject<Env> {
	private work: AdAccounts | null = null;
	private searchWork: SearchConsoles | null = null;
	private auditWork: SiteAudits | null = null;
	private bingWork: BingWebmasters | null = null;
	private aiWork: AiVisibility | null = null;

	private accounts(project?: string): AdAccounts {
		if (this.work) return this.work;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		if (project) {
			sql.exec(
				"INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				project,
			);
		}
		const name =
			project ??
			(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'project'").toArray()[0]
				?.value as string);
		const workflows = this.env.AD_READS;
		const starter = {
			start: async (params: AdReadParams) => {
				if (!workflows)
					throw new Error(
						"ad reads need the AD_READS Workflow, which this deployment has not bound",
					);
				await workflows.create({ id: params.run, params });
			},
		};
		this.work = new AdAccounts(sql as unknown as Sql, name, starter);
		this.searchWork = new SearchConsoles(sql as unknown as Sql, name, starter);
		this.auditWork = new SiteAudits(sql as unknown as Sql, name, starter);
		this.bingWork = new BingWebmasters(sql as unknown as Sql, name, starter);
		this.aiWork = new AiVisibility(sql as unknown as Sql, name, starter);
		return this.work;
	}

	/** The project's daily site audit, over the same SQLite (§5.72). */
	private audits(project?: string): SiteAudits {
		this.accounts(project);
		return this.auditWork as SiteAudits;
	}

	/** The project's Search Console connections, over the same SQLite (§5.72). */
	private searches(project?: string): SearchConsoles {
		this.accounts(project);
		return this.searchWork as SearchConsoles;
	}

	/** The project's Bing Webmaster Tools connections, over the same SQLite (§5.72). */
	private bings(project?: string): BingWebmasters {
		this.accounts(project);
		return this.bingWork as BingWebmasters;
	}

	/** The project's AI visibility, over the same SQLite (§5.72). */
	private visibility(project?: string): AiVisibility {
		this.accounts(project);
		return this.aiWork as AiVisibility;
	}

	/** The soonest any kind is due. */
	private nextDue(): number | null {
		const times = [
			this.accounts().state.nextDue(),
			this.searches().state.nextDue(),
			this.bings().state.nextDue(),
		].filter((one): one is number => one !== null);
		return times.length > 0 ? Math.min(...times) : null;
	}

	private async arm(): Promise<void> {
		const next = this.nextDue();
		if (next === null) return;
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > next) await this.ctx.storage.setAlarm(next);
	}

	override async alarm(): Promise<void> {
		await this.accounts().startDue();
		await this.searches().startDue();
		await this.bings().startDue();
		const next = this.nextDue();
		if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 60_000));
	}

	private async armed<T>(project: string, run: (work: AdAccounts) => T | Promise<T>): Promise<T> {
		const work = this.accounts(project);
		const out = await run(work);
		await this.arm();
		return out;
	}

	private async bingArmed<T>(
		project: string,
		run: (work: BingWebmasters) => T | Promise<T>,
	): Promise<T> {
		const out = await run(this.bings(project));
		await this.arm();
		return out;
	}

	private async searchArmed<T>(
		project: string,
		run: (work: SearchConsoles) => T | Promise<T>,
	): Promise<T> {
		const out = await run(this.searches(project));
		await this.arm();
		return out;
	}

	async list(project: string) {
		return this.accounts(project).state.accounts();
	}
	async get(project: string, id: string) {
		return this.accounts(project).state.account(id);
	}
	async byPlatformId(project: string, platform: string, accountId: string) {
		return this.accounts(project).state.byPlatformId(platform, accountId);
	}
	async sealed(project: string, id: string) {
		return this.accounts(project).state.sealed(id);
	}
	async runs(project: string, id: string, limit?: number) {
		return this.accounts(project).state.runs(id, limit);
	}
	async operationsUsed(project: string, cloudProject: string, day: string) {
		return this.accounts(project).state.operationsUsed(cloudProject, day);
	}
	async tables(project: string) {
		return [...this.accounts(project).state.tablesMade()];
	}
	async connectAccount(project: string, input: NewAdAccount, sealed: string, test: AdTest | null) {
		return this.armed(project, (work) => work.connect(input, sealed, test));
	}
	async recordTest(project: string, id: string, test: AdTest) {
		return this.armed(project, (work) => work.recordTest(id, test));
	}
	async update(project: string, id: string, change: AdAccountChange, sealed?: string) {
		return this.armed(project, (work) => work.update(id, change, sealed));
	}
	async remove(project: string, id: string, by: string | null) {
		return this.armed(project, (work) => work.remove(id, by));
	}
	async syncNow(project: string, id: string, by: string | null) {
		return this.armed(project, (work) => work.syncNow(id, by));
	}
	async startRun(project: string, runId: string) {
		return this.accounts(project).startRun(runId);
	}
	async finishRun(project: string, runId: string, outcome: AdRunOutcome, read: AccountRead | null) {
		return this.armed(project, (work) => work.finishRun(runId, outcome, read));
	}
	async tablesMade(project: string, kinds: AdTableKind[]) {
		this.accounts(project).tablesMade(kinds);
	}

	// ---- Search Console (§5.72) ---------------------------------------------------

	async searchList(project: string) {
		return this.searches(project).state.connections();
	}
	async searchGet(project: string, id: string) {
		return this.searches(project).state.connection(id);
	}
	async searchByProperty(project: string, property: string) {
		return this.searches(project).state.byProperty(property);
	}
	async searchSealed(project: string, id: string) {
		return this.searches(project).state.sealed(id);
	}
	async searchRuns(project: string, id: string, limit?: number) {
		return this.searches(project).state.runs(id, limit);
	}
	async searchTables(project: string) {
		return [...this.searches(project).state.tablesMade()];
	}
	async searchConnect(
		project: string,
		input: NewSearchConnection,
		sealed: string,
		test: SearchTest | null,
	) {
		return this.searchArmed(project, (work) => work.connect(input, sealed, test));
	}
	async searchRecordTest(project: string, id: string, test: SearchTest) {
		return this.searchArmed(project, (work) => work.recordTest(id, test));
	}
	async searchUpdate(project: string, id: string, change: SearchConnectionChange, sealed?: string) {
		return this.searchArmed(project, (work) => work.update(id, change, sealed));
	}
	async searchRemove(project: string, id: string) {
		return this.searchArmed(project, (work) => work.remove(id));
	}
	async searchSyncNow(project: string, id: string, by: string | null) {
		return this.searchArmed(project, (work) => work.syncNow(id, by));
	}
	async searchStartRun(project: string, runId: string) {
		return this.searches(project).startRun(runId);
	}
	async searchActive(project: string, runId: string) {
		return this.searches(project).active(runId);
	}
	async searchFinishRun(project: string, runId: string, outcome: SearchRunOutcome) {
		return this.searchArmed(project, (work) => work.finishRun(runId, outcome));
	}
	async searchTablesMade(project: string, kinds: SearchTableKind[]) {
		this.searches(project).tablesMade(kinds);
	}
	async searchPageImpressions(project: string, runId: string, days: SearchPageDay[]) {
		this.searches(project).pageImpressions(runId, days);
	}

	// ---- Bing Webmaster Tools (§5.72) ---------------------------------------------

	async bingList(project: string) {
		return this.bings(project).state.connections();
	}
	async bingGet(project: string, id: string) {
		return this.bings(project).state.connection(id);
	}
	async bingSealed(project: string, id: string) {
		return this.bings(project).state.sealed(id);
	}
	async bingRuns(project: string, id: string, limit?: number) {
		return this.bings(project).state.runs(id, limit);
	}
	async bingTables(project: string) {
		return [...this.bings(project).state.tablesMade()];
	}
	async bingConnect(
		project: string,
		input: NewBingConnection,
		sealed: string,
		test: BingTest | null,
	) {
		return this.bingArmed(project, (work) => work.connect(input, sealed, test));
	}
	async bingRecordTest(project: string, id: string, test: BingTest) {
		return this.bingArmed(project, (work) => work.recordTest(id, test));
	}
	async bingUpdate(project: string, id: string, change: BingConnectionChange, sealed?: string) {
		return this.bingArmed(project, (work) => work.update(id, change, sealed));
	}
	async bingRemove(project: string, id: string) {
		return this.bingArmed(project, (work) => work.remove(id));
	}
	async bingSyncNow(project: string, id: string, by: string | null) {
		return this.bingArmed(project, (work) => work.syncNow(id, by));
	}
	async bingStartRun(project: string, runId: string) {
		return this.bings(project).startRun(runId);
	}
	async bingActive(project: string, runId: string) {
		return this.bings(project).active(runId);
	}
	async bingFinishRun(project: string, runId: string, outcome: BingRunOutcome) {
		return this.bingArmed(project, (work) => work.finishRun(runId, outcome));
	}
	async bingTablesMade(project: string, kinds: BingTableKind[]) {
		this.bings(project).tablesMade(kinds);
	}

	// ---- AI visibility (§5.72) -----------------------------------------------------

	async aiStatus(project: string) {
		return this.visibility(project).status();
	}
	async aiSealed(project: string, provider: AiProvider) {
		return this.visibility(project).state.sealed(provider);
	}
	async aiTick(project: string, config: AiVisibilityConfig | null) {
		return this.visibility(project).tick(config);
	}
	async aiRunNow(project: string, config: AiVisibilityConfig | null, by: string | null) {
		return this.visibility(project).runNow(config, by);
	}
	async aiConnect(project: string, input: NewAiProvider, sealed: string) {
		return this.visibility(project).connect(input, sealed);
	}
	async aiUpdate(project: string, provider: AiProvider, change: AiProviderChange, sealed?: string) {
		return this.visibility(project).update(provider, change, sealed);
	}
	async aiRemove(project: string, provider: AiProvider) {
		return this.visibility(project).remove(provider);
	}
	async aiStartRun(project: string, runId: string) {
		return this.visibility(project).startRun(runId);
	}
	async aiGate(project: string, runId: string, engine: AiEngineId) {
		return this.visibility(project).gate(runId, engine);
	}
	async aiRecord(project: string, runId: string, check: AiCheck, halt: SetupProblem | null) {
		return this.visibility(project).record(runId, check, halt);
	}
	async aiPending(project: string, limit?: number) {
		return this.visibility(project).pending(limit);
	}
	async aiWritten(project: string, runId: string, ids: string[]) {
		this.visibility(project).written(runId, ids);
	}
	async aiFinishRun(
		project: string,
		runId: string,
		outcome: { stopped: AiStop | null; error?: SetupProblem | null },
	) {
		return this.visibility(project).finishRun(runId, outcome);
	}

	// ---- The site audit (§5.72) ---------------------------------------------------

	async auditTick(project: string, config: AuditConfig | null) {
		return this.audits(project).tick(config);
	}
	async auditRuns(project: string, limit?: number) {
		return this.audits(project).state.runs(limit);
	}
	async auditTables(project: string) {
		return [...this.audits(project).state.tablesMade()];
	}
	async auditStartRun(project: string, runId: string) {
		return this.audits(project).startRun(runId);
	}
	async auditActive(project: string, runId: string) {
		return this.audits(project).active(runId);
	}
	async auditListed(project: string, runId: string, listed: AuditListed) {
		return this.audits(project).listed(runId, listed);
	}
	async auditFetched(
		project: string,
		runId: string,
		step: number,
		urls: string[],
		requests: number,
		findings?: Record<string, string[]>,
	) {
		this.audits(project).fetched(runId, step, urls, requests, findings);
	}
	async auditInspectPlan(project: string, runId: string) {
		return this.audits(project).inspectPlan(runId);
	}
	async auditInspected(
		project: string,
		runId: string,
		step: number,
		urls: string[],
		requests: number,
		problems: Array<{ property: string; problem: SetupProblem }>,
	) {
		this.audits(project).inspected(runId, step, urls, requests, problems);
	}
	async auditFinishRun(project: string, runId: string, outcome: AuditRunOutcome) {
		return this.audits(project).finishRun(runId, outcome);
	}
	async auditTablesMade(project: string, kinds: AuditTableKind[]) {
		this.audits(project).tablesMade(kinds);
	}
	async auditIndexNowPlan(project: string, runId: string) {
		return this.audits(project).indexNowPlan(runId);
	}
	async auditIndexNowPosted(
		project: string,
		runId: string,
		post: { host: string; urls: string[]; status: number | null },
	) {
		return this.audits(project).indexNowPosted(runId, post);
	}
	async auditIndexNow(project: string, limit?: number) {
		return this.audits(project).indexNow(limit);
	}
}

const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's ad accounts object, as the API and a run ask it. */
export function objectAds(namespace: DurableObjectNamespace<AdsDO>, project: string) {
	const stub = () => namespace.getByName(`ads:${project}`);
	return {
		list: () => answered<AdAccount[]>(stub().list(project)),
		get: (id: string) => answered<AdAccount | null>(stub().get(project, id)),
		byPlatformId: (platform: string, accountId: string) =>
			answered<AdAccount | null>(stub().byPlatformId(project, platform, accountId)),
		sealed: (id: string) => answered<string | null>(stub().sealed(project, id)),
		runs: (id: string, limit?: number) => answered<AdRun[]>(stub().runs(project, id, limit)),
		operationsUsed: (cloudProject: string, day: string) =>
			answered<number>(stub().operationsUsed(project, cloudProject, day)),
		tables: () => answered<AdTableKind[]>(stub().tables(project)),
		connect: (input: NewAdAccount, sealed: string, test: AdTest | null) =>
			answered<AdAccount>(
				stub().connectAccount(project, structuredClone(input), sealed, structuredClone(test)),
			),
		recordTest: (id: string, test: AdTest) =>
			answered<AdAccount | null>(stub().recordTest(project, id, structuredClone(test))),
		update: (id: string, change: AdAccountChange, sealed?: string) =>
			answered<AdAccount | null>(stub().update(project, id, structuredClone(change), sealed)),
		remove: (id: string, by: string | null) =>
			answered<AdAccount | null>(stub().remove(project, id, by)),
		syncNow: (id: string, by: string | null) =>
			answered<AdRun | NotStarted | null>(stub().syncNow(project, id, by)),
		startRun: (runId: string) =>
			answered<{ run: AdRun; account: AdAccount; sealed: string } | null>(
				stub().startRun(project, runId),
			),
		finishRun: (runId: string, outcome: AdRunOutcome, read?: AccountRead | null) =>
			answered<AdRun | null>(
				stub().finishRun(project, runId, structuredClone(outcome), structuredClone(read ?? null)),
			),
		tablesMade: (kinds: AdTableKind[]) => answered<undefined>(stub().tablesMade(project, kinds)),
	};
}

export type AdsClient = ReturnType<typeof objectAds>;
