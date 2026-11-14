/**
 * The project's global holdout, as its report reads it (API.md §5.55).
 *
 * - **Its cohorts in SQL:** each distinct id's bucket, the first eight hex
 *   digits of the MD5 of `<salt>.<distinct id>` as an integer, modulo
 *   10,000, as `@plovent/flags`' `holdoutBucket` draws it. Basin SQL
 *   documents `md5`, which DuckDB and DataFusion answer alike, and no way to
 *   read hex as a number, so each digit is found in `'0123456789abcdef'`
 *   (`rolloutBucketSql`, the AI evaluations' sampling bucket, the same sum).
 * - **Stated power:** what lift its cumulative comparison can tell from none
 *   now, and by the end of its round at the pace people arrive: the
 *   always-valid interval's half-width, plus 0.84 standard errors, each at
 *   the variance the effect itself brings, so an effect that size is told
 *   four times in five (80% power). Worked out from the interval the answer
 *   gives, so CUPED's reduction is in it.
 * - **A suggested size:** the least share, in 0.5% steps from 1% to 20%,
 *   whose round would tell a given lift from none, from the project's
 *   arrivals and its metric's spread.
 */

import { rolloutBucketSql } from "./evaluationbackfill.ts";
import { literal } from "./dialect.ts";
import { sequentialHalfwidth } from "./experiment-stats.ts";

/** The arms of a holdout's comparison: the held cohort, its baseline, and the measured one. */
export const HOLDOUT_ARM = "holdout";
export const MEASUREMENT_ARM = "measurement";

/** The buckets a distinct id falls in: 0.01% each. */
export const HOLDOUT_SQL_BUCKETS = 10_000;

/** `column`'s bucket in `salt`, as SQL. */
export function holdoutBucketSql(salt: string, column: string): string {
	return rolloutBucketSql(`md5(${literal(`${salt}.`)} || ${column})`);
}

/** Percent as buckets: 5% is 500. */
export const holdoutSizeBuckets = (size: number) => Math.round(size * (HOLDOUT_SQL_BUCKETS / 100));

/** The z of 80% power. */
const Z_POWER = 0.8416212335729143;

/** The sequential half-width of one unit of spread at `n`: the interval's width, per standard deviation per observation. */
function perUnit(n: number, tuning: number, alpha: number): number {
	return sequentialHalfwidth(1, n, tuning, alpha);
}

/**
 * The spread per observation of the relative lift an always-valid interval
 * of half-width `(hi − lo) / 2` at `n` people in all says: what
 * `detectableAt` scales.
 */
export function spreadOf(interval: [number, number], n: number, tuning: number, alpha: number) {
	return (interval[1] - interval[0]) / 2 / perUnit(n, tuning, alpha);
}

/**
 * The lift told from none four times in five at `n` people in all, both
 * cohorts, where each observation's spread on the relative lift is `sd` with
 * no effect. Under an effect δ the measured cohort's mean is 1 + δ times the
 * held one's, so the relative lift's variance is (1 + (1 + δ)²) / 2 times
 * its value with none, for a metric whose spread per person the effect
 * leaves alone: solved for δ, a few steps from the value with none. A
 * conversion's spread grows with its rate, a little more than this allows.
 */
export function detectableAt(sd: number, n: number, tuning: number, alpha: number): number {
	const unit = perUnit(n, tuning, alpha) + Z_POWER / Math.sqrt(n);
	let effect = sd * unit;
	for (let step = 0; step < 20; step++) {
		effect = sd * unit * Math.sqrt((1 + (1 + effect) ** 2) / 2);
	}
	return effect;
}

/** What a holdout's comparison can tell, and whether it can tell anything. */
export interface HoldoutPower {
	status: "measurable" | "not_measurable";
	/** Why not, in words; null where it is. */
	reason: string | null;
	/** The relative lift it would tell from none now, at 80% power: 0.04 is ±4%. */
	detectable_now: number | null;
	/** The same by the round's end, if people keep arriving at their pace so far. */
	detectable_at_end: number | null;
	/** "Can detect ±X% at this traffic", or why it cannot. */
	statement: string;
}

/** The least each cohort needs before anything is said: as guardrails' `min_exposures`. */
export const HOLDOUT_MIN_PEOPLE = 100;

const percent = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/**
 * What a comparison's relative interval says it can tell: `interval` the
 * always-valid relative interval of measured against held, `people` each
 * cohort's, `elapsed` and `round` days.
 */
export function holdoutPower(input: {
	interval: [number, number] | null;
	people: { holdout: number; measurement: number };
	holdout_mean: number | null;
	alpha: number;
	tuning: number;
	elapsed_days: number;
	round_days: number;
}): HoldoutPower {
	const none = (reason: string): HoldoutPower => ({
		status: "not_measurable",
		reason,
		detectable_now: null,
		detectable_at_end: null,
		statement: `Not measurable: ${reason}`,
	});
	const { holdout, measurement } = input.people;
	if (Math.min(holdout, measurement) < HOLDOUT_MIN_PEOPLE) {
		return none(
			`each cohort needs ${HOLDOUT_MIN_PEOPLE} people before its lift is read; it has ${Math.min(holdout, measurement)}.`,
		);
	}
	if (input.holdout_mean === null || input.holdout_mean === 0) {
		return none("the held cohort has no outcome yet, so no lift relative to it can be read.");
	}
	if (input.interval === null) {
		return none("its statistics could not be worked out from these sums.");
	}
	const n = holdout + measurement;
	const sd = spreadOf(input.interval, n, input.tuning, input.alpha);
	const now = detectableAt(sd, n, input.tuning, input.alpha);
	const pace = input.elapsed_days > 0 ? input.round_days / input.elapsed_days : 1;
	const end = detectableAt(sd, Math.max(n, n * pace), input.tuning, input.alpha);
	if (!(now < 1)) {
		return {
			...none(
				`at this traffic it could tell only a lift of ${percent(now)} or more from none, nothing a round ships.`,
			),
			detectable_now: now,
			detectable_at_end: end,
		};
	}
	return {
		status: "measurable",
		reason: null,
		detectable_now: now,
		detectable_at_end: end,
		statement: `Can detect ±${percent(now)} at this traffic now, about ±${percent(end)} by the round's end.`,
	};
}

/** A size suggested for a holdout, and what it would tell. */
export interface HoldoutSuggestion {
	/** Percent held, as many measured; null where none up to 20% reaches the target. */
	size: number | null;
	/** The lift asked to be told, relative. */
	target: number;
	/** What the suggested size, or 20% where none reaches it, would tell by a round's end. */
	detectable: number | null;
	/** What the default 5% would tell by a round's end. */
	detectable_at_default: number | null;
	statement: string;
}

/**
 * The least share, in 0.5% steps from 1% to 20%, whose round of
 * `round_days` would tell `target` from none, at the project's pace of new
 * people (`people` over `days`, cookieless visitors and bots left out) and
 * its metric's coefficient of variation (`cv`, its standard deviation over
 * its mean per person), for two equal cohorts at α `alpha`.
 */
export function suggestHoldoutSize(input: {
	people: number;
	days: number;
	cv: number;
	target: number;
	round_days: number;
	alpha: number;
	tuning: number;
	default_size: number;
}): HoldoutSuggestion {
	const perRound = (input.people / Math.max(1, input.days)) * input.round_days;
	// Two equal cohorts: the relative lift's variance per observation is 4 cv².
	const sd = 2 * input.cv;
	const at = (size: number) => {
		const n = 2 * (size / 100) * perRound;
		return n >= 2 * HOLDOUT_MIN_PEOPLE && sd > 0
			? detectableAt(sd, n, input.tuning, input.alpha)
			: null;
	};
	const atDefault = at(input.default_size);
	for (let size = 1; size <= 20; size += 0.5) {
		const detectable = at(size);
		if (detectable !== null && detectable <= input.target) {
			return {
				size,
				target: input.target,
				detectable,
				detectable_at_default: atDefault,
				statement: `${size}% held out, and ${size}% measured, can detect ±${percent(detectable)} by a ${input.round_days}-day round's end at this traffic.`,
			};
		}
	}
	const most = at(20);
	return {
		size: null,
		target: input.target,
		detectable: most,
		detectable_at_default: atDefault,
		statement:
			most === null
				? "Not measurable at this traffic: too few people arrive for a holdout to read anything in a round."
				: `No size up to 20% can detect ±${percent(input.target)} in a ${input.round_days}-day round at this traffic: 20% could detect ±${percent(most)}.`,
	};
}
