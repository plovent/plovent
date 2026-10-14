/**
 * Answering one question: its plan, what the rollup may answer of it, the
 * cache, the engine.
 *
 * The API (`@plovent/api`) answers every question and every
 * discovery list through here, so a change to how the rollup is trusted is
 * made once. `choose` and `runChosen` are the two halves, apart so that a plan
 * can be priced between them, and a dry run can stop there.
 *
 * ## Which table
 *
 * The builders take the rollup whenever it could answer; whether it has been
 * checked to is a question only the deployment can answer
 * (`rollup_covers`). Trusted blindly, it once answered a funnel ten times too
 * small, quickly, and the cache kept it. So without a yes the events table
 * answers, and `declined` says why. A window running to the present gets the
 * rollup up to the last checked hour and raw events after it, in one query:
 * `until` says where.
 *
 * ## Late arrivals
 *
 * A window reads what arrived within its lag, and the hours after it that the
 * deployment's late index found events of it in (`late_index`). A plan is
 * built once to learn which windows it reads, and again with theirs.
 */

import { CachedEngine, type QueryCache } from "./cache.ts";
import { quantizeWindow } from "./catalog.ts";
import type {
	BuildOptions,
	DerivedTable,
	LateArrivals,
	QueryEngine,
	QueryPlan,
	QueryResult,
	TableOptions,
	TimeWindow,
} from "./types.ts";

export interface Coverage {
	covered: boolean;
	/** How far the rollup was checked, epoch ms: it answers arrivals before this. */
	up_to?: number;
	reason?: string;
	/** The revenue table's: the revenue events it holds, by name. */
	names?: string[];
}

export interface AnswerOptions {
	engine: QueryEngine;
	/** Where answers are kept. Without one, every question runs. */
	cache?: QueryCache;
	/** Ask the engine even when an answer is cached, and keep what it says. */
	refresh?: boolean;
	/** Fraction of settled cache hits to check against the engine. */
	verify_fraction?: number;
	random?: () => number;
	/** For writing to the cache without making the asker wait. */
	waitUntil?: (promise: Promise<unknown>) => void;
	now?: () => number;
	/**
	 * Whether reconciliation checked a derived table — the rollup, or the
	 * count table — and found it to agree, for every arrival this window
	 * reads. Without it neither answers.
	 */
	rollup_covers?: (window: TimeWindow, table?: DerivedTable) => Promise<Coverage>;
	/** Where windows' events arrived after their lag. Without it, nowhere. */
	late_index?: LateIndex;
}

/** A window a build asked the late arrivals of, and where its lag ends. */
export interface LateAsk {
	window: TimeWindow;
	after: number;
}

/**
 * The deployment's late index: for each ask, the ranges of `ingested_at` its
 * window's events arrived in after `after` (`BuildOptions.late`).
 */
export type LateIndex = (asks: readonly LateAsk[]) => Promise<ReadonlyArray<readonly TimeWindow[]>>;

/**
 * What builds are told of late arrivals, and learn. A build asks for a
 * window's as it goes, and is told none of one not looked up yet; the windows
 * asked are looked up together, and the plan is built again.
 */
export class LateBook {
	private readonly known = new Map<string, readonly TimeWindow[]>();
	private readonly wanted = new Map<string, LateAsk>();
	private readonly index: LateIndex;

	constructor(index: LateIndex) {
		this.index = index;
	}

	readonly late: LateArrivals = (window, after) => {
		const key = `${window.from.getTime()}/${window.to.getTime()}/${after}`;
		const known = this.known.get(key);
		if (known) return known;
		this.wanted.set(key, { window, after });
		return [];
	};

	/**
	 * Looks up the windows builds asked for and were not told: whether any
	 * had late arrivals, and a plan built without them is wrong. Failing to
	 * ask leaves them none: a window reads what arrived within its lag.
	 */
	async learn(): Promise<boolean> {
		if (this.wanted.size === 0) return false;
		const asks = [...this.wanted];
		this.wanted.clear();
		let found: ReadonlyArray<readonly TimeWindow[]>;
		try {
			found = await this.index(asks.map(([, ask]) => ask));
		} catch (error) {
			console.error(
				"could not ask for late arrivals",
				error instanceof Error ? error.message : error,
			);
			for (const [key] of asks) this.known.set(key, []);
			return false;
		}
		let any = false;
		asks.forEach(([key], i) => {
			const ranges = found[i] ?? [];
			this.known.set(key, ranges);
			if (ranges.length > 0) any = true;
		});
		return any;
	}
}

/**
 * Builds with the late arrivals of every window the build reads: again for
 * as long as it asks for windows it was not told, which a build told of
 * late arrivals seldom does, and a few times at most.
 */
async function withLate<T>(build: () => T, book: LateBook | null): Promise<T> {
	let built = build();
	for (let round = 0; book && round < 3 && (await book.learn()); round++) built = build();
	return built;
}

/**
 * A plan built outside `choose` — a list, SQL — with its windows' late
 * arrivals: a question's, told its project, or SQL's, whose project is in
 * its ask.
 */
export async function lateBuilt<T, O extends TableOptions>(
	build: (given: O) => T,
	given: O,
	index: LateIndex | undefined,
): Promise<T> {
	const book = index ? new LateBook(index) : null;
	const told = book ? { ...given, late: book.late } : given;
	return withLate(() => build(told), book);
}

export interface Answered {
	plan: QueryPlan;
	result: QueryResult;
	/** The window actually asked: rounded down to the roll interval. */
	window: TimeWindow;
	/** Why the rollup did not answer, when it could have. */
	declined?: string;
	/** Where a mixed answer switched from the rollup to raw events. */
	until?: Date;
}

/**
 * Builds the plan with `build`, lets the rollup answer only as far as it has
 * been vouched for, and runs it through the cache. `raw` keeps the rollup out
 * entirely, which is how the two are compared. Engine errors are the caller's:
 * an `AnswerError` carries the plan, and a `QueryError` as its cause says whether R2 SQL refused the query or failed.
 */
export async function answer(
	build: (given: BuildOptions) => QueryPlan,
	window: TimeWindow,
	raw: boolean,
	options: AnswerOptions,
	given: BuildOptions,
): Promise<Answered> {
	return runChosen(await choose(build, window, raw, options, given), options);
}

/** A plan, chosen and not yet run: what a dry run prices. */
export interface Chosen {
	plan: QueryPlan;
	/** The window actually asked: rounded down to the roll interval. */
	window: TimeWindow;
	declined?: string;
	until?: Date;
}

/**
 * The plan `answer` would run: the rollup as far as it has been vouched for,
 * raw events for the rest, or raw events throughout when `raw`.
 */
export async function choose(
	build: (given: BuildOptions) => QueryPlan,
	window: TimeWindow,
	raw: boolean,
	options: Pick<AnswerOptions, "rollup_covers" | "late_index">,
	given: BuildOptions,
): Promise<Chosen> {
	const asked = quantizeWindow(window, given);
	const book = options.late_index ? new LateBook(options.late_index) : null;
	const told = book ? { ...given, late: book.late } : given;
	const make = (more: TableOptions) => withLate(() => build({ ...told, ...more }), book);
	if (raw) return { plan: await make({ source: "raw" }), window: asked };
	// Every derived table may answer, until reconciliation says one may not
	// here; then the plan is built again without it, and it falls to another
	// derived table or to raw events.
	const derived: Partial<Record<DerivedTable, boolean>> = { ...given.derived };
	const declined: string[] = [];
	let plan = await make({ source: "auto", derived });
	for (;;) {
		const reads = plan.derived ?? [];
		if (reads.length === 0) break;
		// What the plan reads of each, which a look-back or a zone can make
		// wider than the question.
		const coverages = await Promise.all(
			reads.map((read) => tableCoverage(read.window, read.table, options)),
		);
		const refused = reads.filter(
			(_, i) => !coverages[i]?.covered && coverages[i]?.up_to === undefined,
		);
		if (refused.length > 0) {
			for (const read of refused) {
				derived[read.table] = false;
				const reason =
					coverages[reads.indexOf(read)]?.reason ?? `${NAMES[read.table]} was not checked`;
				if (!declined.includes(reason)) declined.push(reason);
			}
			plan = await make({ source: "auto", derived });
			// A builder that read a refused table again would have this ask for
			// ever: raw events answer instead.
			if (plan.derived?.some((read) => derived[read.table] === false)) {
				plan = await make({ source: "raw" });
				break;
			}
			continue;
		}
		// Checked only so far, for one or more: all answer up to the earliest,
		// and raw events after it.
		const ups = coverages.flatMap((coverage) =>
			!coverage.covered && coverage.up_to !== undefined ? [coverage.up_to] : [],
		);
		if (ups.length > 0) {
			const until = new Date(Math.min(...ups));
			plan = await make({ source: "auto", derived, rollup_until: until });
			return {
				plan,
				window: asked,
				until,
				...(declined.length ? { declined: declined.join("; ") } : {}),
			};
		}
		break;
	}
	return { plan, window: asked, ...(declined.length ? { declined: declined.join("; ") } : {}) };
}

/** Runs a chosen plan through the cache and the engine. */
export async function runChosen(chosen: Chosen, options: AnswerOptions): Promise<Answered> {
	const { plan, window: asked, declined, until } = chosen;
	const now = options.now ?? Date.now;
	const engine = options.cache
		? new CachedEngine(options.engine, options.cache, {
				bypass: options.refresh === true,
				verify_fraction: options.verify_fraction ?? 0,
				...(options.random ? { random: options.random } : {}),
				...(options.waitUntil ? { waitUntil: options.waitUntil } : {}),
				now,
			})
		: options.engine;
	let result: QueryResult;
	try {
		result = await engine.run(plan);
	} catch (error) {
		throw new AnswerError(plan, error);
	}
	return {
		plan,
		result: result.computed_at === undefined ? { ...result, computed_at: now() } : result,
		window: asked,
		...(declined === undefined ? {} : { declined }),
		...(until === undefined ? {} : { until }),
	};
}

/**
 * The engine failed on this plan: `cause` is what it threw, a `QueryError`
 * when R2 SQL answered at all. Carries the plan, since the SQL that failed is
 * the first thing anyone debugging it needs.
 */
export class AnswerError extends Error {
	readonly plan: QueryPlan;
	constructor(plan: QueryPlan, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "AnswerError";
		this.plan = plan;
	}
}

/**
 * How far the rollup may answer this window. Failing to ask is an answer too:
 * the events table answers, and the answer says why.
 */
async function tableCoverage(
	window: TimeWindow,
	table: DerivedTable,
	options: Pick<AnswerOptions, "rollup_covers">,
): Promise<Coverage> {
	if (!options.rollup_covers) {
		return {
			covered: false,
			reason: "nothing checks the derived tables against the events table here",
		};
	}
	try {
		return await options.rollup_covers(window, table);
	} catch (error) {
		console.error(`could not ask whether the ${table} table covers a window`, error);
		return { covered: false, reason: `could not ask whether ${NAMES[table]} was checked` };
	}
}

const NAMES: Record<DerivedTable, string> = {
	rollup: "the rollup",
	counts: "the count table",
	firsts: "the first-seen table",
	revenue: "the revenue table",
};
