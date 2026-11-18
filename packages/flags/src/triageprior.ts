/**
 * A variant triage's prior for a bandit (API.md §5.57, D2 of the internal
 * plan, read by E1's bandit and E2's optimizer): the pure arithmetic
 * alone, kept apart from `varianttriage.ts` so the bandit can take it
 * without reaching the triage's store, experiments and slots, which import
 * the bandit in turn. `varianttriage.ts` re-exports all of it.
 */

/** The most pseudo-observations a triage is worth to a bandit's prior. */
export const TRIAGE_PRIOR_MOST = 10;

/** A prior a triage gives a variant, before the control's rate is known: its lift on it, and its weight. */
export interface TriagePrior {
	lift: number;
	n: number;
}

/** A Beta prior's pseudo-counts, to add to a binary arm's own. */
export interface BetaPrior {
	alpha: number;
	beta: number;
}

/** A Normal prior's mean and weight, in pseudo-observations, for a continuous arm. */
export interface MeanPrior {
	mean: number;
	n: number;
}

/**
 * A triage's prior for a bandit (E1), at the control's rate or mean: for a
 * binary metric pseudo-counts `{alpha, beta}` summing to at most
 * `TRIAGE_PRIOR_MOST`, for a continuous one `{mean, n}`. Null where the
 * triage gives none (can't tell, the predictor off, no triage): the
 * bandit's own prior stands. Takes a prediction, a ranking's result, or
 * the prior itself.
 */
export function priorFromTriage(
	triage: { prior: TriagePrior | null } | TriagePrior | null | undefined,
	baseline: { rate: number },
): BetaPrior | null;
export function priorFromTriage(
	triage: { prior: TriagePrior | null } | TriagePrior | null | undefined,
	baseline: { mean: number },
): MeanPrior | null;
export function priorFromTriage(
	triage: { prior: TriagePrior | null } | TriagePrior | null | undefined,
	baseline: { rate: number } | { mean: number },
): BetaPrior | MeanPrior | null {
	const prior = triage && "prior" in triage ? triage.prior : (triage ?? null);
	if (!prior || !Number.isFinite(prior.n) || prior.n <= 0) return null;
	const n = Math.min(TRIAGE_PRIOR_MOST, prior.n);
	const lift = Math.max(-0.5, Math.min(0.5, prior.lift));
	if ("rate" in baseline) {
		if (!Number.isFinite(baseline.rate)) return null;
		const p = Math.min(1 - 1e-6, Math.max(1e-6, baseline.rate * (1 + lift)));
		return { alpha: p * n, beta: (1 - p) * n };
	}
	if (!Number.isFinite(baseline.mean)) return null;
	return { mean: baseline.mean * (1 + lift), n };
}
