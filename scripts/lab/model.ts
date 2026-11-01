/**
 * A lab run's report, from its summary (`packages/lab/src/summary.ts`), what
 * the table holds of it (`sql.ts`) and what it cost (`cost.ts`): every
 * cell's figures side by side, and each arm's worst across scenarios. Pure,
 * so a run's report rebuilds from its saved inputs.
 */

import { emptyHistogram, merge, quantiles } from "../../packages/lab/src/histogram.ts";
import {
	type Cell,
	type Histogram,
	QUEUE_LIMIT_MS,
	type Quantiles,
	type Summary,
} from "../../packages/lab/src/summary.ts";
import { perMillion } from "./cost.ts";
import { cellName, GAPS, numberOf } from "./sql.ts";

/** What the table holds of a cell. */
export interface Stored {
	rows: number;
	events: number;
	/** Rows past the first of each event. */
	copies: number;
	/**
	 * Events that should be in the table and aren't, for certain: past every
	 * event a restart cut off (`orphanedEvents`), which may never have gone.
	 */
	losses: number;
	/** And at most: if every orphaned event went. */
	lossesUpTo: number;
	/** What the table should hold: `expectedEvents` where the generator says, else every event made, less abandoned. */
	expected: number;
	/** Whether `expected` is the generator's own count of events that should become rows. */
	expectedByGenerator: boolean;
}

export interface Order {
	checked: number;
	byArrival: number;
	byTimestamp: number;
}

export interface Landed {
	/** The column measured to: the sink's arrival where the schema has one, else ingest's. */
	column: string;
	n: number;
	p50: number | null;
	p95: number | null;
	mean: number | null;
	max: number | null;
}

export interface CellReport {
	arm: string;
	scenario: string;
	visitors: number;
	requests: number;
	eventsSent: number;
	distinctEvents: number;
	abandoned: number;
	/** Client latency over every send, and by kind. */
	client: Quantiles;
	clientByKind: Record<string, Quantiles>;
	/** The target's own split (`Server-Timing`). */
	server: Record<string, Quantiles>;
	statuses: Record<string, number>;
	/** Answers other than 200 or a WebSocket ok. */
	failed: number;
	errors: { kind: string; count: number; sample: string }[];
	/** How long its sends waited for one of the generator's connections: the generator's own load. */
	queue: Quantiles | null;
	/** Requests the scenario sent again on purpose, by kind (`resend-1m`, `resend-5m`…). */
	resendsSent: Record<string, number>;
	/** Copies stored by how long after their event's first arrival they came (`GAPS`), or null where unread. */
	copiesByGap: number[] | null;
	stored: Stored | null;
	order: Order | null;
	landed: Landed | null;
	/** Cost at list price, split from the run's resources; null where cost wasn't collected. */
	cost: { usd: number; perMillionEvents: number | null; lines: Record<string, number> } | null;
}

export interface ArmWorst {
	arm: string;
	/** Each figure's worst value across scenarios, and the scenario it was in. */
	clientP95: Worst;
	ingestP95: Worst;
	copies: Worst;
	losses: Worst;
	outOfOrder: Worst;
	landedP95: Worst;
	failed: Worst;
	/** The load generator's own wait for a connection, at p95: high, and the arm's latencies there are loose. */
	generatorWaitP95: Worst;
	/** Over every scenario. */
	perMillionEvents: number | null;
}

export interface Worst {
	value: number | null;
	scenario: string | null;
}

export interface Report {
	run: string;
	target: string;
	startedAt: string;
	finishedAt: string | null;
	arms: string[];
	scenarios: string[];
	stages: Summary["stages"];
	/** The load generator's own health: a saturated generator set some of the latencies itself. */
	generator: { queueP95Ms: number | null; saturated: boolean } | null;
	/**
	 * Each scenario's generator wait for a connection, at p95 over its arms:
	 * past `QUEUE_LIMIT_MS` (`loose`), its absolute latencies are partly the
	 * generator's. Its arms shared each load object, so they compare fairly.
	 */
	waits: { scenario: string; p95: number | null; loose: boolean }[];
	/** What the generator says a reader must know first. */
	warnings: string[];
	cells: CellReport[];
	worst: ArmWorst[];
	/** Cost no cell could be charged with: a resource none of its arms' cells used. */
	unsplitUsd: number | null;
	notes: string[];
}

/** A summary as read from disk: its version checked, its shape trusted. */
export function readSummary(text: string): Summary {
	const summary = JSON.parse(text) as Summary;
	if (summary.version !== 1)
		throw new Error(`summary version ${String(summary.version)}: this reads version 1`);
	if (!Array.isArray(summary.cells)) throw new Error("summary has no cells");
	return summary;
}

/**
 * A cell as the generator may write it beyond `Cell`: `expectedEvents`, the
 * events made that should each become a row, so less `$$heatmap` carriers
 * (heatmap points, never rows) and less what every send of failed
 * (`abandonedEvents`). Additive to the summary's version 1; absent in older
 * runs, where every event made, less abandoned, is expected.
 */
export type LabCell = Cell & { expectedEvents?: number };

const sum = (values: Record<string, number>) => Object.values(values).reduce((n, v) => n + v, 0);

/** Every kind's histogram, merged: the kinds a summary names, whichever they are. */
export function allSends(cell: Cell): Histogram {
	const kinds = Object.values(cell.latency as Record<string, Histogram | undefined>).filter(
		(one): one is Histogram => one !== undefined,
	);
	// In the summary's own scheme: older runs' are another than new ones'.
	const all = emptyHistogram(kinds[0]?.scheme);
	for (const one of kinds) merge(all, one);
	return all;
}

const OK = new Set(["200", "ws:ok"]);

/** What the table and Cloudflare said, by cell name. */
export interface Measured {
	stored?: Map<string, Record<string, unknown>>;
	order?: Map<string, Record<string, unknown>>;
	landed?: { column: string; rows: Map<string, Record<string, unknown>> };
	gaps?: Map<string, Record<string, unknown>>;
	cost?: { byCell: Map<string, Record<string, number>>; unsplit: number };
	notes?: string[];
}

export function cellReport(cell: Cell, measured: Measured): CellReport {
	const name = cellName(cell);
	// Visits a load object's restart cut off may or may not have been taken: not
	// counted as expected, so a loss is one the table certainly should hold.
	const own = (cell as LabCell).expectedEvents;
	const expected = own ?? cell.distinctEvents - cell.abandonedEvents;
	const orphaned = cell.orphanedEvents ?? 0;
	const stored = measured.stored ? measured.stored.get(name) : undefined;
	const rows = numberOf(stored, "rows") ?? 0;
	const events = numberOf(stored, "events") ?? 0;
	const order = measured.order?.get(name);
	const landed = measured.landed?.rows.get(name);
	const lines = measured.cost?.byCell.get(name);
	const usd = lines ? sum(lines) : 0;
	const clientByKind: Record<string, Quantiles> = {};
	for (const [kind, one] of Object.entries(cell.latency as Record<string, Histogram>)) {
		if (one && one.n > 0) clientByKind[kind] = quantiles(one);
	}
	const requests = cell.requests as Record<string, number>;
	const gaps = measured.gaps ? measured.gaps.get(name) : undefined;
	return {
		arm: cell.arm,
		scenario: cell.scenario,
		visitors: cell.visitors,
		requests: sum(cell.requests),
		eventsSent: sum(cell.events),
		distinctEvents: cell.distinctEvents,
		abandoned: cell.abandonedEvents,
		client: quantiles(allSends(cell)),
		clientByKind,
		server: Object.fromEntries(Object.entries(cell.server).map(([k, h]) => [k, quantiles(h)])),
		statuses: cell.statuses,
		failed: Object.entries(cell.statuses)
			.filter(([status]) => !OK.has(status))
			.reduce((n, [, count]) => n + count, 0),
		errors: Object.entries(cell.errors)
			.map(([kind, one]) => ({ kind, count: one.count, sample: one.sample }))
			.sort((a, b) => b.count - a.count),
		queue: cell.queue && cell.queue.n > 0 ? quantiles(cell.queue) : null,
		resendsSent: Object.fromEntries(
			Object.entries(requests).filter(([kind, n]) => kind.startsWith("resend-") && n > 0),
		),
		copiesByGap: measured.gaps ? GAPS.map((_, i) => numberOf(gaps, `gap_${i}`) ?? 0) : null,
		stored: measured.stored
			? {
					rows,
					events,
					copies: Math.max(0, rows - events),
					losses: Math.max(0, expected - orphaned - events),
					lossesUpTo: Math.max(0, expected - events),
					expected,
					expectedByGenerator: own !== undefined,
				}
			: null,
		order: order
			? {
					checked: numberOf(order, "checked") ?? 0,
					byArrival: numberOf(order, "by_arrival") ?? 0,
					byTimestamp: numberOf(order, "by_timestamp") ?? 0,
				}
			: null,
		landed:
			measured.landed && landed
				? {
						column: measured.landed.column,
						n: numberOf(landed, "n") ?? 0,
						p50: numberOf(landed, "p50"),
						p95: numberOf(landed, "p95"),
						mean: numberOf(landed, "mean"),
						max: numberOf(landed, "max"),
					}
				: null,
		cost: measured.cost
			? { usd, perMillionEvents: perMillion(usd, cell.distinctEvents), lines: lines ?? {} }
			: null,
	};
}

/** The highest of `pick` over an arm's cells, and where. */
function worstOf(
	cells: CellReport[],
	pick: (cell: CellReport) => number | null | undefined,
): Worst {
	let worst: Worst = { value: null, scenario: null };
	for (const cell of cells) {
		const value = pick(cell);
		if (value === null || value === undefined) continue;
		if (worst.value === null || value > worst.value) worst = { value, scenario: cell.scenario };
	}
	return worst;
}

export function buildReport(summary: Summary, measured: Measured): Report {
	const cells = summary.cells.map((cell) => cellReport(cell, measured));
	const arms = summary.config.arms;
	const worst = arms.map((arm): ArmWorst => {
		const mine = cells.filter((cell) => cell.arm === arm);
		const usd = mine.reduce((n, cell) => n + (cell.cost?.usd ?? 0), 0);
		const events = mine.reduce((n, cell) => n + cell.distinctEvents, 0);
		return {
			arm,
			clientP95: worstOf(mine, (cell) => cell.client.p95),
			ingestP95: worstOf(mine, (cell) => cell.server.ingest?.p95),
			copies: worstOf(mine, (cell) => cell.stored?.copies),
			losses: worstOf(mine, (cell) => cell.stored?.losses),
			outOfOrder: worstOf(mine, (cell) => cell.order?.byArrival),
			landedP95: worstOf(mine, (cell) => cell.landed?.p95 ?? cell.landed?.max),
			failed: worstOf(mine, (cell) => cell.failed),
			generatorWaitP95: worstOf(mine, (cell) => cell.queue?.p95),
			perMillionEvents: measured.cost ? perMillion(usd, events) : null,
		};
	});
	return {
		run: summary.config.run,
		target: summary.config.target,
		startedAt: summary.startedAt,
		finishedAt: summary.finishedAt,
		arms,
		scenarios: summary.config.scenarios,
		stages: summary.stages,
		generator: summary.generator ?? null,
		waits: summary.config.scenarios.map((scenario) => {
			const p95s = cells
				.filter((cell) => cell.scenario === scenario)
				.map((cell) => cell.queue?.p95)
				.filter((v): v is number => typeof v === "number");
			const p95 = p95s.length > 0 ? Math.max(...p95s) : null;
			return { scenario, p95, loose: p95 !== null && p95 > QUEUE_LIMIT_MS };
		}),
		warnings: summary.warnings ?? [],
		cells,
		worst,
		unsplitUsd: measured.cost?.unsplit ?? null,
		notes: measured.notes ?? [],
	};
}
