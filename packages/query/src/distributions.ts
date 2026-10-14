/**
 * The distributions experiments' statistics read (`experiment-stats.ts`), to
 * double precision: the normal's CDF and quantile, Student's t's CDF and
 * quantile at any positive, fractional degrees of freedom, and the
 * chi-square's upper tail. PostHog's statistics call SciPy's `norm`,
 * `stats.t` and `chi2` for these; the tests hold these to SciPy's values.
 *
 * Each is the textbook construction: the regularized incomplete gamma and
 * beta functions by their series and continued fractions (Lentz's method),
 * the log-gamma function by Stirling's series, and a quantile by Newton's
 * steps from an approximation, kept inside a bracket.
 */

const EPSILON = Number.EPSILON;
const TINY = 1e-300;
const MAX_ITERATIONS = 100_000;
const LOG_SQRT_2PI = 0.5 * Math.log(2 * Math.PI);

/** Stirling's series' terms past `(x − ½)·ln x − x + ½·ln 2π`: B₂ₖ / (2k(2k − 1)·x²ᵏ⁻¹). */
const STIRLING = [
	1 / 12,
	-1 / 360,
	1 / 1260,
	-1 / 1680,
	1 / 1188,
	-691 / 360360,
	1 / 156,
	-3617 / 122400,
];

/** Where Stirling's series is used as is: its truncation error is below 1e-17 from here. */
const STIRLING_FROM = 10;

/** The series' correction at `x`, `STIRLING_FROM` or more. */
function stirlingCorrection(x: number): number {
	const inverse = 1 / x;
	const square = inverse * inverse;
	let sum = 0;
	let power = inverse;
	for (const coefficient of STIRLING) {
		sum += coefficient * power;
		power *= square;
	}
	return sum;
}

/** ln Γ(x), for x > 0. */
export function logGamma(x: number): number {
	if (!(x > 0)) throw new RangeError("logGamma takes a positive number");
	if (x >= STIRLING_FROM) {
		return (x - 0.5) * Math.log(x) - x + LOG_SQRT_2PI + stirlingCorrection(x);
	}
	// Γ(x) = Γ(x + n) / (x (x + 1) … (x + n − 1)).
	let product = 1;
	let shifted = x;
	while (shifted < STIRLING_FROM) {
		product *= shifted;
		shifted += 1;
	}
	return logGamma(shifted) - Math.log(product);
}

/**
 * ln Γ(a) − ln Γ(a + b), for a large beside b without the cancellation of
 * subtracting two large logarithms: Stirling's series for both, taken apart.
 */
function logGammaDelta(a: number, b: number): number {
	if (a >= STIRLING_FROM) {
		return (
			-(a - 0.5) * Math.log1p(b / a) -
			b * Math.log(a + b) +
			b +
			stirlingCorrection(a) -
			stirlingCorrection(a + b)
		);
	}
	return logGamma(a) - logGamma(a + b);
}

/** ln B(a, b) = ln Γ(a) + ln Γ(b) − ln Γ(a + b), for a, b > 0. */
export function logBeta(a: number, b: number): number {
	const small = Math.min(a, b);
	const large = Math.max(a, b);
	return logGamma(small) + logGammaDelta(large, small);
}

/** The lower regularized incomplete gamma function's series: P(a, x) for x < a + 1. */
function gammaSeries(a: number, x: number): number {
	let term = 1 / a;
	let sum = term;
	for (let n = 1; n < MAX_ITERATIONS; n++) {
		term *= x / (a + n);
		sum += term;
		if (Math.abs(term) < Math.abs(sum) * EPSILON) break;
	}
	return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
}

/** The upper regularized incomplete gamma function's continued fraction: Q(a, x) for x ≥ a + 1. */
function gammaFraction(a: number, x: number): number {
	let b = x + 1 - a;
	let c = 1 / TINY;
	let d = 1 / b;
	let h = d;
	for (let i = 1; i < MAX_ITERATIONS; i++) {
		const an = -i * (i - a);
		b += 2;
		d = an * d + b;
		if (Math.abs(d) < TINY) d = TINY;
		c = b + an / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		const delta = d * c;
		h *= delta;
		if (Math.abs(delta - 1) < EPSILON) break;
	}
	return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
}

/** Q(a, x) = Γ(a, x) / Γ(a): the upper regularized incomplete gamma function. */
export function upperGamma(a: number, x: number): number {
	if (!(a > 0) || x < 0) throw new RangeError("upperGamma takes a > 0 and x ≥ 0");
	if (x === 0) return 1;
	if (x === Number.POSITIVE_INFINITY) return 0;
	return x < a + 1 ? 1 - gammaSeries(a, x) : gammaFraction(a, x);
}

/** erfc(x) = 1 − erf(x) = Q(½, x²) for x ≥ 0. */
export function erfc(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	return x >= 0 ? upperGamma(0.5, x * x) : 2 - upperGamma(0.5, x * x);
}

/** Φ(x): the standard normal's CDF, as SciPy's `ndtr`. */
export function normalCdf(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	return 0.5 * erfc(-x / Math.SQRT2);
}

/** φ(x): the standard normal's density. */
function normalPdf(x: number): number {
	return Math.exp(-0.5 * x * x - LOG_SQRT_2PI);
}

/**
 * Φ⁻¹(p), as SciPy's `ndtri`: the upper half by symmetry, as it takes it, so
 * a probability near 1 is read as its small complement. Abramowitz and
 * Stegun's 26.2.23 to start, within 4.5e-4, then Halley's steps on Φ.
 */
export function normalQuantile(p: number): number {
	if (Number.isNaN(p) || p < 0 || p > 1) return Number.NaN;
	if (p === 0) return Number.NEGATIVE_INFINITY;
	if (p === 1) return Number.POSITIVE_INFINITY;
	if (p > 0.5) return -normalQuantile(1 - p);
	if (p === 0.5) return 0;
	const t = Math.sqrt(-2 * Math.log(p));
	let x = -(
		t -
		(2.515517 + 0.802853 * t + 0.010328 * t * t) /
			(1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t)
	);
	for (let i = 0; i < 8; i++) {
		const error = normalCdf(x) - p;
		const step = error / normalPdf(x);
		const next = x - step / (1 + (x * step) / 2);
		if (Math.abs(next - x) <= 1e-16 * Math.max(1, Math.abs(x))) {
			x = next;
			break;
		}
		x = next;
	}
	return x;
}

/** The incomplete beta function's continued fraction, by Lentz's method. */
function betaFraction(a: number, b: number, x: number): number {
	const qab = a + b;
	const qap = a + 1;
	const qam = a - 1;
	let c = 1;
	let d = 1 - (qab * x) / qap;
	if (Math.abs(d) < TINY) d = TINY;
	d = 1 / d;
	let h = d;
	for (let m = 1; m < MAX_ITERATIONS; m++) {
		const m2 = 2 * m;
		let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < TINY) d = TINY;
		c = 1 + aa / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		h *= d * c;
		aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < TINY) d = TINY;
		c = 1 + aa / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		const delta = d * c;
		h *= delta;
		if (Math.abs(delta - 1) < EPSILON) break;
	}
	return h;
}

/** I_x(a, b) from its fraction, with y = 1 − x given as precisely as it is known. */
function betaDirect(x: number, y: number, a: number, b: number): number {
	const logX = x > 0.5 ? Math.log1p(-y) : Math.log(x);
	const logY = y > 0.5 ? Math.log1p(-x) : Math.log(y);
	return (Math.exp(a * logX + b * logY - logBeta(a, b)) * betaFraction(a, b, x)) / a;
}

/**
 * I_x(a, b) for a ≥ 15, b ≤ 1 and x above 0.71, by DiDonato and Morris's
 * asymptotic expansion (`BGRAT`, ACM TOMS 708): where x is near 1 and a is
 * large, the continued fraction's terms cancel, and lose a digit an order
 * of a. Far from 1 the expansion's own terms grow, and the fraction holds.
 */
function betaLargeA(x: number, y: number, a: number, b: number): number {
	const bm1 = b - 1;
	const nu = a + 0.5 * bm1;
	const lnx = y > 0.375 ? Math.log(x) : Math.log1p(-y);
	const z = -nu * lnx;
	// r = e^(−z) z^b / Γ(b); u = r Γ(a + b) / (Γ(a) nu^b).
	const r = Math.exp(b * Math.log(z) - logGamma(b) + a * lnx + 0.5 * bm1 * lnx);
	// I_x is about r / z: below the least double where r is.
	if (r === 0) return 0;
	const u = r * Math.exp(-(logGammaDelta(a, b) + b * Math.log(nu)));
	const q = upperGamma(b, z);
	const v = 0.25 / (nu * nu);
	const t2 = 0.25 * lnx * lnx;
	const c: number[] = [];
	const d: number[] = [];
	let j = q / r;
	let sum = j;
	let t = 1;
	let cn = 1;
	let n2 = 0;
	for (let n = 1; n <= 30; n++) {
		const bp2n = b + n2;
		j = (bp2n * (bp2n + 1) * j + (z + bp2n + 1) * t) * v;
		n2 += 2;
		t *= t2;
		cn /= n2 * (n2 + 1);
		c[n] = cn;
		let s = 0;
		let coefficient = b - n;
		for (let i = 1; i < n; i++) {
			s += coefficient * (c[i] as number) * (d[n - i] as number);
			coefficient += b;
		}
		d[n] = bm1 * cn + s / n;
		const dj = (d[n] as number) * j;
		sum += dj;
		if (Math.abs(dj) <= EPSILON * sum) break;
	}
	return u * sum;
}

/**
 * I_x(a, b), the regularized incomplete beta function, with `y` = 1 − x
 * passed as computed where it is known better than `1 - x`: near 1, x loses
 * the digits y keeps.
 */
export function regularizedBeta(x: number, y: number, a: number, b: number): number {
	if (!(a > 0) || !(b > 0)) throw new RangeError("regularizedBeta takes a, b > 0");
	if (x <= 0) return 0;
	if (y <= 0) return 1;
	if (x < (a + 1) / (a + b + 2)) {
		// TOMS 708's choice: the expansion where x is near 1, the fraction below.
		return a >= 15 && b <= 1 && y < 0.29 ? betaLargeA(x, y, a, b) : betaDirect(x, y, a, b);
	}
	return 1 - betaDirect(y, x, b, a);
}

/** P(T > |t|) for Student's t with `df` degrees of freedom: half the two-sided tail. */
function studentTTail(t: number, df: number): number {
	const t2 = t * t;
	const x = df / (df + t2);
	const y = t2 / (df + t2);
	return 0.5 * regularizedBeta(x, y, df / 2, 0.5);
}

/** Student's t's CDF at `t`, for `df` > 0 degrees of freedom, as SciPy's `stdtr`. */
export function studentTCdf(t: number, df: number): number {
	if (!(df > 0)) throw new RangeError("studentTCdf takes positive degrees of freedom");
	if (Number.isNaN(t)) return Number.NaN;
	if (t === Number.POSITIVE_INFINITY) return 1;
	if (t === Number.NEGATIVE_INFINITY) return 0;
	const tail = studentTTail(t, df);
	return t > 0 ? 1 - tail : tail;
}

/** Student's t's density. */
function studentTPdf(t: number, df: number): number {
	return Math.exp(
		-logGammaDelta(df / 2, 0.5) -
			0.5 * Math.log(df * Math.PI) -
			((df + 1) / 2) * Math.log1p((t * t) / df),
	);
}

/**
 * Student's t's quantile, as SciPy's `stdtri`: the upper half by symmetry,
 * from the normal's quantile with the Cornish–Fisher terms, then Newton's
 * steps on the tail, kept in a bracket.
 */
export function studentTQuantile(p: number, df: number): number {
	if (!(df > 0)) throw new RangeError("studentTQuantile takes positive degrees of freedom");
	if (Number.isNaN(p) || p < 0 || p > 1) return Number.NaN;
	if (p === 0) return Number.NEGATIVE_INFINITY;
	if (p === 1) return Number.POSITIVE_INFINITY;
	if (p === 0.5) return 0;
	if (p < 0.5) return -studentTQuantile(1 - p, df);
	// The upper tail q = 1 − p, found at t > 0.
	const q = 1 - p;
	const z = normalQuantile(p);
	let t = z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df);
	if (!(t > 0) || !Number.isFinite(t)) t = z;
	// A bracket: the tail falls as t grows.
	let low = 0;
	let high = Math.max(t, 1);
	while (studentTTail(high, df) > q) {
		low = high;
		high *= 2;
		if (high > 1e300) return Number.POSITIVE_INFINITY;
	}
	if (t <= low || t >= high) t = (low + high) / 2;
	for (let i = 0; i < 200; i++) {
		const error = studentTTail(t, df) - q;
		if (error > 0) low = t;
		else high = t;
		let next = t + error / studentTPdf(t, df);
		if (!(next > low && next < high)) next = (low + high) / 2;
		if (Math.abs(next - t) <= 1e-16 * Math.max(1, Math.abs(t))) return next;
		t = next;
	}
	return t;
}

/** The chi-square distribution's upper tail at `x`, with `k` degrees of freedom: SciPy's `chi2.sf`. */
export function chiSquareSf(x: number, k: number): number {
	if (!(k > 0)) throw new RangeError("chiSquareSf takes positive degrees of freedom");
	if (x <= 0) return 1;
	return upperGamma(k / 2, x / 2);
}
