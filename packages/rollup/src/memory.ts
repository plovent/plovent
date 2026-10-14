/** A cursor in memory, for tests and for a one-off backfill from a script. */

import type { RollupCursor } from "./job.ts";
import {
	blocks,
	type Coverage,
	coverageOf,
	type Mend,
	type Mismatch,
	type ReconcileState,
	type ReconcileStore,
	UNREADABLE,
} from "./reconcile.ts";

export class MemoryCursor implements RollupCursor {
	private at: number;
	/** Every advance, in order, so a test can check the watermark only moved on. */
	readonly advances: number[] = [];

	constructor(from = 0) {
		this.at = from;
	}

	async read(): Promise<number> {
		return this.at;
	}

	async advance(to: number): Promise<void> {
		this.at = to;
		this.advances.push(to);
	}
}

/** Reconciliation's findings in memory, with `RollupDO`'s semantics. */
export class MemoryReconcileStore implements ReconcileStore {
	state: ReconcileState | null = null;
	mismatches: Mismatch[] = [];
	readonly mended = new Map<number, Mend>();

	async reconciliation(): Promise<ReconcileState | null> {
		return this.state;
	}

	async recordReconciliation(
		range: { from: number; to: number },
		mismatches: Mismatch[],
		now: number,
	): Promise<ReconcileState> {
		this.mismatches = this.mismatches
			.filter((m) => m.arrived < range.from || m.arrived >= range.to)
			.concat(mismatches);
		this.state = {
			since: this.state?.since ?? range.from,
			horizon: Math.max(this.state?.horizon ?? range.to, range.to),
			checked_at: now,
		};
		return this.state;
	}

	async mismatchedHours(): Promise<number[]> {
		return [
			...new Set(this.mismatches.filter((m) => m.day !== UNREADABLE).map((m) => m.arrived)),
		].sort((a, b) => a - b);
	}

	async mends(): Promise<Mend[]> {
		return [...this.mended.values()].sort((a, b) => a.hour - b.hour);
	}

	async recordMend(hour: number, now: number): Promise<void> {
		const before = this.mended.get(hour);
		this.mended.set(hour, { hour, mended_at: now, attempts: (before?.attempts ?? 0) + 1 });
	}

	async forgetMend(hour: number): Promise<void> {
		this.mended.delete(hour);
	}

	async covers(
		arrived: { from: number; to: number },
		days: { from: number; to: number },
	): Promise<Coverage> {
		const blocking = this.mismatches
			.filter((m) => m.arrived >= arrived.from && m.arrived < arrived.to && blocks(m, days))
			.sort((a, b) => a.arrived - b.arrived);
		return coverageOf(this.state, arrived, {
			count: new Set(blocking.map((m) => m.arrived)).size,
			first: blocking[0] ?? null,
		});
	}

	async rewindReconciliation(from: number): Promise<void> {
		if (!this.state || from <= this.state.since) {
			this.state = null;
			this.mismatches = [];
			this.mended.clear();
			return;
		}
		this.state = { ...this.state, horizon: Math.min(this.state.horizon, from) };
		this.mismatches = this.mismatches.filter((m) => m.arrived < from);
		for (const hour of this.mended.keys()) if (hour >= from) this.mended.delete(hour);
	}
}
