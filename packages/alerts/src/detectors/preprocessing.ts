/**
 * The transforms a detector runs before scoring, as PostHog's
 * (`posthog/tasks/alerts/detectors/preprocessing.py` at `6e7cc9f`), in its
 * order: a trailing moving average (`smooth_n`), then one first-difference
 * pass (`diffs_n`, any non-zero number). Lags (`lags_n`) build columns for
 * PyOD's multivariate models; their first column is the series itself,
 * which is all the detectors here read, so a lag only lengthens the history
 * a check fetches.
 */

import type { PreprocessingConfig } from "../types.ts";

/**
 * A trailing (causal) moving average: each point the mean of it and the
 * `window - 1` before it, the first value repeated to the left. A centred
 * window would change the smoothed value of points already reported as each
 * new one arrives. A series shorter than the window is left as it is.
 *
 * Each mean is the points times `1/window`, added in order from 0, as
 * numpy's `np.convolve` adds them for a window of 11 or fewer
 * (`small_correlate`) on an x86-64 build; an arm64 build fuses each multiply
 * and add, and differs in the last bits. A wider window goes through BLAS's
 * `ddot`, whose order depends on the CPU's kernel: approximate there.
 */
export function movingAverage(data: readonly number[], window: number): number[] {
	if (data.length < window) return [...data];
	const weight = 1 / window;
	const first = data[0] as number;
	const padded = [...Array.from({ length: window - 1 }, () => first), ...data];
	return data.map((_, i) => {
		let sum = 0;
		for (let j = 0; j < window; j++) sum += (padded[i + j] as number) * weight;
		return sum;
	});
}

/** The first difference, with the first value prepended so the length holds: a leading 0. */
export function firstDifference(data: readonly number[]): number[] {
	return data.map((value, i) => value - (data[i === 0 ? 0 : i - 1] as number));
}

/** Smoothing, then differencing, as the config asks. */
export function preprocessData(
	data: readonly number[],
	config: PreprocessingConfig | null | undefined,
): number[] {
	let result = [...data];
	if (config == null) return result;
	const smoothing = config.smooth_n || 0;
	if (smoothing > 0) result = movingAverage(result, smoothing);
	if (config.diffs_n) result = firstDifference(result);
	return result;
}
