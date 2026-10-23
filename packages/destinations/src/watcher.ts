/**
 * How healthy a destination is, kept as PostHog's HogWatcher keeps it
 * (`nodejs/src/cdp/services/monitoring/hog-watcher.service.ts` with the
 * token bucket of `common/redis/redis-token-bucket-v3.lua.ts`, at `6e7cc9f`,
 * MIT): each finished run costs tokens by how long its Hog and its fetches
 * took, each timing on its own curve; the bucket refills; a function whose
 * bucket falls to 80% is degraded, and one that overdraws it is disabled
 * where automatic disabling is on. PostHog's production leaves it off, and
 * so does Plovent: a degraded function still runs, after the healthy ones.
 *
 * Storage is the caller's: a synchronous store of one record per function,
 * a Durable Object's SQLite in production, a map in tests.
 */

import type { Timing } from "./types.ts";

export const WatcherState = {
	healthy: 1,
	degraded: 2,
	disabled: 3,
	// Never moved into or out of by the watcher, only set by hand.
	forcefully_degraded: 11,
	forcefully_disabled: 12,
} as const;
export type WatcherState = (typeof WatcherState)[keyof typeof WatcherState];

const STATE_NAMES = new Map<number, string>(
	Object.entries(WatcherState).map(([name, value]) => [value, name]),
);

/** A state's name, as PostHog's API shows it. */
export function watcherStateName(state: WatcherState): string {
	return STATE_NAMES.get(state) ?? String(state);
}

export function isWatcherState(value: unknown): value is WatcherState {
	return typeof value === "number" && STATE_NAMES.has(value);
}

/** The state that decides a run, a forced one read as what it forces. */
export function effectiveState(state: WatcherState): WatcherState {
	if (state === WatcherState.forcefully_degraded) return WatcherState.degraded;
	if (state === WatcherState.forcefully_disabled) return WatcherState.disabled;
	return state;
}

export interface WatcherConfig {
	hogCostTimingLowerMs: number;
	hogCostTimingUpperMs: number;
	hogCostTiming: number;
	asyncCostTimingLowerMs: number;
	asyncCostTimingUpperMs: number;
	asyncCostTiming: number;
	bucketSize: number;
	/** Tokens a second. */
	refillRate: number;
	/** Seconds an idle bucket is kept. */
	ttl: number;
	automaticallyDisableFunctions: boolean;
	thresholdDegraded: number;
	/** Seconds a changed state is held before the watcher may move it again. */
	stateLockTtl: number;
}

/** PostHog's defaults (`nodejs/src/cdp/config.ts`), production's choice not to disable. */
export const DEFAULT_WATCHER_CONFIG: WatcherConfig = {
	hogCostTimingLowerMs: 50,
	hogCostTimingUpperMs: 550,
	hogCostTiming: 100,
	asyncCostTimingLowerMs: 100,
	asyncCostTimingUpperMs: 5000,
	asyncCostTiming: 20,
	bucketSize: 10_000,
	refillRate: 10,
	ttl: 60 * 60 * 24,
	automaticallyDisableFunctions: false,
	thresholdDegraded: 0.8,
	stateLockTtl: 60,
};

/** One function's record: its bucket (`pool` tokens at `ts`), its state and its lock, in seconds. */
export interface WatcherRecord {
	pool: number | null;
	ts: number | null;
	/** When an idle bucket is dropped, refilling it. */
	expiresAt: number | null;
	state: WatcherState | null;
	lockedUntil: number | null;
}

export interface WatcherStore {
	get(id: string): WatcherRecord | undefined;
	put(id: string, record: WatcherRecord): void;
	/** Every function with a state set. */
	ids(): string[];
}

export interface WatcherFunctionState {
	state: WatcherState;
	tokens: number;
}

export interface StateChange {
	id: string;
	state: WatcherState;
	previousState: WatcherState;
}

type CostCurve = { lowerBound: number; upperBound: number; cost: number };

const EMPTY: WatcherRecord = {
	pool: null,
	ts: null,
	expiresAt: null,
	state: null,
	lockedUntil: null,
};

export class Watcher {
	readonly store: WatcherStore;
	readonly config: WatcherConfig;
	readonly now: () => number;
	private readonly curves: Partial<Record<Timing["kind"], CostCurve>>;

	constructor(
		store: WatcherStore,
		config: WatcherConfig = DEFAULT_WATCHER_CONFIG,
		now: () => number = Date.now,
	) {
		this.store = store;
		this.config = config;
		this.now = now;
		this.curves = {
			hog: {
				lowerBound: config.hogCostTimingLowerMs,
				upperBound: config.hogCostTimingUpperMs,
				cost: config.hogCostTiming,
			},
			async_function: {
				lowerBound: config.asyncCostTimingLowerMs,
				upperBound: config.asyncCostTimingUpperMs,
				cost: config.asyncCostTiming,
			},
		};
		for (const [kind, curve] of Object.entries(this.curves)) {
			if (curve.lowerBound >= curve.upperBound) {
				throw new Error(
					`Lower bound for kind ${kind} of ${curve.lowerBound}ms must be lower than upper bound of ${curve.upperBound}ms. This is a configuration error.`,
				);
			}
		}
	}

	private seconds(): number {
		return Math.round(this.now() / 1000);
	}

	private record(id: string, now: number): WatcherRecord {
		const record = this.store.get(id) ?? EMPTY;
		// An idle bucket expired, as its Redis key would.
		const expired = record.expiresAt !== null && now >= record.expiresAt;
		const locked = record.lockedUntil !== null && now < record.lockedUntil;
		return {
			...record,
			...(expired ? { pool: null, ts: null, expiresAt: null } : {}),
			lockedUntil: locked ? record.lockedUntil : null,
		};
	}

	/** A run's cost: each timing on its kind's curve, rounded, then summed. */
	cost(timings: readonly Timing[]): number {
		let cost = 0;
		for (const timing of timings) {
			const curve = this.curves[timing.kind];
			if (curve) cost += this.curveCost(curve, timing.duration_ms);
		}
		return cost;
	}

	private curveCost(curve: CostCurve, durationMs: number): number {
		const ratio =
			Math.max(durationMs - curve.lowerBound, 0) / (curve.upperBound - curve.lowerBound);
		return Math.round(curve.cost * ratio);
	}

	/** The state a bucket's tokens call for. */
	calculateNewState(tokens: number): WatcherState {
		const rating = tokens / this.config.bucketSize;
		if (rating < 0 && this.config.automaticallyDisableFunctions) return WatcherState.disabled;
		if (rating <= this.config.thresholdDegraded) return WatcherState.degraded;
		return WatcherState.healthy;
	}

	/** Each function's state as stored, its bucket refilled to now and capped (`getPersistedStates`). */
	persistedStates(ids: readonly string[]): Record<string, WatcherFunctionState> {
		const now = this.seconds();
		const states: Record<string, WatcherFunctionState> = {};
		for (const id of new Set(ids)) {
			const record = this.record(id, now);
			let tokens: number;
			if (record.pool === null) {
				tokens = this.config.bucketSize;
			} else {
				const elapsed = record.ts !== null ? Math.max(now - record.ts, 0) : 0;
				tokens = Math.min(record.pool + elapsed * this.config.refillRate, this.config.bucketSize);
			}
			states[id] = { state: record.state ?? WatcherState.healthy, tokens };
		}
		return states;
	}

	persistedState(id: string): WatcherFunctionState {
		return this.persistedStates([id])[id] as WatcherFunctionState;
	}

	/** As `persistedStates`, a forced state read as what it forces. */
	effectiveStates(ids: readonly string[]): Record<string, WatcherFunctionState> {
		return Object.fromEntries(
			Object.entries(this.persistedStates(ids)).map(([id, state]) => [
				id,
				{ state: effectiveState(state.state), tokens: state.tokens },
			]),
		);
	}

	/** Every function a state was ever set for (`getAllFunctionStates`). */
	allStates(): Record<string, WatcherFunctionState> {
		return this.persistedStates(this.store.ids());
	}

	clearLock(id: string): void {
		const record = this.store.get(id);
		if (record) this.store.put(id, { ...record, lockedUntil: null });
	}

	/**
	 * Sets states, holding each for the lock's length (`doStageChanges`); with
	 * `reset`, the bucket is set to match: full, at the degraded line, or empty.
	 */
	setStates(changes: readonly (readonly [string, WatcherState])[], reset = false): StateChange[] {
		const now = this.seconds();
		const changed: StateChange[] = [];
		for (const [id, state] of changes) {
			const record = this.record(id, now);
			const previousState = record.state ?? WatcherState.healthy;
			const next: WatcherRecord = { ...record, state, lockedUntil: now + this.config.stateLockTtl };
			if (reset) {
				next.pool =
					state === WatcherState.healthy
						? this.config.bucketSize
						: state === WatcherState.degraded
							? this.config.bucketSize * this.config.thresholdDegraded
							: 0;
				next.ts = now;
				// HSET leaves a key's expiry as it was; a new key has none until spent from.
			}
			this.store.put(id, next);
			if (previousState !== state) changed.push({ id, state, previousState });
		}
		return changed;
	}

	/**
	 * Runs observed (`observeResults`): each function's finished runs' costs
	 * summed and spent, its state moved where the bucket now says, unless the
	 * state is locked, disabled or forced.
	 */
	observeResults(
		results: readonly { functionId: string; finished: boolean; timings: readonly Timing[] }[],
	): StateChange[] {
		const costs = new Map<string, number>();
		for (const result of results) {
			const cost = result.finished ? this.cost(result.timings) : 0;
			costs.set(result.functionId, (costs.get(result.functionId) ?? 0) + cost);
		}
		return this.applyCosts(costs);
	}

	/** One summed Hog duration a function (`observeAggregatedResults`). */
	observeAggregatedResults(
		observations: readonly { functionId: string; totalDurationMs: number }[],
	): StateChange[] {
		const curve = this.curves.hog as CostCurve;
		const costs = new Map<string, number>();
		for (const { functionId, totalDurationMs } of observations) {
			costs.set(functionId, (costs.get(functionId) ?? 0) + this.curveCost(curve, totalDurationMs));
		}
		return this.applyCosts(costs);
	}

	private applyCosts(costs: Map<string, number>): StateChange[] {
		const now = this.seconds();
		const changes: [string, WatcherState][] = [];
		for (const [id, cost] of costs) {
			const record = this.record(id, now);
			const tokens = this.spend(id, record, cost, now);
			const currentState = record.state ?? WatcherState.healthy;
			const newState = this.calculateNewState(tokens);
			if (currentState === newState) continue;
			// Recently changed; or disabled, which only a person undoes; or forced.
			if (record.lockedUntil !== null) continue;
			if (
				currentState === WatcherState.disabled ||
				currentState >= WatcherState.forcefully_degraded
			)
				continue;
			changes.push([id, newState]);
		}
		return changes.length > 0 ? this.setStates(changes) : [];
	}

	/**
	 * Spends from the bucket as the V3 script does, returning the tokens left,
	 * or -1 where the cost overdrew it. The credit refilled since it was last
	 * spent from is uncapped, so a call after a long quiet spell may spend
	 * more than the bucket holds; what is stored is capped. An overdraw drains
	 * the whole tokens and keeps the fraction.
	 */
	private spend(id: string, record: WatcherRecord, cost: number, now: number): number {
		const { bucketSize, refillRate, ttl } = this.config;
		const created = record.ts === null;
		let before: number;
		if (created) {
			before = bucketSize;
		} else {
			const elapsed = Math.max(now - (record.ts as number), 0);
			before = (record.pool ?? bucketSize) + elapsed * refillRate;
		}
		let tokens: number;
		let pool: number;
		if (before - cost >= 0) {
			tokens = before - cost;
			pool = Math.min(tokens, bucketSize);
		} else {
			tokens = -1;
			pool = Math.min(before - Math.floor(Math.max(0, before)), bucketSize);
		}
		const ts = !created && now < (record.ts as number) ? (record.ts as number) : now;
		// The expiry is set at twice the TTL on creation, and refreshed once under half the TTL is left.
		const expiresAt =
			created || record.expiresAt === null || record.expiresAt - now < ttl / 2
				? now + ttl * 2
				: record.expiresAt;
		this.store.put(id, { ...(this.store.get(id) ?? EMPTY), pool, ts, expiresAt });
		return tokens;
	}
}

/** A map-backed store, for tests and for a process that keeps its own. */
export class MemoryWatcherStore implements WatcherStore {
	readonly records = new Map<string, WatcherRecord>();

	get(id: string): WatcherRecord | undefined {
		return this.records.get(id);
	}

	put(id: string, record: WatcherRecord): void {
		this.records.set(id, { ...record });
	}

	ids(): string[] {
		return [...this.records].filter(([, record]) => record.state !== null).map(([id]) => id);
	}
}
