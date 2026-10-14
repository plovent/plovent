/**
 * The numpy, SciPy and scikit-learn routines PostHog's detectors call,
 * computed as those libraries compute them at the versions PostHog pins at
 * `6e7cc9f` (numpy 2.3.5, SciPy 1.16.3, scikit-learn 1.7.2), so the same
 * window gives the same double: numpy's pairwise summation and what is built
 * on it (`mean`; `std`, the population one), its median and its linear
 * percentile; SciPy's `erf`, the Cephes one; `nan_to_num`; `clip`; and
 * `MinMaxScaler`'s fit and transform.
 */

/** numpy's unrolled block: below it a sum is eight running accumulators; above it, halved. */
const PW_BLOCKSIZE = 128;

const at = (values: readonly number[], index: number) => values[index] as number;

/**
 * numpy's pairwise summation (`DOUBLE_pairwise_sum`, `loops_utils.h.src`),
 * which `np.add.reduce` runs over a float64 array, and so `np.sum`,
 * `np.mean` and `np.std`: the order of the additions is what makes the
 * result numpy's to the last bit.
 */
function pairwiseSum(values: readonly number[], start: number, n: number): number {
	if (n < 8) {
		// From -0, so a sum of -0s stays -0.
		let sum = -0;
		for (let i = 0; i < n; i++) sum += at(values, start + i);
		return sum;
	}
	if (n <= PW_BLOCKSIZE) {
		const r = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => at(values, start + k));
		let i = 8;
		for (; i < n - (n % 8); i += 8) {
			for (let k = 0; k < 8; k++) r[k] = (r[k] as number) + at(values, start + i + k);
		}
		const [r0, r1, r2, r3, r4, r5, r6, r7] = r as [
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
		];
		let sum = r0 + r1 + (r2 + r3) + (r4 + r5 + (r6 + r7));
		for (; i < n; i++) sum += at(values, start + i);
		return sum;
	}
	// Halve, keeping the first half a multiple of the unroll.
	let half = Math.floor(n / 2);
	half -= half % 8;
	return pairwiseSum(values, start, half) + pairwiseSum(values, start + half, n - half);
}

/** `np.sum` of a float64 array. */
export const npSum = (values: readonly number[]): number => pairwiseSum(values, 0, values.length);

/** `np.mean`: the pairwise sum over the count. */
export const npMean = (values: readonly number[]): number => npSum(values) / values.length;

/** `np.std` with numpy's default `ddof=0`: the square root of the mean squared deviation, each sum pairwise. */
export function npStd(values: readonly number[]): number {
	const mean = npMean(values);
	const squares = values.map((value) => (value - mean) * (value - mean));
	return Math.sqrt(npSum(squares) / values.length);
}

const ascending = (values: readonly number[]) => [...values].sort((a, b) => a - b);

/** `np.median` (and `np.nanmedian` with no NaN): the middle value, or the mean of the middle two. */
export function npMedian(values: readonly number[]): number {
	const sorted = ascending(values);
	const half = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return at(sorted, half);
	return npMean([at(sorted, half - 1), at(sorted, half)]);
}

/**
 * `np.percentile(values, q)` by numpy's default `linear` method: the point
 * `(n - 1) × q / 100` of the sorted values, between its neighbours as
 * numpy's `_lerp` interpolates (from the nearer end).
 */
export function npPercentile(values: readonly number[], q: number): number {
	const sorted = ascending(values);
	const n = sorted.length;
	const virtual = (n - 1) * (q / 100);
	let previous = Math.floor(virtual);
	let next = previous + 1;
	if (virtual >= n - 1) [previous, next] = [-1, -1];
	if (virtual < 0) [previous, next] = [0, 0];
	const gamma = virtual - previous;
	const below = at(sorted, previous < 0 ? n + previous : previous);
	const above = at(sorted, next < 0 ? n + next : next);
	const diff = above - below;
	return gamma >= 0.5 ? above - diff * (1 - gamma) : below + diff * gamma;
}

/** `np.clip(value, low, high)`: numpy's comparisons, so a NaN stays NaN. */
export function npClip(value: number, low: number, high: number): number {
	const raised = Number.isNaN(value) || value > low ? value : low;
	return Number.isNaN(raised) || raised < high ? raised : high;
}

/** `np.nan_to_num`: NaN to 0, an infinity to the largest double of its sign. */
export function nanToNum(value: number): number {
	if (Number.isNaN(value)) return 0;
	if (value === Infinity) return Number.MAX_VALUE;
	if (value === -Infinity) return -Number.MAX_VALUE;
	return value;
}

/**
 * scikit-learn's `MinMaxScaler` fitted on `train` and applied to `value`,
 * then clipped to [0, 1], as PyOD's `predict_proba` turns a score into a
 * probability by its default `linear` method: `value × scale + min`, a
 * range under ten machine epsilons scaling by 1.
 */
export function minMaxProbability(value: number, train: readonly number[]): number {
	let low = Infinity;
	let high = -Infinity;
	for (const score of train) {
		if (score < low) low = score;
		if (score > high) high = score;
	}
	const range = high - low;
	const scale = 1 / (range < 10 * Number.EPSILON ? 1 : range);
	const min = 0 - low * scale;
	return npClip(value * scale + min, 0, 1);
}

// SciPy's `erf` for a double is the Cephes one (`xsf/cephes/ndtr.h`): a
// rational approximation below 1, `1 - erfc` above, its polynomials
// evaluated a multiply and an add at a time, as an x86-64 build evaluates
// them (an arm64 build fuses the two, and differs in the last bits). Cephes
// writes its coefficients to 21 digits; each here is the shortest text of
// the very double C parses that to.
const ERF_T = [
	9.604973739870516, 90.02601972038427, 2232.005345946843, 7003.325141128051, 55592.30130103949,
];
const ERF_U = [
	33.56171416475031, 521.3579497801527, 4594.323829709801, 22629.000061389095, 49267.39426086359,
];
const ERFC_P = [
	2.461969814735305e-10, 0.5641895648310689, 7.463210564422699, 48.63719709856814,
	196.5208329560771, 526.4451949954773, 934.5285271719576, 1027.5518868951572, 557.5353353693994,
];
const ERFC_Q = [
	13.228195115474499, 86.70721408859897, 354.9377788878199, 975.7085017432055, 1823.9091668790973,
	2246.3376081871097, 1656.6630919416134, 557.5353408177277,
];
const ERFC_R = [
	0.5641895835477551, 1.275366707599781, 5.019050422511805, 6.160210979930536, 7.4097426995044895,
	2.9788666537210022,
];
const ERFC_S = [
	2.2605286322011726, 9.396035249380015, 12.048953980809666, 17.08144507475659, 9.608968090632859,
	3.369076451000815,
];
/** log(DBL_MAX): past it, `exp(-x²)` underflows. */
const MAXLOG = 709.782712893384;

/** Cephes' `polevl`: a polynomial of degree `n`, coefficients highest first. */
function polevl(x: number, coefficients: readonly number[], n: number): number {
	let sum = at(coefficients, 0);
	for (let i = 1; i <= n; i++) sum = sum * x + at(coefficients, i);
	return sum;
}

/** Cephes' `p1evl`: the same with a leading coefficient of 1, left out. */
function p1evl(x: number, coefficients: readonly number[], n: number): number {
	let sum = x + at(coefficients, 0);
	for (let i = 1; i < n; i++) sum = sum * x + at(coefficients, i);
	return sum;
}

function erfc(a: number): number {
	if (Number.isNaN(a)) return NaN;
	const x = Math.abs(a);
	if (x < 1) return 1 - erf(a);
	const z = -a * a;
	if (z < -MAXLOG) return a < 0 ? 2 : 0;
	// `Math.exp` is V8's, not the C library's SciPy calls: they can differ in
	// the last bit, so a probability through here is SciPy's to within one ulp.
	const e = Math.exp(z);
	const p = x < 8 ? polevl(x, ERFC_P, 8) : polevl(x, ERFC_R, 5);
	const q = x < 8 ? p1evl(x, ERFC_Q, 8) : p1evl(x, ERFC_S, 6);
	let y = (e * p) / q;
	if (a < 0) y = 2 - y;
	if (y !== 0) return y;
	return a < 0 ? 2 : 0;
}

/** `scipy.special.erf`. */
export function erf(x: number): number {
	if (Number.isNaN(x)) return NaN;
	if (x < 0) return -erf(-x);
	if (Math.abs(x) > 1) return 1 - erfc(x);
	const z = x * x;
	return (x * polevl(z, ERF_T, 4)) / p1evl(z, ERF_U, 5);
}
