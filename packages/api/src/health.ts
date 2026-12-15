/**
 * The deployment's health, as `GET /v0/health` answers it (API.md §4.8):
 * whether what it runs on its own still runs, and whether anything it was
 * given was dropped. The deployment's Worker gathers it and judges it
 * (`apps/edge-self/src/health.ts`), the hourly cron logging each problem as an
 * error; the API only says it, to a token that acts on every project.
 */

import { iso } from "./time.ts";

/**
 * Something the deployment runs on its own, and how it last went: the hourly
 * cron and each part of its work, the daily job's start, the daily backup,
 * and each alarm that schedules work. Times are epoch ms.
 */
export interface Heartbeat {
	name: string;
	/** When it last went well; null if it never has. */
	ok_at: number | null;
	/** When it last failed, and the error's name: never its message, which may hold data. */
	failed_at: number | null;
	error: string | null;
	/** By when it should go well again: past this, it is late. Null where nothing is due. */
	due_at: number | null;
	/**
	 * What its last run did, by count, where it says: the backup's
	 * `files_copied`, `bytes_copied`, `files_skipped` and `errors`.
	 */
	report?: Record<string, number>;
	/**
	 * `late` past `due_at`; `failing` where its last run failed and it is not
	 * late yet; `idle` where nothing is due; else `ok`.
	 */
	state: "ok" | "late" | "failing" | "idle";
}

/** What the check found wrong: each one an error in the Worker's log, and so a Workers Issue. */
export interface HealthProblem {
	/**
	 * `late` (a heartbeat), `daily_job_failed`, `erasure_waiting`,
	 * `rows_dropped`, `dropped_rows_unread` (Cloudflare's analytics did not
	 * answer) or `dead_letters`; as a notice, which leaves the deployment
	 * `ok`, `budget` (a project's month past 50, 80 or 100% of its budget) or
	 * `budget_projected` (on pace to pass it), and `live_alert_drift` (a live
	 * alert's newest hour over 5% apart from the committed table's, §5.29).
	 */
	code: string;
	/**
	 * What it is about: a heartbeat's name, a pipeline's id, `daily_job`,
	 * `erasures`; a project and the share of its budget, `<project> 80%`.
	 */
	subject: string;
	detail: string;
}

/** The rows Pipelines dropped in a window, by pipeline and cause, from Cloudflare's analytics. */
export interface DroppedRows {
	from: number;
	to: number;
	rows: Array<{ pipeline_id: string; error_family: string; error_type: string; count: number }>;
	/** Why they could not be read, where they could not. */
	error?: string;
}

export interface Health {
	status: "ok" | "unhealthy";
	checked_at: number;
	/** The Worker version that answered, where it knows (its version metadata binding). */
	version: { id: string; tag: string | null; timestamp: string | null } | null;
	problems: HealthProblem[];
	/** What it tells of that is not broken, which leaves it `ok`: projects' budgets passed, live alerts' drift. */
	notices: HealthProblem[];
	/** Null without the `HEALTH` object, which keeps them. */
	heartbeats: Heartbeat[] | null;
	/** The daily job's last run; null without the job. */
	daily_job: {
		started_at: number | null;
		ended_at: number | null;
		exit_code: number | null;
		reason: string | null;
	} | null;
	/** What erasure owes the tables; null without the queue. */
	erasures: { pending: number; oldest_pending_at: number | null } | null;
	/** Null without `ACCOUNT_ANALYTICS_TOKEN`. */
	dropped_rows: DroppedRows | null;
	/** Batches the ingest queue gave up on, kept to be sent again; null without the queue and bucket. */
	dead_letters: DeadLetters | null;
	/** Each project's month against its budget, those with one; null without the usage objects. */
	budgets: Budget[] | null;
}

/** A project's month against its budget (§3.10), in US dollars. */
export interface Budget {
	project: string;
	budget: number;
	/** `YYYY-MM`, UTC. */
	month: string;
	events: number;
	spent: number;
	/** `spent`, by what it was spent on. */
	costs: { events: number; recordings: number; evaluations: number };
	/** At the pace of its last whole days, by the month's end; null on its first day. */
	projected: number | null;
}

/** Batches the ingest queue gave up on, as kept in the bucket (`apps/edge-self/src/dead-letters.ts`). */
export interface DeadLetters {
	/** How long each is kept from when it first died, `DEAD_LETTER_DAYS`. */
	days: number;
	batches: number;
	events: number;
	/** When the oldest first died. */
	oldest_at: number | null;
	/** Those the hourly cron still sends again, each when it is due; the rest can't be read. */
	to_replay: number;
	/** By the error's name. */
	by_reason: Record<string, number>;
	truncated: boolean;
}

const at = (ms: number | null) => (ms === null ? null : iso(ms));
const cents = (usd: number) => Math.round(usd * 100) / 100;

/** The answer, its times as ISO 8601. */
export function healthJson(health: Health) {
	return {
		status: health.status,
		checked_at: iso(health.checked_at),
		version: health.version,
		problems: health.problems,
		notices: health.notices,
		heartbeats:
			health.heartbeats?.map((beat) => ({
				name: beat.name,
				state: beat.state,
				ok_at: at(beat.ok_at),
				failed_at: at(beat.failed_at),
				error: beat.error,
				due_at: at(beat.due_at),
				...(beat.report ? { report: beat.report } : {}),
			})) ?? null,
		daily_job: health.daily_job && {
			started_at: at(health.daily_job.started_at),
			ended_at: at(health.daily_job.ended_at),
			exit_code: health.daily_job.exit_code,
			reason: health.daily_job.reason,
		},
		erasures: health.erasures && {
			pending: health.erasures.pending,
			oldest_pending_at: at(health.erasures.oldest_pending_at),
		},
		dropped_rows: health.dropped_rows && {
			from: iso(health.dropped_rows.from),
			to: iso(health.dropped_rows.to),
			rows: health.dropped_rows.rows,
			...(health.dropped_rows.error ? { error: health.dropped_rows.error } : {}),
		},
		dead_letters: health.dead_letters && {
			...health.dead_letters,
			oldest_at: at(health.dead_letters.oldest_at),
		},
		budgets:
			health.budgets?.map((use) => ({
				...use,
				spent: cents(use.spent),
				costs: {
					events: cents(use.costs.events),
					recordings: cents(use.costs.recordings),
					evaluations: cents(use.costs.evaluations),
				},
				projected: use.projected === null ? null : cents(use.projected),
			})) ?? null,
	};
}
