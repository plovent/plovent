/**
 * The cron entrypoint: one tick of the rollup.
 *
 * Takes the lock, runs what it can inside the tick's budget, and gives the
 * lock back. A tick that finds another run in flight does nothing and says so
 * — cron ticks overlap when a run is slow, and the object is what stops two of
 * them rolling the same slice.
 *
 * Everything it needs is passed in, so the same function serves the self-
 * deploy and hosted builds and can be driven directly from a test.
 */

import { type QueryEngine, R2SqlEngine, type R2SqlOptions } from "@plovent/query";
import { DOCursor, ROLLUP_CURSOR_NAME, type RollupDO } from "./do.ts";
import { type RollupOptions, type RollupReport, type RollupStream, runRollup } from "./job.ts";
import {
	type CountsOptions,
	type CountsReport,
	type CountsStream,
	maintainCounts,
} from "./counts.ts";
import {
	type FirstsOptions,
	type FirstsReport,
	type FirstsStream,
	maintainFirsts,
} from "./firsts.ts";
import { indexLate, type LateOptions, type LateReport } from "./late.ts";
import {
	maintainRevenueEvents,
	type RevenueOptions,
	type RevenueReport,
	type RevenueStream,
} from "./revenue.ts";
import { type ReconcileOptions, type ReconcileReport, reconcile } from "./reconcile.ts";

export interface ScheduledEnv {
	/** The object holding the watermark. One per deployment. */
	ROLLUP_CURSOR: DurableObjectNamespace<RollupDO>;
	/** The `person_event_daily` stream. */
	ROLLUP: RollupStream;
	/** R2 SQL, where the aggregate runs. */
	R2_SQL_ACCOUNT_ID: string;
	R2_SQL_BUCKET: string;
	R2_SQL_TOKEN: string;
	/**
	 * How far back a deployment that has never run starts, in milliseconds.
	 * The default is an hour, so a first tick does not try to roll up all of
	 * history by surprise. Raise it to backfill a table that already holds
	 * events — a new rollup over data ingested last week needs to reach back
	 * past it, and this is the knob that does not require touching the cursor.
	 */
	ROLLUP_START_BEHIND_MS?: string | number;
}

export interface TickOptions extends RollupOptions {
	/**
	 * Where a deployment that has never run starts. Relative to now, so a fresh
	 * install rolls up the last hour rather than all of history — a backfill is
	 * a deliberate `reset`, not something a first cron tick does by surprise.
	 */
	start_behind_ms?: number;
	now?: () => number;
	/** For tests, in place of R2 SQL. */
	engine?: QueryEngine;
}

const START_BEHIND_MS = 60 * 60_000;

export type TickResult =
	| ({ ran: true } & RollupReport)
	| { ran: false; reason: "held"; held_until: number; watermark: number };

/** One tick. Safe to call more often than there is work for. */
export async function tick(env: ScheduledEnv, options: TickOptions = {}): Promise<TickResult> {
	const now = options.now ?? (() => Date.now());
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));

	const configured = Number(env.ROLLUP_START_BEHIND_MS);
	const startBehind =
		options.start_behind_ms ??
		(Number.isFinite(configured) && configured > 0 ? configured : START_BEHIND_MS);
	const startAt = now() - startBehind;
	const claim = await stub.claim(now(), startAt);
	if (!claim.granted) {
		return {
			ran: false,
			reason: "held",
			held_until: claim.held_until ?? 0,
			watermark: claim.watermark,
		};
	}

	try {
		const report = await runRollup({
			engine: options.engine ?? r2sql(env),
			stream: env.ROLLUP,
			cursor: new DOCursor(stub, claim.watermark),
			now,
			options,
		});
		return { ran: true, ...report };
	} finally {
		// Even when the run threw: holding a lease over a failure would stop the
		// next tick retrying the slice, which is the thing that recovers it.
		await stub.release();
	}
}

/**
 * What reconciliation needs: the object that keeps its findings, and R2 SQL;
 * and the rollup's stream, to mend what it finds.
 */
export type ReconcileEnv = Pick<
	ScheduledEnv,
	"ROLLUP_CURSOR" | "R2_SQL_ACCOUNT_ID" | "R2_SQL_BUCKET" | "R2_SQL_TOKEN"
> & { ROLLUP?: RollupStream };

/**
 * One reconciliation pass: every settled hour of arrivals past what was last
 * checked. Its findings go to the same object as the watermark — there is one
 * rollup, so there is one place to ask about it. See `reconcile.ts`.
 */
export async function reconcileTick(
	env: ReconcileEnv,
	options: ReconcileOptions & { engine?: QueryEngine } = {},
): Promise<ReconcileReport> {
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
	return reconcile(options.engine ?? r2sql(env), stub, {
		...(env.ROLLUP ? { stream: env.ROLLUP } : {}),
		...options,
	});
}

/** What the count table's ledger needs: reconciliation's, and the table's stream. */
export type CountsEnv = ReconcileEnv & { COUNTS: CountsStream };

/**
 * One pass of the count table's ledger: the settled hours written, and the
 * landed ones checked and mended. See `counts.ts`.
 */
export async function countsTick(
	env: CountsEnv,
	options: CountsOptions & { engine?: QueryEngine } = {},
): Promise<CountsReport> {
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
	return maintainCounts(options.engine ?? r2sql(env), stub, env.COUNTS, options);
}

/** What the first-seen table's ledger needs: reconciliation's, and the table's stream. */
export type FirstsEnv = ReconcileEnv & { FIRSTS: FirstsStream };

/**
 * One pass of the first-seen table's ledger: the settled hours written, and
 * the landed ones checked and mended. See `firsts.ts`.
 */
export async function firstsTick(
	env: FirstsEnv,
	options: FirstsOptions & { engine?: QueryEngine } = {},
): Promise<FirstsReport> {
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
	return maintainFirsts(options.engine ?? r2sql(env), stub, env.FIRSTS, options);
}

/** What the revenue table's ledger needs: reconciliation's, and the table's stream. */
export type RevenueEnv = ReconcileEnv & { REVENUE_EVENTS: RevenueStream };

/**
 * One pass of the revenue table's ledger, for the project's revenue events
 * `names`: the settled hours written, and the landed ones checked and
 * mended. See `revenue.ts`.
 */
export async function revenueTick(
	env: RevenueEnv,
	names: readonly string[],
	options: RevenueOptions & { engine?: QueryEngine } = {},
): Promise<RevenueReport> {
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
	return maintainRevenueEvents(
		options.engine ?? r2sql(env),
		stub,
		env.REVENUE_EVENTS,
		names,
		options,
	);
}

/**
 * One pass of the late index now: every settled hour of arrivals past its
 * end, and the hours since, indexed where their late events are; and its
 * alarm set, should it have stopped. See `late.ts`.
 */
export async function lateTick(
	env: ReconcileEnv,
	options: LateOptions & { engine?: QueryEngine } = {},
): Promise<LateReport> {
	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
	const report = await indexLate(options.engine ?? r2sql(env), stub, options);
	await stub.armLate();
	return report;
}

/** The findings, as the query route asks for them. */
export function reconcileStore(env: Pick<ScheduledEnv, "ROLLUP_CURSOR">) {
	return env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));
}

function r2sql(env: ReconcileEnv): R2SqlEngine {
	const options: R2SqlOptions = {
		account_id: env.R2_SQL_ACCOUNT_ID,
		bucket: env.R2_SQL_BUCKET,
		token: env.R2_SQL_TOKEN,
	};
	return new R2SqlEngine(options);
}
