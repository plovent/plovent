/**
 * A project's AI visibility (API.md §5.72), as its ad accounts object keeps
 * it (`AdsDO`, `../ads/object.ts`). The hourly cron gives it the project's
 * active prompts, own hosts, brand name, market and day's cap (`tick`);
 * from `AI_VISIBILITY_HOUR_UTC` on, once a UTC day, where a prompt is
 * active and an engine is on, it starts a run: an `AD_READS` Workflow
 * instance named by the run, with `source: "ai_visibility"`, which asks it
 * before every call and reports each check back here.
 *
 * - **Least recently checked first**: prompts never checked, then those
 *   checked longest ago, so a run the cap stops early is taken up by the
 *   next where it left off.
 * - **Before every call**: the run still running, the engine still on and
 *   its provider not refused for good, and the day's spending under the
 *   cap. An engine turned off, a key removed or the cap reached takes
 *   effect before the next call.
 * - **Each call's cost is counted** to its UTC day as it is recorded: as
 *   the provider reported it, else worked out from its usage at list
 *   prices.
 */

import { dayOf, type SetupProblem } from "../ads/types.ts";
import { tagOf } from "../audit/types.ts";
import type { Sql } from "../store.ts";
import { AiState } from "./state.ts";
import {
	AI_ENGINE_IDS,
	AI_ENGINES,
	AI_MANUAL_RUNS_A_DAY,
	AI_VISIBILITY_HOUR_UTC,
	type AiCheck,
	type AiCredentialHint,
	type AiEngineId,
	type AiMarket,
	type AiPrompt,
	type AiProvider,
	type AiProviderConnection,
	type AiStop,
	type AiVisibilityConfig,
	type AiVisibilityReadParams,
	type AiVisibilityRun,
	aiRunId,
	enginesOf,
} from "./types.ts";

/** What starts a run's Workflow. */
export interface AiRunStarter {
	start(params: AiVisibilityReadParams): Promise<void>;
}

/** Why no run was started. */
export type AiNotStarted = {
	started: null;
	reason:
		| "no_prompts"
		| "no_engines"
		| "not_yet"
		| "ran_today"
		| "running"
		| "too_many"
		| "not_started";
	detail: string;
};

export type AiTick = { started: AiVisibilityRun } | AiNotStarted;

/** A provider to connect: its key sealed to it (`aiSealedFor`), the engines on, a model where named. */
export interface NewAiProvider {
	provider: AiProvider;
	credential: AiCredentialHint;
	engines: AiEngineId[];
	model: string | null;
	by: string | null;
}

/** A change to a provider: its engines, its model, paused or not, a new key. */
export interface AiProviderChange {
	engines?: AiEngineId[];
	model?: string | null;
	paused?: boolean;
	credential?: AiCredentialHint;
}

/** What a run asks, once it has begun: its prompts in order, the engines on, and what a check is judged by. */
export interface AiRunContext {
	run: AiVisibilityRun;
	prompts: AiPrompt[];
	engines: AiEngineId[];
	hosts: string[];
	brand: string | null;
	market: AiMarket;
}

/** Whether a call may be made: the sealed key to make it with, or why not. */
export type AiGate =
	| { go: true; provider: AiProvider; sealed: string; model: string }
	| { go: false; reason: "stopped" | "budget" | "engine_off" | "halted" };

/** What recording a check did. */
export interface AiRecorded {
	recorded: boolean;
	/** The day's spending after it, and the cap. */
	spent_usd: number;
}

/** What a project's AI visibility says of itself, as the API shows it. */
export interface AiVisibilityStatus {
	providers: AiProviderConnection[];
	config: AiVisibilityConfig | null;
	runs: AiVisibilityRun[];
	today: { day: string; spent_usd: number; calls: number };
	/** When each prompt was last checked, ISO 8601, by its id. */
	checked: Record<string, string>;
	table: boolean;
}

/** The engines a provider's connection asks now. */
const onEngines = (connection: AiProviderConnection | null): AiEngineId[] =>
	connection && connection.status === "active" ? connection.engines : [];

export class AiVisibility {
	readonly state: AiState;
	private readonly project: string;
	private readonly starter: AiRunStarter;
	private readonly now: () => number;

	constructor(sql: Sql, project: string, starter: AiRunStarter, now: () => number = Date.now) {
		this.state = new AiState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
	}

	/** The engines on now, in the order a run asks them. */
	enginesOn(): AiEngineId[] {
		const on = new Set(this.state.providers().flatMap(onEngines));
		return AI_ENGINE_IDS.filter((id) => on.has(id));
	}

	/**
	 * The hourly cron's call: the config kept (none, where the project has
	 * no active prompt), a lost run failed, and the day's run started where
	 * it is due.
	 */
	async tick(config: AiVisibilityConfig | null): Promise<AiTick> {
		const now = this.now();
		this.state.loseSilent(now);
		this.state.putConfig(config && config.prompts.length > 0 ? config : null, now);
		const day = dayOf(now);
		const refused = this.refusal(this.state.config());
		if (refused) return refused;
		if (new Date(now).getUTCHours() < AI_VISIBILITY_HOUR_UTC)
			return { started: null, reason: "not_yet", detail: "the day's run starts from 06:00 UTC" };
		if (this.state.runsOn(day, "daily") > 0)
			return { started: null, reason: "ran_today", detail: "today's run has started already" };
		return this.start(this.state.config() as AiVisibilityConfig, "daily", null);
	}

	/** A run now, with the config given (else the last kept), where none runs and the day's four by hand allow one. */
	async runNow(config: AiVisibilityConfig | null, by: string | null): Promise<AiTick> {
		const now = this.now();
		this.state.loseSilent(now);
		if (config) this.state.putConfig(config.prompts.length > 0 ? config : null, now);
		const kept = this.state.config();
		const refused = this.refusal(kept);
		if (refused) return refused;
		if (this.state.runsOn(dayOf(now), "manual") >= AI_MANUAL_RUNS_A_DAY)
			return {
				started: null,
				reason: "too_many",
				detail: `${AI_MANUAL_RUNS_A_DAY} runs have been started by hand today, the most a day: the daily run goes on`,
			};
		return this.start(kept as AiVisibilityConfig, "manual", by);
	}

	private refusal(config: AiVisibilityConfig | null): AiNotStarted | null {
		if (!config || config.prompts.length === 0)
			return {
				started: null,
				reason: "no_prompts",
				detail: "the project has no active prompt: add one with POST /v0/ai_visibility/prompts",
			};
		if (this.enginesOn().length === 0)
			return {
				started: null,
				reason: "no_engines",
				detail:
					"no engine is on: give a provider's key on the Connections page, or with POST /v0/ai_visibility/engines/{provider}",
			};
		const running = this.state.running();
		if (running)
			return { started: null, reason: "running", detail: `a run is running: ${running.id}` };
		return null;
	}

	private async start(
		config: AiVisibilityConfig,
		trigger: AiVisibilityRun["trigger"],
		by: string | null,
	): Promise<AiTick> {
		const now = this.now();
		const day = dayOf(now);
		const run: AiVisibilityRun = {
			id: aiRunId(tagOf(this.project), day, trigger, this.state.runsOn(day, trigger) + 1),
			trigger,
			day,
			status: "running",
			started_at: now,
			updated_at: now,
			finished_at: null,
			created_by: by,
			prompts: config.prompts.length,
			engines: this.enginesOn(),
			checks: 0,
			failed: 0,
			spent_usd: 0,
			halted: [],
			stopped: null,
			written: 0,
			error: null,
		};
		this.state.putRun(run);
		try {
			await this.starter.start({
				project: this.project,
				account: "ai_visibility",
				run: run.id,
				source: "ai_visibility",
			});
		} catch (error) {
			if (!/already.exists/i.test(error instanceof Error ? error.message : "")) {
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
				return { started: null, reason: "not_started", detail: "the Workflow was not started" };
			}
		}
		return { started: this.state.run(run.id) ?? run };
	}

	// ---- Providers --------------------------------------------------------------------

	/** Connects a provider, or gives it a new key: kept sealed, its engines on from the next run. */
	connect(input: NewAiProvider, sealed: string): AiProviderConnection {
		const now = this.now();
		const kept = this.state.provider(input.provider);
		const connection: AiProviderConnection = {
			provider: input.provider,
			credential: input.credential,
			engines: enginesIn(input.provider, input.engines),
			model: input.model,
			status: "active",
			created_at: kept?.created_at ?? now,
			created_by: kept?.created_by ?? input.by,
			updated_at: now,
			problem: null,
			last_check_at: kept?.last_check_at ?? null,
		};
		return this.state.putProvider(connection, sealed);
	}

	update(
		provider: AiProvider,
		change: AiProviderChange,
		sealed?: string,
	): AiProviderConnection | null {
		const connection = this.state.provider(provider);
		if (!connection) return null;
		const next: AiProviderConnection = {
			...connection,
			...(change.engines ? { engines: enginesIn(provider, change.engines) } : {}),
			...(change.model !== undefined ? { model: change.model } : {}),
			...(change.credential ? { credential: change.credential } : {}),
			updated_at: this.now(),
		};
		if (change.paused === true) next.status = "paused";
		if (change.paused === false) next.status = "active";
		// A new key is a fresh start: what the old one was refused for is gone.
		if (sealed) next.problem = null;
		return this.state.putProvider(next, sealed);
	}

	/** Disconnects a provider: its key gone, its engines asked no more, from the next call on. */
	remove(provider: AiProvider): AiProviderConnection | null {
		const connection = this.state.provider(provider);
		if (!connection) return null;
		this.state.deleteProvider(provider);
		return connection;
	}

	// ---- A run, as its Workflow asks -------------------------------------------------

	/** The run's context, while it runs: its prompts least recently checked first. */
	startRun(runId: string): AiRunContext | null {
		const run = this.state.run(runId);
		const config = this.state.config();
		if (!run || run.status !== "running" || !config) return null;
		const checked = this.state.checkedAt();
		const order = new Map(config.prompts.map((prompt, i) => [prompt.id, i]));
		const prompts = config.prompts.toSorted((a, b) => {
			const at = checked.get(a.id) ?? -1;
			const bt = checked.get(b.id) ?? -1;
			return at - bt || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
		});
		this.touch(run);
		return {
			run,
			prompts,
			engines: this.enginesOn(),
			hosts: config.hosts,
			brand: config.brand,
			market: config.market,
		};
	}

	private touch(run: AiVisibilityRun, change: Partial<AiVisibilityRun> = {}): AiVisibilityRun {
		return this.state.putRun({ ...run, ...change, updated_at: this.now() });
	}

	/** Whether one engine may be called now for the run, and with what. */
	gate(runId: string, engine: AiEngineId): AiGate {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return { go: false, reason: "stopped" };
		const spec = AI_ENGINES[engine];
		if (run.halted.includes(spec.provider)) return { go: false, reason: "halted" };
		const connection = this.state.provider(spec.provider);
		const sealed = this.state.sealed(spec.provider);
		if (!connection || !sealed || !onEngines(connection).includes(engine))
			return { go: false, reason: "engine_off" };
		const cap = this.state.config()?.daily_usd ?? 0;
		if (this.state.spent(dayOf(this.now())).usd >= cap) return { go: false, reason: "budget" };
		return {
			go: true,
			provider: spec.provider,
			sealed,
			model: spec.model_settable && connection.model ? connection.model : spec.model,
		};
	}

	/**
	 * A check recorded, once: its cost counted to the day, its prompt
	 * checked where it was answered or billed, the run's counts moved. A
	 * refusal for good stops the run asking its provider, and the
	 * connection says what to do.
	 */
	record(runId: string, check: AiCheck, halt: SetupProblem | null): AiRecorded {
		const now = this.now();
		const day = dayOf(now);
		if (!this.state.addPending(check))
			return { recorded: false, spent_usd: this.state.spent(day).usd };
		this.state.spend(day, check.cost_usd);
		// A prompt every engine failed on stays unchecked; a billed failure counts as the day's check.
		if (check.error === null || check.cost_usd > 0) this.state.markChecked(check.prompt_id, now);
		const run = this.state.run(runId);
		if (run) {
			const halted =
				halt && !run.halted.includes(check.provider) ? [...run.halted, check.provider] : run.halted;
			this.touch(run, {
				checks: run.checks + 1,
				failed: run.failed + (check.error === null ? 0 : 1),
				spent_usd: run.spent_usd + check.cost_usd,
				halted,
			});
		}
		const connection = this.state.provider(check.provider);
		if (connection) {
			this.state.putProvider({
				...connection,
				last_check_at: now,
				problem: halt ?? (check.error === null ? null : connection.problem),
			});
		}
		return { recorded: true, spent_usd: this.state.spent(day).usd };
	}

	/** Checks recorded and not yet written, oldest first. */
	pending(limit = 2_000): AiCheck[] {
		return this.state.pending(limit);
	}

	/** Checks written to the table: no longer pending, the table SQL's to read. */
	written(runId: string, ids: readonly string[]): void {
		this.state.dropPending(ids);
		this.state.markTable(this.now());
		const run = this.state.run(runId);
		if (run) this.touch(run, { written: run.written + ids.length });
	}

	/** Whether the run may go on. */
	active(runId: string): boolean {
		return this.state.run(runId)?.status === "running";
	}

	/** How the run ended: every call made (`completed`), or stopped and why. */
	finishRun(
		runId: string,
		outcome: { stopped: AiStop | null; error?: SetupProblem | null },
	): AiVisibilityRun | null {
		const run = this.state.run(runId);
		if (!run || run.status !== "running") return run;
		return this.state.putRun({
			...run,
			status: outcome.error ? "failed" : outcome.stopped ? "stopped" : "completed",
			stopped: outcome.stopped,
			error: outcome.error ?? null,
			finished_at: this.now(),
			updated_at: this.now(),
		});
	}

	/** What the project's AI visibility says of itself. */
	status(): AiVisibilityStatus {
		const now = this.now();
		const day = dayOf(now);
		const spent = this.state.spent(day);
		return {
			providers: this.state.providers(),
			config: this.state.config(),
			runs: this.state.runs(10),
			today: { day, spent_usd: spent.usd, calls: spent.calls },
			checked: Object.fromEntries(
				[...this.state.checkedAt()].map(([id, at]) => [id, new Date(at).toISOString()]),
			),
			table: this.state.tableMade(),
		};
	}
}

/** The engines given that are the provider's, each once, in the run's order; all of them where none is given. */
export function enginesIn(provider: AiProvider, engines: readonly AiEngineId[]): AiEngineId[] {
	const own = enginesOf(provider);
	const picked = own.filter((id) => engines.includes(id));
	return picked.length > 0 ? picked : own;
}
