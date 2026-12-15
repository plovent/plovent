/**
 * The deployment's health (API.md §4.8): whether what it runs on its own still
 * runs, and whether rows it was given were dropped. Each problem is an error
 * in the Worker's log, which Workers Issues makes an issue of, and which the
 * account's notification policy emails (`scripts/notifications.ts`).
 *
 * What it reads:
 * - **Heartbeats**, kept by `HealthDO`, one object for the deployment: the
 *   hourly cron's, and each part of its work's; the daily job's start; the
 *   daily backup's, where `BACKUP` is bound, with what each run copied
 *   (`backup.ts`); and each alarm's that schedules work, the late index's and
 *   each project's flags, library, batch exports and imports objects'. When
 *   each last went well, when it last failed, and by when it should go well
 *   again.
 * - **The daily job's last run**, asked of its object, and **the erasure
 *   queue's oldest pending request**, asked of the queue: one waiting over 48
 *   hours means the job has missed at least one night. A run that failed is
 *   a problem; so is one the cron could not start, at once and while it
 *   lasts, and one that started and was never seen to end. Its start is
 *   expected from the cron's first run, so a deployment whose job has never
 *   started, a token or its container missing, is late within a day and two
 *   hours rather than never.
 * - **The rows Pipelines dropped** for not fitting their stream's schema,
 *   which ingest never hears of: Cloudflare's GraphQL Analytics API, its
 *   `pipelinesUserErrorsAdaptiveGroups`, read with `ACCOUNT_ANALYTICS_TOKEN`.
 * - **Dead batches**, which the ingest queue gave up on, kept in the bucket
 *   until the hourly cron has them stored (`dead-letters.ts`).
 * - **Each project's month against its budget** (API.md §3.10), from its
 *   usage object: past 50, 80 or 100% of it, or on pace to pass it, a notice
 *   rather than a problem, as nothing is broken: the deployment stays `ok`.
 *   The cron logs each mark once a month, so its Workers Issue emails once,
 *   and records it as the project's ingestion warning, where its owner
 *   looks rather than the account's.
 * - **Each project's live alerts held to the committed table** (API.md
 *   §5.29), from its library object: one whose newest hour checked counted
 *   over 5% apart from the table is a notice, not logged, as its counts are
 *   provisional anyway.
 *
 * The hourly cron checks all of it and logs each problem, every hour it
 * lasts. A cron that has stopped firing cannot say so itself, so the health
 * object's own alarm, at three quarters past each hour, looks at the cron's
 * heartbeat, and where it is late says so, with everything else that is; and
 * the cron sets that alarm again should it ever stop. `GET /v0/health` asks
 * the same, now.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { budgetMarks, sampleFor } from "@plovent/adapters";
import type {
	Budget,
	DeadLetters,
	DroppedRows,
	Health,
	HealthProblem,
	Heartbeat,
} from "@plovent/api";
import type { LiveDrifted } from "@plovent/library";
import { type ErasureDO, erasureStatus } from "@plovent/person";
import { DAILY_JOB_NAME, type DailyJob, type DailyRun, RUN_CAP_MS } from "./daily-job.ts";
import { DEAD_PREFIX, deadLetterDays, deadLettersOf, deadStoreOf } from "./dead-letters.ts";
import {
	DESTINATIONS_DEAD_PREFIX,
	type DestinationDeadLetters,
	destinationDeadLettersOf,
	destinationDeadStoreOf,
} from "./destination-dead-letters.ts";
import {
	errorName,
	expectHeartbeat,
	HEALTH_OBJECT,
	type HealthNamespace,
	keepHeartbeat,
	moveHeartbeat,
	type Outcome,
} from "./heartbeat.ts";

export {
	errorName,
	HEALTH_OBJECT,
	healthBinding,
	type HealthNamespace,
	type Outcome,
} from "./heartbeat.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The hourly cron's own heartbeat; its parts' are `cron:<part>`. */
export const CRON = "cron";
/** The health object's alarm's: the watch on the cron. */
export const WATCH = "health:watch";
/** The daily job's start, from the cron. */
export const DAILY_JOB = "daily_job";

/**
 * How long the hourly cron, and each part of its work, may go without going
 * well: two hours and ten minutes. One missed hour is not said; two are.
 */
export const CRON_ALLOWANCE_MS = 2 * HOUR + 10 * MINUTE;
/** The daily job starts once a day: a day and two hours without a start is late. */
export const DAILY_ALLOWANCE_MS = 26 * HOUR;
/**
 * How long past its cap a run may go without its end being kept before it is
 * said: the job's object stops it at the cap, and keeps how it ended within
 * its watch's minute.
 */
export const DAILY_END_GRACE_MS = 15 * MINUTE;
/**
 * How late an alarm may be past the time it set: half an hour. Cloudflare
 * retries a failed alarm within minutes; one that stopped is gone for good.
 */
export const ALARM_GRACE_MS = 30 * MINUTE;
/** An erasure waiting longer has missed at least one of the daily job's nights. */
export const ERASURE_WAIT_MS = 48 * HOUR;
/** The minute past each hour the health object watches the cron at: half an hour after it runs. */
export const WATCH_MINUTE = 45;

export { VERSION_HEADER, VERSION_PATH, versionAnswer } from "./version.ts";

/** A heartbeat as kept: its state is read against the time asked. */
export type Beat = Omit<Heartbeat, "state">;

/**
 * Expects the daily job's start within its allowance of the cron's run at
 * `scheduledTime`, where no start is kept yet: the cron's every run, from its
 * first. Without it, a job that has never started has no deadline to pass,
 * and is never late.
 */
export async function expectDailyStart(
	health: HealthNamespace | undefined,
	scheduledTime: number,
): Promise<void> {
	await expectHeartbeat(health, `${CRON}:${DAILY_JOB}`, scheduledTime + DAILY_ALLOWANCE_MS);
}

/** A heartbeat's state at `now` (API.md §4.8). */
export function stateOf(beat: Beat, now: number): Heartbeat["state"] {
	if (beat.due_at !== null && now > beat.due_at) return "late";
	if (beat.failed_at !== null && (beat.ok_at === null || beat.failed_at > beat.ok_at))
		return "failing";
	return beat.due_at === null ? "idle" : "ok";
}

/** The next time the health object watches the cron: the next three quarters past an hour. */
export function nextWatch(now: number): number {
	const hour = Math.floor(now / HOUR) * HOUR;
	const at = hour + WATCH_MINUTE * MINUTE;
	return at > now ? at : at + HOUR;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Each late heartbeat, as a problem. */
export function lateProblems(beats: readonly Beat[], now: number): HealthProblem[] {
	return beats
		.filter((beat) => stateOf(beat, now) === "late")
		.map((beat) => ({
			code: "late",
			subject: beat.name,
			detail: `${beat.ok_at === null ? "never went well" : `last went well at ${iso(beat.ok_at)}`}${
				beat.failed_at !== null && (beat.ok_at === null || beat.failed_at > beat.ok_at)
					? `, and last failed at ${iso(beat.failed_at)} (${beat.error ?? "an error"})`
					: ""
			}; it was due again by ${iso(beat.due_at as number)}`,
		}));
}

/**
 * A problem in the Worker's log. The first argument names it alone, so that
 * Workers Issues groups each one's hours as one issue; what changes goes after.
 */
export function logProblem(problem: HealthProblem): void {
	console.error(`health: ${problem.code} ${problem.subject}`, problem.detail);
}

/** The heartbeats, kept by name: one object for the deployment. */
export class HealthDO extends DurableObject {
	private armed = false;

	/** Keeps how one thing went. */
	async beat(name: string, outcome: Outcome, now: number): Promise<void> {
		await this.record([{ name, ...outcome }], now);
		await this.arm(now);
	}

	/** Keeps how several went, at once: a cron run's parts. */
	async beats(outcomes: Array<Outcome & { name: string }>, now: number): Promise<void> {
		for (let at = 0; at < outcomes.length; at += STORAGE_KEYS)
			await this.record(outcomes.slice(at, at + STORAGE_KEYS), now);
		await this.arm(now);
	}

	/**
	 * Expects a heartbeat by `due_at`, where none is kept: something run for
	 * the first time is late then if it never goes well. One already kept is
	 * left as it is, its own deadline standing.
	 */
	async expect(name: string, due_at: number, now: number): Promise<void> {
		const kept = await this.ctx.storage.get<Beat | number>([SINCE, KEY + name]);
		if (!kept.has(KEY + name)) {
			await this.ctx.storage.put({
				...(kept.has(SINCE) ? {} : { [SINCE]: now }),
				[KEY + name]: { name, ok_at: null, failed_at: null, error: null, due_at } satisfies Beat,
			});
		}
		await this.arm(now);
	}

	/**
	 * Moves a heartbeat's deadline to `due_at`, and nothing else: its alarm
	 * was set again outside its run. One not kept is expected by then, as
	 * `expect` expects it.
	 */
	async due(name: string, due_at: number, now: number): Promise<void> {
		const kept = await this.ctx.storage.get<Beat | number>([SINCE, KEY + name]);
		const was = kept.get(KEY + name) as Beat | undefined;
		await this.ctx.storage.put({
			...(kept.has(SINCE) ? {} : { [SINCE]: now }),
			[KEY + name]: {
				...(was ?? { name, ok_at: null, failed_at: null, error: null }),
				due_at,
			} satisfies Beat,
		});
		await this.arm(now);
	}

	/** Forgets a heartbeat: what it watched is not run here any more, so is never said to be late. */
	async forget(name: string): Promise<void> {
		await this.ctx.storage.delete(KEY + name);
	}

	/**
	 * Every heartbeat kept; and the cron's, where it has never fired, due an
	 * allowance after anything first beat here: a cron that never fired at all
	 * is late too, and is said to be.
	 */
	async heartbeats(): Promise<Beat[]> {
		const beats = [...(await this.ctx.storage.list<Beat>({ prefix: KEY })).values()];
		const since = await this.ctx.storage.get<number>(SINCE);
		if (since !== undefined && !beats.some((beat) => beat.name === CRON)) {
			beats.push({
				name: CRON,
				ok_at: null,
				failed_at: null,
				error: null,
				due_at: since + CRON_ALLOWANCE_MS,
			});
		}
		return beats;
	}

	/** Sets the watch on the cron, should it have stopped. */
	async arm(now: number): Promise<void> {
		if (this.armed) return;
		if ((await this.ctx.storage.getAlarm()) === null)
			await this.ctx.storage.setAlarm(nextWatch(now));
		this.armed = true;
	}

	/**
	 * The watch: where the hourly cron is late, says so, and every other late
	 * heartbeat with it, since the cron's own check is not running. Then the
	 * next watch, an hour on.
	 */
	override async alarm(): Promise<void> {
		// Set again below; should this fail before then, the next `arm` looks.
		this.armed = false;
		const now = Date.now();
		const beats = await this.heartbeats();
		const cron = beats.find((beat) => beat.name === CRON);
		if (cron && stateOf(cron, now) === "late") {
			for (const problem of lateProblems(beats, now)) logProblem(problem);
		}
		const next = nextWatch(now);
		await this.record([{ name: WATCH, ok: true, due_at: next + ALARM_GRACE_MS }], now);
		await this.ctx.storage.setAlarm(next);
		this.armed = true;
	}

	private async record(outcomes: Array<Outcome & { name: string }>, now: number): Promise<void> {
		const kept = await this.ctx.storage.get<Beat | number>([
			SINCE,
			...outcomes.map((outcome) => KEY + outcome.name),
		]);
		const next: Record<string, Beat | number> = kept.has(SINCE) ? {} : { [SINCE]: now };
		for (const { name, ok, error, due_at, report } of outcomes) {
			const was = (kept.get(KEY + name) as Beat | undefined) ?? {
				name,
				ok_at: null,
				failed_at: null,
				error: null,
				due_at: null,
			};
			// A failure keeps the deadline the last success set: failing does not make it later.
			// What the run did is its own, however it went: a failed run's report says how far it got.
			next[KEY + name] = {
				...(ok
					? { ...was, ok_at: now, due_at: due_at ?? null }
					: { ...was, failed_at: now, error: error ?? "Error" }),
				...(report ? { report } : {}),
			};
		}
		await this.ctx.storage.put(next);
	}

	// Safe to run again where the runtime cannot tell a call arrived: each
	// sets what it keeps to values given, the caller's `now` among them, or
	// reads, or sets the watch only where none is set.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.beat,
			this.prototype.beats,
			this.prototype.expect,
			this.prototype.due,
			this.prototype.forget,
			this.prototype.heartbeats,
			this.prototype.arm,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/** What heartbeats are kept under. */
const KEY = "beat:";
/** When anything first beat here. */
const SINCE = "since";
/** The most keys one storage call takes, the first moment's among them. */
const STORAGE_KEYS = 127;

/**
 * An object's alarm, watched: run as it was, and how it went kept as
 * `name`'s heartbeat, due by the next alarm it set with half an hour's grace,
 * and nothing due where it set none. A failure is kept and thrown on, so
 * Cloudflare retries the alarm as before.
 */
export async function watchedAlarm(
	health: HealthNamespace | undefined,
	storage: Pick<DurableObjectStorage, "getAlarm">,
	name: string,
	run: () => Promise<void>,
): Promise<void> {
	try {
		await run();
	} catch (error) {
		await keepHeartbeat(health, name, { ok: false, error: errorName(error) });
		throw error;
	}
	const next = await storage.getAlarm();
	await keepHeartbeat(health, name, {
		ok: true,
		due_at: next === null ? null : next + ALARM_GRACE_MS,
	});
	// Set again while that was kept, by a call the run's work answered: due then.
	const since = await storage.getAlarm();
	if (since !== null && since !== next) await movedAlarm(health, name, since);
}

/**
 * An object's alarm set again outside its run, for `at`: `name`'s heartbeat
 * due by then, with the same grace. Without it, an alarm its run left set
 * for minutes on, then moved hours on, reads as late in between.
 */
export async function movedAlarm(
	health: HealthNamespace | undefined,
	name: string,
	at: number,
): Promise<void> {
	await moveHeartbeat(health, name, at + ALARM_GRACE_MS);
}

/**
 * One run of the hourly cron's work, watched. The cron's own heartbeat is
 * kept at once; each part's once every part has settled, due again within the
 * cron's allowance. A part's outcome is its promise's, unless `judged` reads
 * it otherwise, or as nothing to keep. A part that is not every hour's is
 * judged with a deadline of its own, and in the hours between `waits` holds
 * its deadline there.
 */
export class CronRun {
	private readonly parts: Array<Promise<(Outcome & { name: string }) | null>> = [];
	private readonly waiting: Array<{ name: string; due_at: number }> = [];
	private readonly health: HealthNamespace | undefined;
	/** When the cron fired: what its heartbeats are due again from. */
	private readonly at: number;

	constructor(health: HealthNamespace | undefined, at: number) {
		this.health = health;
		this.at = at;
	}

	/** `work`, as it is, its outcome kept as `cron:<name>`'s heartbeat. */
	part<T>(name: string, work: Promise<T>, judged?: (value: T) => Outcome | null): Promise<T> {
		const due_at = this.at + CRON_ALLOWANCE_MS;
		this.parts.push(
			work.then(
				(value) => {
					const outcome = judged ? judged(value) : { ok: true };
					return outcome && { name: `${CRON}:${name}`, due_at, ...outcome };
				},
				(error: unknown) => ({ name: `${CRON}:${name}`, ok: false, error: errorName(error) }),
			),
		);
		return work;
	}

	/**
	 * A part this run is not the hour of: its heartbeat's deadline is held at
	 * `due_at`, and nothing else of it changes. A weekly part judged with an
	 * hour's deadline was late all week (plovent-test, 2026-11-23 to 11-27):
	 * this also moves a deadline kept so.
	 */
	waits(name: string, due_at: number): void {
		this.waiting.push({ name: `${CRON}:${name}`, due_at });
	}

	/**
	 * Keeps the cron's heartbeat, then every part's. The parts are named as
	 * the handler runs, after this is called: it waits until no more come.
	 */
	async kept(): Promise<void> {
		const { health } = this;
		if (!health) return;
		const object = health.getByName(HEALTH_OBJECT);
		try {
			await object.beat(CRON, { ok: true, due_at: this.at + CRON_ALLOWANCE_MS }, Date.now());
			const outcomes: Array<Outcome & { name: string }> = [];
			for (let settled = 0; settled < this.parts.length;) {
				const batch = this.parts.slice(settled);
				settled = this.parts.length;
				for (const outcome of await Promise.all(batch)) if (outcome) outcomes.push(outcome);
			}
			if (outcomes.length > 0) await object.beats(outcomes, Date.now());
			for (const { name, due_at } of this.waiting) await object.due(name, due_at, Date.now());
		} catch (error) {
			console.error("heartbeats not kept", CRON, errorName(error));
		}
	}
}

// ---------------------------------------------------------------------------
// The rows Pipelines dropped, from Cloudflare's GraphQL Analytics API.

export const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

/**
 * Each pipeline's dropped rows in a window, by cause: Cloudflare's own
 * query, account-wide, with the pipeline as a dimension
 * (developers.cloudflare.com/pipelines/observability/metrics, read 2026-10-16).
 */
export const DROPPED_ROWS_QUERY = `query DroppedRows($account: String!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      pipelinesUserErrorsAdaptiveGroups(
        limit: 1000
        filter: { datetime_geq: $from, datetime_leq: $to }
        orderBy: [count_DESC]
      ) {
        count
        dimensions { pipelineId errorFamily errorType }
      }
    }
  }
}`;

/** A time as the GraphQL API's `Time` takes it: to the second. */
const graphqlTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

interface GraphqlAnswer {
	data?: {
		viewer?: {
			accounts?: Array<{
				pipelinesUserErrorsAdaptiveGroups?: Array<{
					count?: number;
					dimensions?: { pipelineId?: string; errorFamily?: string; errorType?: string };
				}>;
			}>;
		};
	} | null;
	errors?: Array<{ message?: string }> | null;
}

/**
 * The rows Pipelines dropped from `from` up to `to`, with a token holding
 * Account Analytics Read. The window's last second is `to`'s one before:
 * the API's bounds are whole seconds, both kept, so one window's end is never
 * the next one's start. What could not be read says why, in `error`.
 */
export async function droppedRows(
	fetcher: (url: string, init: RequestInit) => Promise<Response>,
	account: string,
	token: string,
	from: number,
	to: number,
): Promise<DroppedRows> {
	const failed = (error: string): DroppedRows => ({ from, to, rows: [], error });
	let response: Response;
	try {
		response = await fetcher(GRAPHQL_URL, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({
				query: DROPPED_ROWS_QUERY,
				variables: { account, from: graphqlTime(from), to: graphqlTime(to - 1000) },
			}),
		});
	} catch (error) {
		return failed(`Cloudflare's GraphQL Analytics API could not be reached (${errorName(error)})`);
	}
	let answer: GraphqlAnswer;
	try {
		answer = (await response.json()) as GraphqlAnswer;
	} catch {
		return failed(`Cloudflare's GraphQL Analytics API answered ${response.status}, not JSON`);
	}
	const errors = (answer.errors ?? []).map((error) => error.message ?? "an error");
	if (!response.ok || errors.length > 0) {
		return failed(
			`Cloudflare's GraphQL Analytics API answered ${response.status}${errors.length > 0 ? `: ${errors.join("; ")}` : ""}`,
		);
	}
	const groups = answer.data?.viewer?.accounts?.[0]?.pipelinesUserErrorsAdaptiveGroups ?? [];
	return {
		from,
		to,
		rows: groups
			.filter((group) => (group.count ?? 0) > 0)
			.map((group) => ({
				pipeline_id: group.dimensions?.pipelineId ?? "unknown",
				error_family: group.dimensions?.errorFamily ?? "unknown",
				error_type: group.dimensions?.errorType ?? "unknown",
				count: group.count ?? 0,
			})),
	};
}

/** The hour the cron's check reads drops over: the last whole hour, a quarter of an hour behind. */
export function checkedHour(scheduledTime: number): { from: number; to: number } {
	const to = Math.floor(scheduledTime / HOUR) * HOUR;
	return { from: to - HOUR, to };
}

// ---------------------------------------------------------------------------
// The check.

/** Where a check reads from: each absent where the deployment has not bound it. */
export interface HealthSources {
	heartbeats?: () => Promise<Beat[]>;
	/** The daily job's last run, as its object keeps it. */
	dailyJob?: () => Promise<DailyRun | null>;
	erasures?: () => Promise<{ pending: number; oldest_pending_at: number | null } | null>;
	dropped?: (from: number, to: number) => Promise<DroppedRows>;
	deadLetters?: () => Promise<DeadLetters>;
	/** What the destinations queue gave up on, kept to be queued again (destination-dead-letters.ts). */
	destinationDeadLetters?: () => Promise<DestinationDeadLetters>;
	budgets?: () => Promise<Budget[]>;
	/** Each project's live alerts whose newest hour held to the committed table was over 5% apart (§5.29). */
	liveDrift?: () => Promise<LiveDrift[]>;
	version?: { id: string; tag?: string | null; timestamp?: string | null };
}

/** A live alert's newest hour held to the committed table, over 5% apart: its project's. */
export interface LiveDrift extends LiveDrifted {
	project: string;
}

/** A live alert's drift as a notice: nothing is broken, and its count stays provisional. */
export function liveDriftNotice(drift: LiveDrift): HealthProblem {
	const percent = Math.round(drift.share * 1000) / 10;
	return {
		code: "live_alert_drift",
		subject: `${drift.project} ${drift.alert_id}`,
		detail: `the live alert${drift.name ? ` "${drift.name}"` : ""} counted ${drift.live} events that arrived in the hour from ${iso(drift.hour)}, where the events table holds ${drift.stored} (${percent}% apart): its counts and what it told from them are provisional`,
	};
}

/** Where the projects' budgets are read, and what they reached told (API.md §3.10). */
export interface BudgetSource {
	/** Each project's month against its budget at `now`, those with one. */
	uses(now: number): Promise<Budget[]>;
	/**
	 * Records a mark a month reached, `80` or `projected`, as its project's
	 * ingestion warning: once a month, however many hours it lasts. True the
	 * first time, when it is logged too.
	 */
	tell(use: Budget, mark: string): Promise<boolean>;
	/**
	 * Has the project keep one visitor in at least `n` for the rest of the
	 * day, and holds the day to its budget, which its quota is taken from.
	 */
	sample(use: Budget, n: number): Promise<void>;
}

const usd = (value: number) => `$${value.toFixed(2)}`;

/** A project's month, as a notice for each mark it reached, `80` or `projected`. */
export function budgetNotices(use: Budget): Array<{ mark: string; notice: HealthProblem }> {
	const { reached, projected } = budgetMarks(use);
	const month = `${use.month} has cost ${usd(use.spent)} of its ${usd(use.budget)} budget: ${use.events} events ${usd(use.costs.events)}, recordings ${usd(use.costs.recordings)}, AI evaluations ${usd(use.costs.evaluations)}`;
	const pace =
		use.projected === null ? "" : `; on pace for ${usd(use.projected)} by the month's end`;
	const notices: Array<{ mark: string; notice: HealthProblem }> = [];
	if (reached !== null) {
		notices.push({
			mark: String(reached),
			notice: {
				code: "budget",
				subject: `${use.project} ${reached}%`,
				detail: `${month}${pace}${reached === 100 ? "; past it, its visitors are sampled" : ""}`,
			},
		});
	}
	if (projected) {
		notices.push({
			mark: "projected",
			notice: { code: "budget_projected", subject: use.project, detail: `${month}${pace}` },
		});
	}
	const sample = sampleFor(use);
	if (sample > 1) {
		notices.push({
			mark: `sample-${sample}`,
			notice: {
				code: "budget_sampling",
				subject: `${use.project} 1/${sample}`,
				detail: `${month}: one visitor in ${sample} is kept, whole, each of their events counted ${sample} times; the rest are dropped until the month turns`,
			},
		});
	}
	return notices;
}

/** A source's answer, or what it failed with as a problem. */
async function read<T>(
	subject: string,
	source: (() => Promise<T>) | undefined,
	problems: HealthProblem[],
): Promise<T | null> {
	if (!source) return null;
	try {
		return await source();
	} catch (error) {
		problems.push({
			code: "unreadable",
			subject,
			detail: `could not be read (${errorName(error)})`,
		});
		return null;
	}
}

/**
 * The deployment's health at `now`, each problem named: late heartbeats, the
 * daily job's last run where it failed, an erasure waiting over 48 hours,
 * rows Pipelines dropped over `window`, or the reason they could not be read,
 * and any dead batch kept.
 */
export async function healthOf(
	sources: HealthSources,
	now: number,
	window: { from: number; to: number },
): Promise<Health> {
	const problems: HealthProblem[] = [];
	const { dropped: drops } = sources;
	const [beats, daily, erasures, dropped, dead, undelivered, budgets, drift] = await Promise.all([
		read("heartbeats", sources.heartbeats, problems),
		read("daily_job", sources.dailyJob, problems),
		read("erasures", sources.erasures, problems),
		read("pipelines", drops && (() => drops(window.from, window.to)), problems),
		read("dead_letters", sources.deadLetters, problems),
		read("destination_dead_letters", sources.destinationDeadLetters, problems),
		read("budgets", sources.budgets, problems),
		read("live_drift", sources.liveDrift, problems),
	]);
	if (beats) problems.push(...lateProblems(beats, now));
	// The cron's last try to start the job did not: said at once, not only once it is late.
	const start = beats?.find((beat) => beat.name === `${CRON}:${DAILY_JOB}`);
	if (start && start.failed_at !== null && stateOf(start, now) === "failing") {
		problems.push({
			code: "daily_job_not_started",
			subject: DAILY_JOB,
			detail: `the cron could not start it at ${iso(start.failed_at)}: ${start.error ?? "an error"}${
				start.ok_at === null ? "; it has never started" : `; it last started at ${iso(start.ok_at)}`
			}`,
		});
	}
	// Started, and its end never kept: its object restarted and lost its watch, or its alarms stopped.
	if (
		daily &&
		daily.started_at !== null &&
		daily.ended_at === null &&
		now - daily.started_at > RUN_CAP_MS + DAILY_END_GRACE_MS
	) {
		problems.push({
			code: "daily_job_unfinished",
			subject: DAILY_JOB,
			detail: `the run started at ${iso(daily.started_at)} was never seen to end, past the ${RUN_CAP_MS / MINUTE} minutes a run may take: what it did is not known`,
		});
	}
	if (daily && daily.ended_at !== null && daily.exit_code !== 0) {
		problems.push({
			code: "daily_job_failed",
			subject: DAILY_JOB,
			detail: `the run started at ${daily.started_at === null ? "an unknown time" : iso(daily.started_at)} ended at ${iso(daily.ended_at)}${
				daily.exit_code === null ? "" : ` with exit code ${daily.exit_code}`
			}${daily.reason ? `: ${daily.reason}` : ""}`,
		});
	}
	const oldest = erasures?.oldest_pending_at ?? null;
	if (erasures && oldest !== null && now - oldest > ERASURE_WAIT_MS) {
		problems.push({
			code: "erasure_waiting",
			subject: "erasures",
			detail: `${erasures.pending} erasure${erasures.pending === 1 ? "" : "s"} waiting for the daily job, the oldest since ${iso(oldest)}`,
		});
	}
	if (dropped?.error) {
		problems.push({ code: "dropped_rows_unread", subject: "pipelines", detail: dropped.error });
	}
	const byPipeline = new Map<string, Array<{ type: string; count: number }>>();
	for (const row of dropped?.rows ?? []) {
		const list = byPipeline.get(row.pipeline_id) ?? [];
		list.push({ type: `${row.error_family}/${row.error_type}`, count: row.count });
		byPipeline.set(row.pipeline_id, list);
	}
	for (const [pipeline, causes] of byPipeline) {
		const total = causes.reduce((sum, cause) => sum + cause.count, 0);
		problems.push({
			code: "rows_dropped",
			subject: pipeline,
			detail: `${total} row${total === 1 ? "" : "s"} dropped between ${iso((dropped as DroppedRows).from)} and ${iso((dropped as DroppedRows).to)}: ${causes
				.map((cause) => `${cause.count} ${cause.type}`)
				.join(", ")}`,
		});
	}
	if (dead && dead.batches > 0) {
		const left = dead.batches - dead.to_replay;
		problems.push({
			code: "dead_letters",
			subject: "ingest",
			detail: `${dead.batches}${dead.truncated ? "+" : ""} batch${dead.batches === 1 ? "" : "es"} (${dead.events} events) the ingest queue gave up on, the oldest first dead at ${
				dead.oldest_at === null ? "an unknown time" : iso(dead.oldest_at)
			}, kept under ${DEAD_PREFIX} (${Object.entries(dead.by_reason)
				.map(([reason, count]) => `${count} ${reason}`)
				.join(", ")}): ${dead.to_replay} to be sent again by the hourly cron, each when it is due${
				left > 0 ? `, ${left} unreadable and never sent` : ""
			}; each deleted ${dead.days} days after it first died`,
		});
	}
	// One problem under one name while any is kept, however many: told of once, not each hour.
	if (undelivered && undelivered.batches > 0) {
		const { messages, batches, next_at: next } = undelivered;
		problems.push({
			code: "dead_letters",
			subject: "destinations",
			detail: `${messages}${undelivered.truncated ? "+" : ""} message${messages === 1 ? "" : "s"} the destinations queue gave up on (${Object.entries(
				undelivered.by_kind,
			)
				.map(([kind, count]) => `${count} ${kind}`)
				.join(", ")}), in ${batches} batch${batches === 1 ? "" : "es"}, the oldest first dead at ${
				undelivered.oldest_at === null ? "an unknown time" : iso(undelivered.oldest_at)
			}, kept under ${DESTINATIONS_DEAD_PREFIX}: queued again by the hourly cron, the next ${
				next === null || next <= now ? "at its next run" : `from ${iso(next)}`
			}, each run once, and deleted ${undelivered.days} days after it first died`,
		});
	}
	// Told, not failing: a budget passed leaves the deployment `ok`.
	const notices = [
		...(budgets ?? []).flatMap((use) => budgetNotices(use).map(({ notice }) => notice)),
		// A live alert's count apart from the table's: told, as its counts are provisional anyway.
		...(drift ?? []).map(liveDriftNotice),
	];
	return {
		status: problems.length === 0 ? "ok" : "unhealthy",
		checked_at: now,
		version: sources.version
			? {
					id: sources.version.id,
					tag: sources.version.tag || null,
					timestamp: sources.version.timestamp || null,
				}
			: null,
		problems,
		notices,
		heartbeats:
			beats
				?.map((beat) => ({ ...beat, state: stateOf(beat, now) }))
				.sort((a, b) => a.name.localeCompare(b.name)) ?? null,
		daily_job: daily,
		erasures,
		dropped_rows: dropped,
		dead_letters: dead,
		budgets,
	};
}

// ---------------------------------------------------------------------------
// The deployment's own sources, from what it binds.

/** What of the deployment's bindings the check reads. */
export interface HealthBindings {
	HEALTH?: HealthNamespace;
	DAILY_JOB?: DurableObjectNamespace<DailyJob>;
	ERASURE_QUEUE?: DurableObjectNamespace<ErasureDO>;
	ACCOUNT_ANALYTICS_TOKEN?: string;
	/** The account, as the rest of the deployment names it. */
	R2_SQL_ACCOUNT_ID?: string;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	/** The ingest queue and the bucket its dead batches are kept in: both, or none are looked for. */
	INGEST_QUEUE?: unknown;
	/** The destinations queue, whose dead messages the same bucket keeps: as the ingest queue's. */
	DESTINATIONS_QUEUE?: unknown;
	TABLES?: R2Bucket;
	/** How many days a dead batch is kept: 28 unless set, at most 90 (`deadLetterDays`). */
	DEAD_LETTER_DAYS?: string | number;
}

/** What the check reads, each where the deployment binds it; the budgets where it says how. */
export function healthSources(
	env: HealthBindings,
	budgets?: BudgetSource,
	now: () => number = Date.now,
	liveDrift?: () => Promise<LiveDrift[]>,
): HealthSources {
	const { HEALTH, DAILY_JOB, ACCOUNT_ANALYTICS_TOKEN, R2_SQL_ACCOUNT_ID, CF_VERSION_METADATA } =
		env;
	return {
		...(HEALTH ? { heartbeats: () => HEALTH.getByName(HEALTH_OBJECT).heartbeats() } : {}),
		...(env.INGEST_QUEUE && env.TABLES
			? {
					deadLetters: async () =>
						deadLettersOf(
							deadStoreOf(env.TABLES as R2Bucket),
							deadLetterDays(env.DEAD_LETTER_DAYS),
						),
				}
			: {}),
		...(env.DESTINATIONS_QUEUE && env.TABLES
			? {
					destinationDeadLetters: async () =>
						destinationDeadLettersOf(
							destinationDeadStoreOf(env.TABLES as R2Bucket),
							deadLetterDays(env.DEAD_LETTER_DAYS),
						),
				}
			: {}),
		...(DAILY_JOB ? { dailyJob: () => DAILY_JOB.getByName(DAILY_JOB_NAME).lastRun() } : {}),
		...(env.ERASURE_QUEUE
			? {
					erasures: async () => {
						const owed = await erasureStatus(env);
						return owed && { pending: owed.pending, oldest_pending_at: owed.oldest_pending_at };
					},
				}
			: {}),
		...(ACCOUNT_ANALYTICS_TOKEN && R2_SQL_ACCOUNT_ID
			? {
					dropped: (from: number, to: number) =>
						droppedRows(
							(url, init) => fetch(url, init),
							R2_SQL_ACCOUNT_ID,
							ACCOUNT_ANALYTICS_TOKEN,
							from,
							to,
						),
				}
			: {}),
		...(budgets ? { budgets: () => budgets.uses(now()) } : {}),
		...(liveDrift ? { liveDrift } : {}),
		...(CF_VERSION_METADATA ? { version: CF_VERSION_METADATA } : {}),
	};
}

/**
 * The cron's check: the deployment's health, the rows dropped over the last
 * whole hour, each problem an error in the log, and the watch on the cron set
 * again should it have stopped.
 */
export async function checkHealth(
	env: HealthBindings,
	scheduledTime: number,
	budgets?: BudgetSource,
): Promise<void> {
	const health = await healthOf(
		healthSources(env, budgets),
		Date.now(),
		checkedHour(scheduledTime),
	);
	for (const problem of health.problems) logProblem(problem);
	// Each project's day held to its budget, which its quota is taken from; and past
	// its budget, its visitors sampled: one in as many as its spend says.
	if (budgets) {
		const sampling = (health.budgets ?? []).map((use) => budgets.sample(use, sampleFor(use)));
		for (const result of await Promise.allSettled(sampling)) {
			if (result.status === "rejected") {
				console.error("budget not sampled", errorName(result.reason));
			}
		}
	}
	// Each mark a month reached, told once: logged, so its Workers Issue emails once.
	if (budgets) {
		const told = (health.budgets ?? []).flatMap((use) =>
			budgetNotices(use).map(async ({ mark, notice }) => {
				if (await budgets.tell(use, mark)) logProblem(notice);
			}),
		);
		for (const result of await Promise.allSettled(told)) {
			if (result.status === "rejected") {
				console.error("budget not told", errorName(result.reason));
			}
		}
	}
	console.log(
		"health",
		JSON.stringify({ status: health.status, problems: health.problems.length }),
	);
	await env.HEALTH?.getByName(HEALTH_OBJECT).arm(Date.now());
}

/**
 * Each isolate's last day of drops, by its window: `GET /v0/health` asks
 * Cloudflare at most once an hour an isolate, well within the GraphQL API's
 * limits however often it is asked.
 */
let lastDay: { key: string; dropped: Promise<DroppedRows> } | null = null;

/** `GET /v0/health`'s answer: the health now, with the rows dropped over the last 24 whole hours. */
export async function healthNow(
	env: HealthBindings,
	now = Date.now(),
	budgets?: BudgetSource,
	liveDrift?: () => Promise<LiveDrift[]>,
): Promise<Health> {
	const to = Math.floor(now / HOUR) * HOUR;
	const window = { from: to - 24 * HOUR, to };
	const sources = healthSources(env, budgets, () => now, liveDrift);
	const { dropped } = sources;
	if (dropped) {
		const key = `${env.R2_SQL_ACCOUNT_ID}:${to}`;
		if (lastDay?.key !== key) {
			const asked = dropped(window.from, window.to);
			lastDay = { key, dropped: asked };
			// Kept only where it was read: a failure is asked again.
			void asked.then((rows) => {
				if (rows.error && lastDay?.dropped === asked) lastDay = null;
			});
		}
		const kept = lastDay.dropped;
		sources.dropped = () => kept;
	}
	return healthOf(sources, now, window);
}
