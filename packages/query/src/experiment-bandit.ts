/**
 * A bandit's results read honestly (API.md §5.59; internal-plan E1): its
 * split moves with each weights version, and where the base rate moves
 * too (a weekend, a campaign), a variant's pooled mean is a mixture of the
 * times it was given more people in, so pooled means are biased, and
 * intervals made of them cover less than they say. Each one exposed is in
 * the version their id was split by (`bandit-epochs.ts`); within a version
 * the split was fixed and random, so each version is a stratum of its own,
 * and a variant's estimate is its means by version, each weighted by the
 * version's share of everyone exposed: what it would have done with
 * everyone who came over the run, as the control's is.
 *
 * - **Its variance** is the arm's within-version variance, pooled over the
 *   versions, times Σ ωₑ² / nₑ: a stratum of two is not a variance of its
 *   own. A ratio's by the delta method, of its two sides' stratified means.
 * - **CUPED**, where the rows carry its covariate: θ pooled over both sides'
 *   within-version moments, each version's mean adjusted by its own
 *   covariate mean less the version's.
 * - **A comparison** with the control reads only the versions both had
 *   someone in, weighted over those: a variant retired, or cut, is compared
 *   over the versions it was live in.
 * - **The statistics** are the experiment's own tests (`experiment-stats.ts`),
 *   Bayesian or frequentist, sequential or not, of a statistic with the
 *   stratified mean and its variance, so every setting reads as it does
 *   elsewhere.
 */

import {
	aggregateAcrossBreakdowns,
	type CookielessReading,
	drawnSums,
	type ExperimentAnswer,
	type MetricKind,
	type StatsSettings,
	type VariantResult,
} from "./experiment-results.ts";
import {
	bayesianTest,
	DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	frequentistTest,
	type SampleMean,
	StatisticError,
} from "./experiment-stats.ts";
import { type BrokenDownSums, isMatchedKey, matchedKey, type VariantSums } from "./experiments.ts";

/** A row of sums of one arm in one weights version. */
export interface EpochRow {
	key: string;
	epoch: number;
	sums: VariantSums;
}

/** One arm's moments in one version, as draws. */
interface Cell {
	n: number;
	y: number;
	yy: number;
	z: number;
	zz: number;
	yz: number;
	x: number;
	xx: number;
	xy: number;
}

const EMPTY: Cell = { n: 0, y: 0, yy: 0, z: 0, zz: 0, yz: 0, x: 0, xx: 0, xy: 0 };

/** Whether a metric is a ratio of two sums: a ratio, and retention as the statistics read it. */
const isRatio = (metric: MetricKind) => metric.kind === "ratio" || metric.kind === "retention";

/** Whether each one's value is 0 or 1: a funnel's, a mean's past its threshold. */
const isBinary = (metric: MetricKind) =>
	metric.kind === "funnel" || (metric.kind === "mean" && metric.threshold === true);

/** A row's moments, as draws (`drawnSums`): a conversion its own square. */
function cellOf(metric: MetricKind, given: VariantSums): Cell {
	const sums = drawnSums(given);
	const binary = isBinary(metric);
	return {
		n: sums.number_of_samples,
		y: sums.sum,
		yy: binary ? sums.sum : sums.sum_squares,
		z: sums.denominator_sum ?? 0,
		zz: sums.denominator_sum_squares ?? 0,
		yz: sums.numerator_denominator_sum_product ?? 0,
		x: sums.covariate_sum ?? 0,
		xx: sums.covariate_sum_squares ?? 0,
		xy: sums.covariate_sum_product ?? 0,
	};
}

const add = (a: Cell, b: Cell): Cell => ({
	n: a.n + b.n,
	y: a.y + b.y,
	yy: a.yy + b.yy,
	z: a.z + b.z,
	zz: a.zz + b.zz,
	yz: a.yz + b.yz,
	x: a.x + b.x,
	xx: a.xx + b.xx,
	xy: a.xy + b.xy,
});

/** An arm's cells by version, its rows of a version added. */
function cellsOf(metric: MetricKind, rows: readonly EpochRow[]): Map<number, Cell> {
	const cells = new Map<number, Cell>();
	for (const row of rows) {
		cells.set(row.epoch, add(cells.get(row.epoch) ?? EMPTY, cellOf(metric, row.sums)));
	}
	return cells;
}

/** A within-version co-moment, summed over versions: Σ (Sab − Sa·Sb / n). */
function within(cells: Iterable<Cell>, pick: (c: Cell) => [number, number, number]): number {
	let total = 0;
	for (const cell of cells) {
		if (!(cell.n > 0)) continue;
		const [ab, a, b] = pick(cell);
		total += ab - (a * b) / cell.n;
	}
	return total;
}

/** An arm's stratified mean and the variance of that mean. */
export interface Stratified {
	mean: number;
	/** The variance of `mean`, not of a unit. */
	variance: number;
	/** Its draws in the versions read. */
	n: number;
}

/**
 * Each side's stratified estimate over the versions both have someone in,
 * each version weighted by its share of everyone exposed in it (`all`, every
 * arm's rows); null where they share none.
 */
export function stratifiedPair(
	metric: MetricKind,
	control: readonly EpochRow[],
	treatment: readonly EpochRow[],
	all: readonly EpochRow[],
): { control: Stratified; treatment: Stratified; strata: number } | null {
	const c = cellsOf(metric, control);
	const t = cellsOf(metric, treatment);
	const everyone = new Map<number, number>();
	for (const row of all) {
		everyone.set(row.epoch, (everyone.get(row.epoch) ?? 0) + drawnSums(row.sums).number_of_samples);
	}
	const shared = [...c.keys()].filter(
		(epoch) => (c.get(epoch)?.n ?? 0) > 0 && (t.get(epoch)?.n ?? 0) > 0,
	);
	if (shared.length === 0) return null;
	const total = shared.reduce((sum, epoch) => sum + (everyone.get(epoch) ?? 0), 0);
	if (!(total > 0)) return null;
	const omega = new Map(shared.map((epoch) => [epoch, (everyone.get(epoch) ?? 0) / total]));
	const cuped =
		metric.cuped === true &&
		!isRatio(metric) &&
		[...c.values(), ...t.values()].some((one) => one.x !== 0 || one.xx !== 0);
	// θ pooled over both sides' within-version moments, as PostHog's pools the two groups'.
	let theta = 0;
	if (cuped) {
		const cells = shared.flatMap((epoch) => [c.get(epoch) as Cell, t.get(epoch) as Cell]);
		const sxy = within(cells, (one) => [one.xy, one.x, one.y]);
		const sxx = within(cells, (one) => [one.xx, one.x, one.x]);
		theta = sxx > 1e-12 ? sxy / sxx : 0;
	}
	const side = (cells: Map<number, Cell>): Stratified => {
		const used = shared.map((epoch) => cells.get(epoch) as Cell);
		const n = used.reduce((sum, one) => sum + one.n, 0);
		const df = Math.max(1, n - used.length);
		const k = shared.reduce((sum, epoch) => {
			const w = omega.get(epoch) as number;
			return sum + (w * w) / (cells.get(epoch) as Cell).n;
		}, 0);
		const yy = within(used, (one) => [one.yy, one.y, one.y]);
		if (isRatio(metric)) {
			let ybar = 0;
			let zbar = 0;
			for (const epoch of shared) {
				const cell = cells.get(epoch) as Cell;
				const w = omega.get(epoch) as number;
				ybar += (w * cell.y) / cell.n;
				zbar += (w * cell.z) / cell.n;
			}
			const mean = ybar / zbar;
			const sy = yy / df;
			const sz = within(used, (one) => [one.zz, one.z, one.z]) / df;
			const syz = within(used, (one) => [one.yz, one.y, one.z]) / df;
			const variance = (k * (sy - 2 * mean * syz + mean * mean * sz)) / (zbar * zbar);
			return { mean, variance: Math.max(0, variance), n };
		}
		let mean = 0;
		for (const epoch of shared) {
			const cell = cells.get(epoch) as Cell;
			const w = omega.get(epoch) as number;
			let own = cell.y / cell.n;
			if (cuped) {
				const other = (cell === c.get(epoch) ? t.get(epoch) : c.get(epoch)) as Cell;
				const xbar = (cell.x + other.x) / (cell.n + other.n);
				own -= theta * (cell.x / cell.n - xbar);
			}
			mean += w * own;
		}
		let residual = yy;
		if (cuped) {
			const xy = within(used, (one) => [one.xy, one.x, one.y]);
			const xx = within(used, (one) => [one.xx, one.x, one.x]);
			residual = yy - 2 * theta * xy + theta * theta * xx;
		}
		return { mean, variance: Math.max(0, (k * residual) / df), n };
	};
	return { control: side(c), treatment: side(t), strata: shared.length };
}

/**
 * A stratified estimate as the tests read a mean: `n` draws whose mean is
 * its mean and whose standard error is its own, so the experiment's tests,
 * every setting of theirs, read it unchanged.
 */
export function asSampleMean(estimate: Stratified): SampleMean {
	const n = Math.max(2, estimate.n);
	const unit = estimate.variance * n;
	return {
		kind: "mean",
		n,
		sum: estimate.mean * n,
		sum_squares: (n - 1) * unit + n * estimate.mean ** 2,
	};
}

/** A variant's comparison with the control, stratified: as `experimentResults` says one. */
export interface StratifiedComparison {
	/** Bayesian: P(the variant beats the control). Frequentist: the p-value. */
	value: number;
	interval: [number, number];
	significant: boolean;
	control_mean: number;
	variant_mean: number;
	/** The versions it was read over. */
	strata: number;
}

/**
 * The variant against the control over the versions both were live in, by
 * the experiment's own test; null where they share no version or the test
 * cannot be made.
 */
export function stratifiedComparison(
	metric: MetricKind,
	settings: StatsSettings,
	control: readonly EpochRow[],
	treatment: readonly EpochRow[],
	all: readonly EpochRow[],
): StratifiedComparison | null {
	const pair = stratifiedPair(metric, control, treatment, all);
	if (!pair) return null;
	const t = asSampleMean(pair.treatment);
	const c = asSampleMean(pair.control);
	try {
		if (settings.method === "bayesian") {
			const result = bayesianTest(t, c, {
				ci_level: settings.ci_level,
				inverse: false,
				difference_type: settings.difference_type,
				prior: { mean: 0, variance: 1, proper: false },
			});
			return {
				value: result.chance_to_win,
				interval: result.credible_interval,
				significant: result.is_decisive,
				control_mean: pair.control.mean,
				variant_mean: pair.treatment.mean,
				strata: pair.strata,
			};
		}
		const result = frequentistTest(t, c, {
			alpha: settings.alpha,
			difference_type: settings.difference_type,
			sequential: settings.sequential,
			tuning_parameter: settings.tuning_parameter,
		});
		return {
			value: result.p_value,
			interval: result.confidence_interval,
			significant: result.is_significant,
			control_mean: pair.control.mean,
			variant_mean: pair.treatment.mean,
			strata: pair.strata,
		};
	} catch (error) {
		if (error instanceof StatisticError) return null;
		throw error;
	}
}

/**
 * Each arm's mean by the version its people were split in, weighted by each
 * version's share of everyone exposed (every arm's), over the versions it
 * had someone in; and its mean pooled, as a fixed split's would be read: the
 * two side by side, the second biased wherever the split and the base rate
 * both moved. Null where an arm had no one.
 */
export function armEstimates(
	metric: MetricKind,
	rows: readonly EpochRow[],
	keys: readonly string[],
	/** The control, where each arm is read against it over its own lifetime too (an optimizer's, E2). */
	control?: string,
): ArmEstimate[] {
	const controlRows = control === undefined ? [] : rows.filter((row) => row.key === control);
	return keys.map((key) => {
		const own = rows.filter((row) => row.key === key);
		const cells = cellsOf(metric, own);
		const pooled = [...cells.values()].reduce(add, EMPTY);
		const units = own.reduce((sum, row) => sum + row.sums.number_of_samples, 0);
		const pair = stratifiedPair(metric, own, own, rows);
		const ratio = isRatio(metric);
		// Its lifetime against the control: the versions both had someone in, never an arm gone.
		const versus =
			control !== undefined && key !== control
				? stratifiedPair(metric, controlRows, own, rows)
				: null;
		return {
			key,
			units,
			draws: pooled.n,
			stratified: pair ? pair.treatment.mean : null,
			variance: pair ? pair.treatment.variance : null,
			pooled: pooled.n > 0 ? (ratio ? pooled.y / pooled.z : pooled.y / pooled.n) : null,
			...(control === undefined
				? {}
				: {
						vs_control: versus
							? {
									control: versus.control.mean,
									arm: versus.treatment.mean,
									variance: versus.control.variance + versus.treatment.variance,
									strata: versus.strata,
								}
							: null,
					}),
		};
	});
}

/**
 * A graduated arm's confirmatory read (E2): the versions from the one it
 * graduated with, people split after it was chosen, against the control,
 * by the always-valid sequential test at 5% whatever the experiment's
 * settings, so it may be read at every update. `above` or `below` the
 * control where its interval excludes none, else `pending`.
 */
export interface Confirmation {
	/** The index of the version it starts with. */
	from_epoch: number;
	strata: number;
	n: number;
	p_value: number | null;
	interval: [number, number] | null;
	status: "above" | "below" | "pending";
}

/** The confirmatory read of an arm from the version `from` on; null with no one in it yet. */
export function confirmationOf(
	metric: MetricKind,
	rows: readonly EpochRow[],
	control: string,
	key: string,
	from: number,
	differenceType: StatsSettings["difference_type"],
): Confirmation | null {
	const after = rows.filter((row) => row.epoch >= from);
	const compared = stratifiedComparison(
		metric,
		{
			method: "frequentist",
			ci_level: 0.95,
			alpha: 0.05,
			difference_type: differenceType,
			sequential: true,
			tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
		},
		after.filter((row) => row.key === control),
		after.filter((row) => row.key === key),
		after,
	);
	if (!compared) return null;
	const interval = intervalOf(compared.interval);
	const n = after
		.filter((row) => row.key === key || row.key === control)
		.reduce((sum, row) => sum + drawnSums(row.sums).number_of_samples, 0);
	return {
		from_epoch: from,
		strata: compared.strata,
		n,
		p_value: finite(compared.value),
		interval,
		status:
			interval && compared.significant
				? interval[0] > 0
					? "above"
					: interval[1] < 0
						? "below"
						: "pending"
				: "pending",
	};
}

/**
 * What a bandit's test arms together did against its fixed control: in each
 * version every test arm's people as one, as that version's split served
 * them, stratified as an arm is. Where the project runs a global holdout,
 * total value is its lift's (§5.55), never this: said so, nothing read.
 */
export type TotalValue =
	| {
			source: "fixed_control";
			control_mean: number;
			mean: number;
			/** Bayesian: P(beats the control). Frequentist: the p-value. */
			value: number | null;
			interval: [number, number] | null;
			significant: boolean;
	  }
	| { source: "global_holdout"; detail: string };

const TOGETHER = "(arms together)";

/** A bandit's arms together against its fixed control; null where they share no version. */
export function totalAgainstControl(
	metric: MetricKind,
	settings: StatsSettings,
	rows: readonly EpochRow[],
	control: string,
): TotalValue | null {
	const together = rows
		.filter((row) => row.key !== control)
		.map((row) => ({ ...row, key: TOGETHER }));
	const compared = stratifiedComparison(
		metric,
		settings,
		rows.filter((row) => row.key === control),
		together,
		rows,
	);
	if (!compared) return null;
	return {
		source: "fixed_control",
		control_mean: compared.control_mean,
		mean: compared.variant_mean,
		value: finite(compared.value),
		interval: intervalOf(compared.interval),
		significant: compared.significant,
	};
}

/** An arm's estimates: its mean stratified by version and its variance, beside its pooled mean. */
export interface ArmEstimate {
	key: string;
	/** Its exposed, the people they stand for. */
	units: number;
	/** Its exposed as draws (`drawnSums`). */
	draws: number;
	stratified: number | null;
	/** The variance of `stratified`. */
	variance: number | null;
	pooled: number | null;
	/**
	 * Against the control over the versions both had someone in, where asked
	 * (an optimizer's update reads it, E2): both means and the variance of
	 * their difference; null for an arm sharing none.
	 */
	vs_control?: {
		control: number;
		arm: number;
		variance: number;
		strata: number;
		/**
		 * In an answer (`banditAnswer`): the difference read by the always-valid
		 * sequential test at 5%, valid whenever it is read, an arm dropped on its
		 * data among them, where the experiment's own fixed test is not.
		 */
		p_value?: number | null;
		interval?: [number, number] | null;
		status?: Confirmation["status"];
	} | null;
	/** A graduated arm's confirmatory read (E2). */
	confirmation?: Confirmation | null;
}

/** Rows each version of whose variant, breakdown and segment are added into one: what a fixed split's answer reads. */
export function withoutEpochs(rows: readonly BrokenDownSums[]): BrokenDownSums[] {
	const groups = new Map<string, BrokenDownSums[]>();
	for (const row of rows) {
		const id = JSON.stringify([row.breakdown, row.segment ?? null, row.sums.key]);
		groups.set(id, [...(groups.get(id) ?? []), row]);
	}
	return [...groups.values()].map((list) => {
		const { epoch: _epoch, ...first } = list[0] as BrokenDownSums;
		return { ...first, sums: aggregateAcrossBreakdowns(list)[0] as VariantSums };
	});
}

/** What a bandit's answer says of how it was read (API.md §5.59). */
export interface BanditReading {
	estimate: "epoch_stratified";
	note: string;
	/** The versions anyone was exposed in. */
	epochs: number;
	arms: ArmEstimate[];
	/** Its test arms together against its fixed control, or where total value is read instead (E2). */
	total?: TotalValue | null;
}

/** The note a bandit's answer and verdict carry. */
export const BANDIT_NOTE =
	"bandit: effect sizes approximate. Each variant is read by version, its means weighted by each version's share of everyone exposed, against the control, whose share never moved.";

/**
 * A bandit's answer (API.md §5.59): the fixed split's answer of its rows
 * with every version added (`withoutEpochs`), each test variant's
 * statistics then made again of its means by version against the
 * baseline's (`stratifiedComparison`), its sums left pooled, and a `bandit`
 * block with each arm's estimates beside its pooled mean. The rows read are
 * the verdict's: a cookieless segment's only where it counts them. A
 * variant compared over matched windows (a cut one) is compared over its
 * matched rows by version. Breakdowns' results stay pooled.
 */
export function banditAnswer(
	answer: ExperimentAnswer,
	metric: MetricKind,
	rows: readonly BrokenDownSums[],
	keys: readonly string[],
	settings: StatsSettings,
	cookieless?: CookielessReading,
	matched: readonly string[] = [],
	/**
	 * An optimizer's (E2): the version each graduated arm's confirmatory read
	 * starts with, by key; and whether the project runs a global holdout, whose
	 * lift is total value then.
	 */
	more: { graduated?: Readonly<Record<string, number>>; holdout?: boolean } = {},
): ExperimentAnswer & { bandit: BanditReading } {
	const counted =
		cookieless === undefined || (cookieless.mode === "visit_days" && cookieless.counted)
			? rows
			: rows.filter((row) => row.segment !== "cookieless");
	const epochRows: EpochRow[] = counted.map((row) => ({
		key: row.sums.key,
		epoch: row.epoch ?? 0,
		sums: row.sums,
	}));
	const main = epochRows.filter((row) => !isMatchedKey(row.key));
	const baselineKey = answer.baseline.key;
	const of = (key: string) => epochRows.filter((row) => row.key === key);
	const variant_results = answer.variant_results.map((result): VariantResult => {
		if (result.validation_failures.length > 0) return result;
		const pairMatched = matched.includes(result.key);
		const control = pairMatched ? of(matchedKey(result.key, "baseline")) : of(baselineKey);
		const treatment = pairMatched ? of(matchedKey(result.key, "variant")) : of(result.key);
		const compared = stratifiedComparison(metric, settings, control, treatment, main);
		const interval = compared && intervalOf(compared.interval);
		const delta = interval ? (interval[0] + interval[1]) / 2 : null;
		if (result.method === "bayesian") {
			return {
				...result,
				chance_to_win: compared ? finite(compared.value) : null,
				credible_interval: interval ?? null,
				significant: compared ? compared.significant : null,
				delta,
			};
		}
		return {
			...result,
			p_value: compared ? finite(compared.value) : null,
			confidence_interval: interval ?? null,
			significant: compared ? compared.significant : null,
			delta,
		};
	});
	const epochs = new Set(
		main.filter((row) => row.sums.number_of_samples > 0).map((row) => row.epoch),
	);
	return {
		...answer,
		variant_results,
		bandit: {
			estimate: "epoch_stratified",
			note: BANDIT_NOTE,
			epochs: epochs.size,
			arms: armEstimates(metric, main, keys, baselineKey).map((arm) => {
				// Its lifetime against the control, always valid: an optimizer drops arms on their data.
				const lifetime = arm.vs_control
					? confirmationOf(metric, main, baselineKey, arm.key, 0, settings.difference_type)
					: null;
				const read = arm.vs_control
					? {
							...arm,
							vs_control: {
								...arm.vs_control,
								p_value: lifetime?.p_value ?? null,
								interval: lifetime?.interval ?? null,
								status: lifetime?.status ?? "pending",
							},
						}
					: arm;
				const from = more.graduated?.[arm.key];
				return from === undefined
					? read
					: {
							...read,
							confirmation: confirmationOf(
								metric,
								main,
								baselineKey,
								arm.key,
								from,
								settings.difference_type,
							),
						};
			}),
			total: more.holdout
				? {
						source: "global_holdout",
						detail:
							"The project runs a global holdout: total value is its lift (`GET /v0/global_holdout/lift`), the held cohort against everyone else, never this run's arms against its own control.",
					}
				: totalAgainstControl(metric, settings, main, baselineKey),
		},
	};
}

const finite = (value: number) => (Number.isFinite(value) ? value : null);

function intervalOf(interval: [number, number]): [number, number] | null {
	const [low, high] = interval;
	return Number.isFinite(low) && Number.isFinite(high) ? [low, high] : null;
}
