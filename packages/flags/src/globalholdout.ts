/**
 * The project's global holdout (API.md §5.55, internal-plan C2): a share of
 * its people held from every experiment and every ship of a round, and an
 * equal measurement cohort beside them, so what the round shipped is read
 * whole, as cumulative lift, against people who were shown none of it.
 *
 * - **Its cohorts** are drawn by the bucket of each distinct id: the first
 *   eight hex digits of the MD5 of `<round's salt>.<distinct id>`, as an
 *   integer, modulo 10,000, so `size` percent is `size × 100` buckets. The
 *   held cohort is the buckets below that, the measurement cohort the as
 *   many after: equal by construction, and drawn from the rest. MD5 because
 *   Basin SQL documents `md5`, so the report reads each person into the
 *   cohort evaluation put them in (`@plovent/query`'s `holdoutBucketSql`).
 *   Salted apart from every rule, so a cohort is independent of every split.
 * - **Who is in neither:** a cookieless visitor, whose daily id cannot be
 *   held for a round, and a bot, both evaluated as they are without it.
 * - **What holding does:** an experiment rule that would split a held person
 *   gives them its control instead (`global_holdout`, no exposure) — every
 *   experiment, a slot's, a web experiment's, one ended unshipped that still
 *   splits — and so does an experiment shipped in the round, whose winner
 *   held people are not shown until the round ends: its control is theirs.
 *   One shipped before the round started is everyone's (`released`).
 *   Releases and rollouts that are no experiment, and changes deployed
 *   without a flag, reach both cohorts: they are not in the lift.
 * - **Rounds** last `rotate_days` (90 by default): at the end of one its
 *   held people are released and the next round is drawn with a new salt,
 *   by the clock, nothing written; rotating early, a new size, or turning it
 *   off ends the round there and keeps it in `rounds`, so its report stays
 *   readable.
 */

import {
	baselineKeyOf,
	isLaunched,
	isStopped,
	ruleOf,
	type StoredExperiment,
} from "./experiments.ts";
import type { StoredFlag } from "./store.ts";
import type { GlobalHoldoutOf } from "./types.ts";

export type { GlobalHoldoutOf };
export { HOLDOUT_BUCKETS, holdoutBucket, holdoutCohort, sizeBuckets } from "./holdoutbucket.ts";

/** Where the project's settings keep it. */
export const GLOBAL_HOLDOUT_SETTING = "global_holdout";

/** The size a holdout is made at unless told: GrowthBook's 5%, with as many again measured. */
export const DEFAULT_HOLDOUT_SIZE = 5;

/** The least and most a holdout may hold, in percent: 20% is the largest Coframe's cases cite. */
export const MIN_HOLDOUT_SIZE = 0.5;
export const MAX_HOLDOUT_SIZE = 20;

/** Days a round lasts unless told: a quarter, as GrowthBook and Statsig run theirs. */
export const DEFAULT_ROTATE_DAYS = 90;
export const MIN_ROTATE_DAYS = 14;
export const MAX_ROTATE_DAYS = 365;

const DAY_MS = 86_400_000;

/** Why a round ended: its time ran out, a person rotated it early, its size changed, or it was turned off. */
export type RoundEnd = "rotation" | "rotated" | "resized" | "off";

/** A round of the holdout: its own salt and size, and when it ran. */
export interface HoldoutRound {
	number: number;
	salt: string;
	/** Percent held, and as many measured. */
	size: number;
	started_at: number;
	/** When its time runs out. */
	ends_at: number;
	/** When it ended; null for the round now running. */
	ended_at: number | null;
	ended_by: RoundEnd | null;
}

/** What the project's settings keep (`global_holdout`). */
export interface GlobalHoldoutSettings {
	enabled: boolean;
	/** Percent held out, `MIN_HOLDOUT_SIZE` to `MAX_HOLDOUT_SIZE`, to 0.01. */
	size: number;
	rotate_days: number;
	/** What every round's salt is drawn from: round `n`'s is `<seed>:<n>`. */
	seed: string;
	/** The round that started at `started_at`; each `rotate_days` after starts the next. */
	round: number;
	started_at: number;
	/**
	 * The shared metrics (`experiment_saved_metrics`) its lift is read on, by
	 * id: the project's primary conversion, and its revenue. Null for none.
	 */
	metrics: { conversion: number | null; revenue: number | null };
	/** The rounds ended early or by a change, earliest first; those ended by the clock are worked out. */
	rounds: HoldoutRound[];
	created_at: number;
	created_by: string;
	updated_at: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const finite = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

const idOr = (value: unknown): number | null =>
	typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;

/** A round's salt: its seed and number. */
export const roundSalt = (seed: string, round: number) => `${seed}:${round}`;

/** What the settings keep, read strictly; null where the project has never made one. */
export function globalHoldoutSettingsOf(stored: unknown): GlobalHoldoutSettings | null {
	if (!isObject(stored)) return null;
	const seed = typeof stored.seed === "string" && stored.seed !== "" ? stored.seed : null;
	const started = finite(stored.started_at);
	const size = finite(stored.size);
	if (seed === null || started === null || size === null) return null;
	const metrics = isObject(stored.metrics) ? stored.metrics : {};
	const rounds = Array.isArray(stored.rounds)
		? stored.rounds.filter(isObject).flatMap((one): HoldoutRound[] => {
				const number = finite(one.number);
				const at = finite(one.started_at);
				const ends = finite(one.ends_at);
				const width = finite(one.size);
				if (number === null || at === null || ends === null || width === null) return [];
				if (typeof one.salt !== "string") return [];
				const ended = finite(one.ended_at);
				const by = one.ended_by;
				return [
					{
						number,
						salt: one.salt,
						size: width,
						started_at: at,
						ends_at: ends,
						ended_at: ended,
						ended_by:
							by === "rotation" || by === "rotated" || by === "resized" || by === "off" ? by : null,
					},
				];
			})
		: [];
	const days = finite(stored.rotate_days);
	return {
		enabled: stored.enabled === true,
		size,
		rotate_days: days === null ? DEFAULT_ROTATE_DAYS : days,
		seed,
		round: finite(stored.round) ?? 1,
		started_at: started,
		metrics: { conversion: idOr(metrics.conversion), revenue: idOr(metrics.revenue) },
		rounds,
		created_at: finite(stored.created_at) ?? started,
		created_by: typeof stored.created_by === "string" ? stored.created_by : "admin",
		updated_at: finite(stored.updated_at) ?? started,
	};
}

/**
 * Every round there has been, earliest first, the one running now last:
 * those kept, and those the clock ended since `started_at`. The running
 * one's `ended_at` is null; none runs while it is off.
 */
export function roundsOf(settings: GlobalHoldoutSettings, now: number): HoldoutRound[] {
	const width = settings.rotate_days * DAY_MS;
	const rounds = [...settings.rounds];
	if (!settings.enabled) return rounds;
	const elapsed = Math.max(0, Math.floor((now - settings.started_at) / width));
	for (let k = 0; k <= elapsed; k++) {
		const number = settings.round + k;
		const started = settings.started_at + k * width;
		const current = k === elapsed;
		rounds.push({
			number,
			salt: roundSalt(settings.seed, number),
			size: settings.size,
			started_at: started,
			ends_at: started + width,
			ended_at: current ? null : started + width,
			ended_by: current ? null : "rotation",
		});
	}
	return rounds;
}

/** The round running now; null while it is off. */
export function currentRound(
	settings: GlobalHoldoutSettings | null,
	now: number,
): HoldoutRound | null {
	if (!settings?.enabled) return null;
	const rounds = roundsOf(settings, now);
	const last = rounds[rounds.length - 1];
	return last && last.ended_at === null ? last : null;
}

/**
 * When an experiment's variant was shipped to everyone its rule reaches:
 * its soak's start, or, shipped before soaks were kept, its end where its
 * rule gives one variant all of it. Null for one not shipped.
 */
export function shippedAt(
	experiment: StoredExperiment,
	flag: StoredFlag | undefined,
): number | null {
	if (experiment.soak) return experiment.soak.started_at;
	if (!isStopped(experiment) || experiment.end_date === null) return null;
	const rule = ruleOf(experiment, flag);
	if (!rule) return null;
	const whole = rule.variants.filter((variant) => variant.weight === 100);
	return whole.length === 1 ? experiment.end_date : null;
}

/**
 * What evaluation reads of the holdout now: its round's salt and size, the
 * experiments released to held people and each held one's control; absent
 * while it is off.
 */
export function globalHoldoutFor(
	settings: GlobalHoldoutSettings | null,
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
	now: number,
): GlobalHoldoutOf | undefined {
	const round = currentRound(settings, now);
	if (!round) return undefined;
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const released: number[] = [];
	const controls: Record<string, string> = {};
	for (const experiment of experiments) {
		if (experiment.deleted || experiment.external) continue;
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		const rule = ruleOf(experiment, flag);
		if (!rule) continue;
		const shipped = shippedAt(experiment, flag);
		if (shipped !== null && shipped < round.started_at) {
			released.push(rule.experiment_id);
			continue;
		}
		controls[String(rule.experiment_id)] = baselineKeyOf(
			experiment.baseline,
			rule.variants.map((variant) => variant.key),
		);
	}
	return {
		round: round.number,
		salt: round.salt,
		size: round.size,
		...(released.length > 0 ? { released: released.sort((a, b) => a - b) } : {}),
		...(Object.keys(controls).length > 0 ? { controls } : {}),
	};
}

/**
 * What the holdout holds of a flag (API.md §5.54): where an experiment on it
 * shipped in the round now running, its held people are shown that
 * experiment's control until the round ends, so its code keeps the held path
 * until then. Null where it holds nothing of it.
 */
export function holdoutHoldOf(
	settings: GlobalHoldoutSettings | null,
	flag: StoredFlag,
	experiments: readonly StoredExperiment[],
	now: number,
): { round: number; until: number; experiment_id: number; control: string; size: number } | null {
	const round = currentRound(settings, now);
	if (!round) return null;
	for (const experiment of experiments) {
		if (experiment.deleted || experiment.external || experiment.feature_flag_id !== flag.id)
			continue;
		if (!isLaunched(experiment)) continue;
		const rule = ruleOf(experiment, flag);
		const shipped = shippedAt(experiment, flag);
		if (!rule || shipped === null || shipped < round.started_at) continue;
		return {
			round: round.number,
			until: round.ends_at,
			experiment_id: experiment.id,
			control: baselineKeyOf(
				experiment.baseline,
				rule.variants.map((variant) => variant.key),
			),
			size: round.size,
		};
	}
	return null;
}

/** What a change asks of the holdout. */
export interface HoldoutChange {
	enabled?: boolean;
	size?: number;
	rotate_days?: number;
	metrics?: { conversion?: number | null; revenue?: number | null };
	/** End the round now and draw the next. */
	rotate?: boolean;
}

/** A round ended now, kept with why. */
function ended(round: HoldoutRound, now: number, by: RoundEnd): HoldoutRound {
	return { ...round, ended_at: now, ended_by: by };
}

/**
 * The holdout after a change. `seed` is a new random seed, used where a
 * round starts afresh: made, turned on again, rotated or resized. A change
 * of who is held (on, off, size, rotation) ends the running round where it
 * is and keeps it, so its report stays readable; a change of its metrics or
 * of how long rounds last moves no one. The rounds the clock ended are
 * written down as they are kept, so the next round's number follows them.
 */
export function changedHoldout(
	previous: GlobalHoldoutSettings | null,
	change: HoldoutChange,
	now: number,
	seed: string,
	by: string,
): GlobalHoldoutSettings {
	if (previous === null) {
		return {
			enabled: change.enabled ?? true,
			size: change.size ?? DEFAULT_HOLDOUT_SIZE,
			rotate_days: change.rotate_days ?? DEFAULT_ROTATE_DAYS,
			seed,
			round: 1,
			started_at: now,
			metrics: {
				conversion: change.metrics?.conversion ?? null,
				revenue: change.metrics?.revenue ?? null,
			},
			rounds: [],
			created_at: now,
			created_by: by,
			updated_at: now,
		};
	}
	const metrics = {
		conversion:
			change.metrics?.conversion === undefined
				? previous.metrics.conversion
				: change.metrics.conversion,
		revenue:
			change.metrics?.revenue === undefined ? previous.metrics.revenue : change.metrics.revenue,
	};
	const all = roundsOf(previous, now);
	const running = all[all.length - 1]?.ended_at === null ? (all.at(-1) as HoldoutRound) : null;
	const past = running ? all.slice(0, -1) : all;
	const enabled = change.enabled ?? previous.enabled;
	const size = change.size ?? previous.size;
	const next = (all.at(-1)?.number ?? previous.round - 1) + 1;
	const kept = { ...previous, metrics, rotate_days: change.rotate_days ?? previous.rotate_days };
	if (!enabled) {
		return {
			...kept,
			enabled: false,
			size,
			round: next,
			rounds: running ? [...past, ended(running, now, "off")] : past,
			updated_at: now,
		};
	}
	const why: RoundEnd | null = !running
		? null
		: change.rotate
			? "rotated"
			: size !== running.size
				? "resized"
				: null;
	if (running && why === null) {
		// Who is held stays as it is: the running round keeps its start, number and salt.
		return {
			...kept,
			size,
			round: running.number,
			started_at: running.started_at,
			rounds: past,
			updated_at: now,
		};
	}
	return {
		...kept,
		enabled: true,
		size,
		seed,
		round: next,
		started_at: now,
		rounds: running && why ? [...past, ended(running, now, why)] : past,
		updated_at: now,
	};
}
