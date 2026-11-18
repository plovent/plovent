/**
 * A findings digest's statistics (API.md §5.58, the internal plan's
 * D3): what changed in the last seven days, tested against the same
 * weekdays of the weeks before, and each topline change split into how much
 * came from the traffic's mix and how much from rates within it.
 *
 * ## The seasonal baseline
 *
 * The window read is the last seven whole days; its baseline is the same
 * seven weekdays of each of the `N` weeks before (4 to 8), so a Monday is
 * only ever weighed against Mondays. A figure's baseline is its mean over
 * those weeks. Weeks before the project had anything are dropped, and so is
 * the oldest left where it is under half the others' median, a first week
 * begun midway; fewer than four left, nothing is tested (`baselineWeeks`).
 *
 * ## The tests
 *
 * Each candidate's figure this week is weighed against what its baseline
 * predicts, the prediction's variance the week's own plus the baseline
 * mean's (`1 + 1/N` of a week's), read as Student's t:
 *
 * - **A count** (sessions, visitors, conversions): its weeks' own variance,
 *   never below Poisson's (the baseline mean), on `N − 1`: traffic moves
 *   week to week with everything in it, and a few weeks say how much only
 *   roughly, so where they happened to move little it is no z test.
 * - **A share** (a segment's share of the sessions): a rate, of the
 *   sessions, so traffic moving as a whole moves no segment's share.
 * - **A rate** (conversion, the whole site's or a segment's): the pooled
 *   baseline rate `p̄`, its binomial variance `p̄(1 − p̄)/n` this week and
 *   over the baseline's sessions known, and the weekly rates' excess over
 *   binomial's (never below none) estimated on `N − 1`, read on
 *   Satterthwaite's degrees of freedom: rates that move no more than
 *   sampling are a z test, and those that move a lot the t of their weeks.
 * - **A sum** (revenue): no sampling part is known, so it is the weeks' own
 *   variance on `N − 1`.
 *
 * Every candidate that passes the minimum cells is tested; the tests are
 * corrected together by Benjamini–Hochberg at 10% (`FINDINGS_FDR`), and a
 * discovery is a finding only where its change is at least 10% of its
 * baseline (`MIN_RELATIVE_EFFECT`). The effect's floor is applied after
 * the correction, never before it, so it can only drop discoveries.
 *
 * ## Mix against rate
 *
 * A rate `R = Σ w_s r_s` over segments `s` (each segment's share of the
 * sessions `w_s`, its own rate `r_s`) changes by
 *
 *     ΔR = Σ (w₁ − w₀)(r₀ + r₁)/2   (mix: the traffic moved between segments)
 *        + Σ (r₁ − r₀)(w₀ + w₁)/2   (rate: the segments' own rates moved)
 *
 * exactly: each segment's two terms sum to `w₁r₁ − w₀r₀` (the symmetric,
 * or Shapley, shift-share), so there is no interaction left over. A segment
 * absent on one side takes the other side's rate, which changes nothing
 * (its weight there is 0). A count `C = N·R` (conversions, revenue)
 * changes by `ΔN·(R₀ + R₁)/2` (volume: more or fewer sessions at the same
 * rate) plus `(N₀ + N₁)/2 · ΔR`, that split into its mix and its rate the
 * same way, so volume, mix and rate sum to `ΔC`. A count of sessions alone
 * has no rate: its change is each segment's own.
 */

import { studentTCdf } from "./distributions.ts";

/** The ways a session is split: how it came, the page it came in on, its device, its country. */
export const FINDINGS_DIMENSIONS = ["channel", "page", "device", "country"] as const;
export type FindingsDimension = (typeof FINDINGS_DIMENSIONS)[number];

/** Every value of a dimension past its most common, summed: so the segments still sum to the whole. */
export const OTHER_VALUE = "$other";

/** The baseline's weeks, unless said, and the fewest and most. */
export const DEFAULT_BASELINE_WEEKS = 6;
export const MIN_BASELINE_WEEKS = 4;
export const MAX_BASELINE_WEEKS = 8;

/** The false discovery rate the tests are corrected to together. */
export const FINDINGS_FDR = 0.1;
/** The least change a finding is, relative to its baseline. */
export const MIN_RELATIVE_EFFECT = 0.1;
/** A cell's least sessions, this week or its baseline's mean, to be tested. */
export const MIN_SESSIONS = 100;
/** A rate's least conversions, its baseline's mean a week and as many expected this week, to be tested. */
export const MIN_CONVERSIONS = 10;
/** The most findings a digest says. */
export const MOST_FINDINGS = 5;

/** A period's sums of a cell: sessions, those that converted, and their revenue. */
export interface PeriodSums {
	sessions: number;
	conversions: number;
	revenue: number;
}

/** A dimension's value and its sums, one a period. */
export interface SegmentCells {
	value: string;
	periods: PeriodSums[];
}

/**
 * What a digest's read answered: each figure a period, the window read
 * first (index 0), then its baseline's weeks, the newest first.
 */
export interface FindingsCells {
	total: PeriodSums[];
	visitors: number[];
	segments: Record<FindingsDimension, SegmentCells[]>;
}

// ---------------------------------------------------------------------------
// The baseline.

const mean = (values: readonly number[]) =>
	values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

/** Sample variance, `n − 1` below. */
const variance = (values: readonly number[]) => {
	if (values.length < 2) return 0;
	const m = mean(values);
	return values.reduce((a, b) => a + (b - m) ** 2, 0) / (values.length - 1);
};

const median = (values: readonly number[]) => {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

/**
 * How many of the baseline's weeks are read, the newest first: those before
 * the project had sessions dropped, and the oldest left where it is under
 * half the others' median (a week the project began in midway).
 */
export function baselineWeeks(totalSessions: readonly number[]): number {
	const weeks = totalSessions.slice(1);
	let kept = weeks.length;
	while (kept > 0 && (weeks[kept - 1] ?? 0) <= 0) kept--;
	if (kept > 1) {
		const others = weeks.slice(0, kept - 1);
		if ((weeks[kept - 1] ?? 0) < median(others) / 2) kept--;
	}
	return kept;
}

// ---------------------------------------------------------------------------
// The tests.

export interface TestResult {
	/** What is weighed: a count, a rate, or a sum. */
	kind: "count" | "rate" | "sum";
	/** This week's figure. */
	current: number;
	/** What the baseline predicts: its weeks' mean, or a rate's pooled. */
	baseline: number;
	/** The baseline's weeks' own figures, the newest first. */
	weeks: number[];
	change: number;
	/** The change over the baseline; null where the baseline is 0. */
	relative: number | null;
	/** The standardised change, and its degrees of freedom (null: a z test). */
	t: number;
	df: number | null;
	p: number;
}

/** The p-value of `t` on Satterthwaite's degrees of freedom: `known` exact, `estimated` on `n − 1`. */
function tested(
	kind: TestResult["kind"],
	current: number,
	baseline: number,
	weeks: number[],
	known: number,
	estimated: number,
): TestResult | null {
	const n = weeks.length;
	const v = known + estimated;
	if (!(v > 0) || n < 2) return null;
	const change = current - baseline;
	const t = change / Math.sqrt(v);
	const df = estimated > 0 ? (v * v) / ((estimated * estimated) / (n - 1)) : null;
	// A z test where nothing is estimated, or as near as makes no difference.
	const p =
		df === null || df > 1e6
			? 2 * (1 - studentTCdf(Math.abs(t), 1e6))
			: 2 * (1 - studentTCdf(Math.abs(t), df));
	return {
		kind,
		current,
		baseline,
		weeks,
		change,
		relative: baseline !== 0 ? change / baseline : null,
		t,
		df: df === null ? null : Math.round(df * 100) / 100,
		p: Math.min(1, Math.max(0, p)),
	};
}

/**
 * A count this week against its weeks: the weeks' own variance on `N − 1`,
 * never below Poisson's. Traffic moves week to week far more than Poisson's
 * variance says, and a handful of weeks estimate how much only roughly, so
 * the count is read as the t of its weeks, not as a z test wherever they
 * happened to move little.
 */
export function countTest(current: number, weeks: readonly number[]): TestResult | null {
	const n = weeks.length;
	const m = mean(weeks);
	if (!(m > 0)) return null;
	return tested("count", current, m, [...weeks], 0, Math.max(variance(weeks), m) * (1 + 1 / n));
}

/** A rate this week against its weeks': binomial variance known, the weekly rates' excess over it estimated. */
export function rateTest(
	current: { sessions: number; conversions: number },
	weeks: ReadonlyArray<{ sessions: number; conversions: number }>,
): TestResult | null {
	const n = weeks.length;
	const sessions = weeks.reduce((a, w) => a + w.sessions, 0);
	const conversions = weeks.reduce((a, w) => a + w.conversions, 0);
	if (!(sessions > 0) || !(current.sessions > 0) || weeks.some((w) => !(w.sessions > 0)))
		return null;
	const p = conversions / sessions;
	const rates = weeks.map((w) => w.conversions / w.sessions);
	const bernoulli = p * (1 - p);
	const sampling = mean(weeks.map((w) => bernoulli / w.sessions));
	const excess = Math.max(0, variance(rates) - sampling);
	const known = bernoulli / current.sessions + bernoulli / sessions;
	const estimated = excess * (1 + 1 / n);
	return tested("rate", current.conversions / current.sessions, p, rates, known, estimated);
}

/** A sum this week against its weeks: nothing known of its sampling, the weeks' own variance on `N − 1`. */
export function sumTest(current: number, weeks: readonly number[]): TestResult | null {
	const n = weeks.length;
	const m = mean(weeks);
	const s2 = variance(weeks);
	if (!(m > 0) || !(s2 > 0)) return null;
	return tested("sum", current, m, [...weeks], 0, s2 * (1 + 1 / n));
}

/**
 * Benjamini–Hochberg's step-up procedure at `q`: which are discoveries, and
 * each one's adjusted p-value (its q-value), the least `q` it is one at.
 */
export function benjaminiHochberg(
	p: readonly number[],
	q = FINDINGS_FDR,
): { discovered: boolean[]; adjusted: number[] } {
	const m = p.length;
	const order = p.map((value, i) => ({ value, i })).sort((a, b) => a.value - b.value || a.i - b.i);
	let last = -1;
	for (let k = 0; k < m; k++) {
		if ((order[k] as { value: number }).value <= ((k + 1) * q) / m) last = k;
	}
	const discovered = Array.from({ length: m }, () => false);
	const adjusted = Array.from({ length: m }, () => 1);
	let least = 1;
	for (let k = m - 1; k >= 0; k--) {
		const { value, i } = order[k] as { value: number; i: number };
		least = Math.min(least, (value * m) / (k + 1));
		adjusted[i] = Math.min(1, least);
		if (k <= last) discovered[i] = true;
	}
	return { discovered, adjusted };
}

// ---------------------------------------------------------------------------
// Mix against rate.

/** A segment's two sides: its sessions and what its rate is of (conversions, or revenue). */
export interface SegmentSides {
	value: string;
	before: { sessions: number; amount: number };
	after: { sessions: number; amount: number };
}

export interface SegmentShift {
	value: string;
	share_before: number;
	share_after: number;
	rate_before: number | null;
	rate_after: number | null;
	/** This segment's part of the rate's change from its share moving. */
	mix: number;
	/** And from its own rate moving. */
	rate: number;
}

export interface Decomposition {
	before: { sessions: number; amount: number; rate: number | null };
	after: { sessions: number; amount: number; rate: number | null };
	/** The rate's change, `mix + rate`. */
	rate_change: { total: number; mix: number; rate: number };
	/** The amount's change (conversions, revenue), `volume + mix + rate`. */
	amount_change: { total: number; volume: number; mix: number; rate: number };
	segments: SegmentShift[];
}

/** The symmetric shift-share of a rate and its amount over segments that partition the sessions. */
export function decompose(segments: readonly SegmentSides[]): Decomposition {
	const n0 = segments.reduce((a, s) => a + s.before.sessions, 0);
	const n1 = segments.reduce((a, s) => a + s.after.sessions, 0);
	const c0 = segments.reduce((a, s) => a + s.before.amount, 0);
	const c1 = segments.reduce((a, s) => a + s.after.amount, 0);
	const r0 = n0 > 0 ? c0 / n0 : null;
	const r1 = n1 > 0 ? c1 / n1 : null;
	const shifts: SegmentShift[] = segments.map((s) => {
		const w0 = n0 > 0 ? s.before.sessions / n0 : 0;
		const w1 = n1 > 0 ? s.after.sessions / n1 : 0;
		// A side with no sessions takes the other's shares too, as it takes its rate below: no part
		// of a change it cannot have is called mix or rate, and the parts sum.
		const m0 = n0 > 0 ? w0 : w1;
		const m1 = n1 > 0 ? w1 : w0;
		const own0 = s.before.sessions > 0 ? s.before.amount / s.before.sessions : null;
		const own1 = s.after.sessions > 0 ? s.after.amount / s.after.sessions : null;
		// Absent on a side, it takes the other side's rate: its weight there is 0, so nothing changes.
		const a = own0 ?? own1 ?? 0;
		const b = own1 ?? own0 ?? 0;
		return {
			value: s.value,
			share_before: w0,
			share_after: w1,
			rate_before: own0,
			rate_after: own1,
			mix: (m1 - m0) * ((a + b) / 2),
			rate: (b - a) * ((m0 + m1) / 2),
		};
	});
	const mix = shifts.reduce((x, s) => x + s.mix, 0);
	const rate = shifts.reduce((x, s) => x + s.rate, 0);
	// A side with no sessions has no rate: it takes the other's, so the rate's change is none.
	const ra = r0 ?? r1 ?? 0;
	const rb = r1 ?? r0 ?? 0;
	const half = (n0 + n1) / 2;
	return {
		before: { sessions: n0, amount: c0, rate: r0 },
		after: { sessions: n1, amount: c1, rate: r1 },
		rate_change: { total: rb - ra, mix, rate },
		amount_change: {
			total: c1 - c0,
			volume: (n1 - n0) * ((ra + rb) / 2),
			mix: half * mix,
			rate: half * rate,
		},
		segments: shifts,
	};
}

// ---------------------------------------------------------------------------
// The candidates.

/** What a finding is of: a topline, or a segment's sessions or conversion rate. */
export const TOPLINE_TYPES = [
	"sessions",
	"visitors",
	"conversions",
	"conversion_rate",
	"revenue",
] as const;
export type ToplineType = (typeof TOPLINE_TYPES)[number];
export type SegmentType = `${FindingsDimension}_${"share" | "conversion_rate"}`;
export type FindingType = ToplineType | SegmentType;

/** Every finding type, toplines first. */
export const FINDING_TYPES: readonly FindingType[] = [
	...TOPLINE_TYPES,
	...FINDINGS_DIMENSIONS.flatMap(
		(dimension) => [`${dimension}_share`, `${dimension}_conversion_rate`] as SegmentType[],
	),
];

export interface Candidate {
	type: FindingType;
	/** `share`: a segment's share of the sessions. */
	metric: "sessions" | "visitors" | "share" | "conversions" | "conversion_rate" | "revenue";
	dimension: FindingsDimension | null;
	/** A segment's value, as the site sent it: data. */
	value: string | null;
	test: TestResult;
}

export interface Tested extends Candidate {
	/** Benjamini–Hochberg's adjusted p-value across every test of the digest. */
	q: number;
	/** A discovery at `FINDINGS_FDR`. */
	discovered: boolean;
	/** A discovery whose change is at least `MIN_RELATIVE_EFFECT`. */
	notable: boolean;
}

export interface Skipped {
	type: FindingType;
	dimension: FindingsDimension | null;
	value: string | null;
	reason: "too_few_sessions" | "too_few_conversions" | "no_baseline";
}

export interface Evaluation {
	/** The baseline's weeks read. */
	weeks: number;
	tested: Tested[];
	skipped: Skipped[];
	/** The notable, the toplines first, then by q-value and the change's size; all of them, uncapped. */
	notable: Tested[];
}

export interface EvaluateOptions {
	goal: boolean;
	revenue: boolean;
	q?: number;
	min_relative?: number;
	min_sessions?: number;
	min_conversions?: number;
}

/** A cell's sums as its sides: this week, and its baseline's `weeks`. */
function sides(periods: readonly PeriodSums[], weeks: number) {
	const zero = { sessions: 0, conversions: 0, revenue: 0 };
	return {
		now: periods[0] ?? zero,
		base: Array.from({ length: weeks }, (_, i) => periods[i + 1] ?? zero),
	};
}

/**
 * Every candidate of a digest's cells tested, corrected together, and the
 * notable ones ordered: the toplines (sessions, visitors, and with a goal
 * its conversions and rate, with revenue its sum), then each segment's
 * share of the sessions and, with a goal, its conversion rate; `$other` is
 * no segment.
 */
export function evaluate(cells: FindingsCells, options: EvaluateOptions): Evaluation {
	const q = options.q ?? FINDINGS_FDR;
	const minRelative = options.min_relative ?? MIN_RELATIVE_EFFECT;
	const minSessions = options.min_sessions ?? MIN_SESSIONS;
	const minConversions = options.min_conversions ?? MIN_CONVERSIONS;
	const weeks = baselineWeeks(cells.total.map((one) => one.sessions));
	const candidates: Candidate[] = [];
	const skipped: Skipped[] = [];
	if (weeks < MIN_BASELINE_WEEKS) {
		return {
			weeks,
			tested: [],
			skipped: [{ type: "sessions", dimension: null, value: null, reason: "no_baseline" }],
			notable: [],
		};
	}
	const add = (
		type: FindingType,
		metric: Candidate["metric"],
		dimension: FindingsDimension | null,
		value: string | null,
		periods: readonly PeriodSums[],
		visitors?: readonly number[],
	) => {
		const whole = sides(cells.total, weeks);
		const { now, base } = sides(periods, weeks);
		const baseSessions = mean(base.map((one) => one.sessions));
		if (Math.max(now.sessions, baseSessions) < minSessions || !(baseSessions > 0)) {
			skipped.push({ type, dimension, value, reason: "too_few_sessions" });
			return;
		}
		let test: TestResult | null = null;
		if (metric === "sessions") {
			test = countTest(
				now.sessions,
				base.map((one) => one.sessions),
			);
		} else if (metric === "share") {
			test = rateTest(
				{ sessions: whole.now.sessions, conversions: now.sessions },
				whole.base.map((one, i) => ({
					sessions: one.sessions,
					conversions: (base[i] as PeriodSums).sessions,
				})),
			);
		} else if (metric === "visitors" && visitors) {
			test = countTest(visitors[0] ?? 0, visitors.slice(1, weeks + 1));
		} else if (metric === "conversions" || metric === "conversion_rate") {
			const baseConversions = mean(base.map((one) => one.conversions));
			const pooled =
				base.reduce((a, one) => a + one.conversions, 0) /
				Math.max(
					1e-12,
					base.reduce((a, one) => a + one.sessions, 0),
				);
			if (baseConversions < minConversions || pooled * now.sessions < minConversions) {
				skipped.push({ type, dimension, value, reason: "too_few_conversions" });
				return;
			}
			test =
				metric === "conversions"
					? countTest(
							now.conversions,
							base.map((one) => one.conversions),
						)
					: rateTest(now, base);
		} else if (metric === "revenue") {
			test = sumTest(
				now.revenue,
				base.map((one) => one.revenue),
			);
		}
		if (test) candidates.push({ type, metric, dimension, value, test });
		else skipped.push({ type, dimension, value, reason: "no_baseline" });
	};
	add("sessions", "sessions", null, null, cells.total);
	add("visitors", "visitors", null, null, cells.total, cells.visitors);
	if (options.goal) {
		add("conversions", "conversions", null, null, cells.total);
		add("conversion_rate", "conversion_rate", null, null, cells.total);
	}
	if (options.revenue) add("revenue", "revenue", null, null, cells.total);
	for (const dimension of FINDINGS_DIMENSIONS) {
		for (const segment of cells.segments[dimension] ?? []) {
			if (segment.value === OTHER_VALUE) continue;
			add(`${dimension}_share`, "share", dimension, segment.value, segment.periods);
			if (options.goal) {
				add(
					`${dimension}_conversion_rate`,
					"conversion_rate",
					dimension,
					segment.value,
					segment.periods,
				);
			}
		}
	}
	const { discovered, adjusted } = benjaminiHochberg(
		candidates.map((one) => one.test.p),
		q,
	);
	const tested: Tested[] = candidates.map((one, i) => {
		const isDiscovery = discovered[i] === true;
		const relative = one.test.relative;
		return {
			...one,
			q: adjusted[i] as number,
			discovered: isDiscovery,
			notable: isDiscovery && (relative === null || Math.abs(relative) >= minRelative),
		};
	});
	const notable = tested
		.filter((one) => one.notable)
		.sort(
			(a, b) =>
				Number(a.dimension !== null) - Number(b.dimension !== null) ||
				a.q - b.q ||
				Math.abs(b.test.relative ?? Infinity) - Math.abs(a.test.relative ?? Infinity) ||
				(a.type < b.type ? -1 : a.type > b.type ? 1 : 0) ||
				((a.value ?? "") < (b.value ?? "") ? -1 : 1),
		);
	return { weeks, tested, skipped, notable };
}

/**
 * A topline's change split by each dimension: its segments this week
 * against their baseline's mean week. Conversions and the conversion rate
 * split conversions over sessions; revenue, revenue over sessions; sessions
 * alone, each segment's own change.
 */
export function decomposeBy(
	cells: FindingsCells,
	dimension: FindingsDimension,
	metric: "sessions" | "conversions" | "conversion_rate" | "revenue",
	weeks: number,
): Decomposition {
	const amountOf = (one: PeriodSums) =>
		metric === "revenue" ? one.revenue : metric === "sessions" ? 0 : one.conversions;
	const segments = (cells.segments[dimension] ?? []).map((segment) => {
		const { now, base } = sides(segment.periods, weeks);
		return {
			value: segment.value,
			before: {
				sessions: mean(base.map((one) => one.sessions)),
				amount: mean(base.map(amountOf)),
			},
			after: { sessions: now.sessions, amount: amountOf(now) },
		};
	});
	return decompose(segments);
}
