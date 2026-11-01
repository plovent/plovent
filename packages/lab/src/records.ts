/**
 * A load object's records of what it sent and what came back, by arm and
 * scenario (`Cell`), merged across objects into a run's `Summary`.
 */

import { emptyHistogram, merge, record } from "./histogram.ts";
import { type Cell, SEND_KINDS, type SendKind } from "./summary.ts";

/**
 * Visitors' last `lab_seq` kept inline in a summary's cell up to this many;
 * past it, only in the load objects' partials (`manifestKey`), so merging a
 * run never holds every visitor at once.
 */
export const INLINE_MANIFEST = 5_000;

const byKind = <T>(make: () => T): Record<SendKind, T> =>
	Object.fromEntries(SEND_KINDS.map((kind) => [kind, make()])) as Record<SendKind, T>;

export function emptyCell(arm: string, scenario: string): Cell {
	return {
		arm,
		scenario,
		visitors: 0,
		requests: byKind(() => 0),
		events: byKind(() => 0),
		distinctEvents: 0,
		abandonedEvents: 0,
		statuses: {},
		latency: byKind(emptyHistogram),
		queue: emptyHistogram(),
		server: {},
		errors: {},
		lastSeq: {},
	};
}

/** `Server-Timing: dedupe;dur=1.0, sink;dur=2.0` as `{ dedupe: 1, sink: 2 }`. */
export function serverTimingOf(header: string | null): Record<string, number> {
	const out: Record<string, number> = {};
	for (const part of (header ?? "").split(",")) {
		const match = /^\s*([\w-]+)\s*;(?:.*?)dur=([\d.]+)/.exec(part);
		if (match) out[match[1] as string] = Number(match[2]);
	}
	return out;
}

export class Records {
	readonly cells = new Map<string, Cell>();

	/** Takes back what a load object recorded before it was parked or evicted. */
	restore(cells: readonly Cell[]): void {
		for (const cell of cells) this.cells.set(`${cell.arm}\u0000${cell.scenario}`, cell);
	}

	cell(arm: string, scenario: string): Cell {
		const key = `${arm}\u0000${scenario}`;
		let cell = this.cells.get(key);
		if (!cell) {
			cell = emptyCell(arm, scenario);
			this.cells.set(key, cell);
		}
		return cell;
	}

	sent(
		arm: string,
		scenario: string,
		kind: SendKind,
		events: number,
		status: string,
		latencyMs: number,
		server: Record<string, number> = {},
	): void {
		const cell = this.cell(arm, scenario);
		cell.requests[kind]++;
		cell.events[kind] += events;
		cell.statuses[status] = (cell.statuses[status] ?? 0) + 1;
		record(cell.latency[kind], latencyMs);
		for (const [part, ms] of Object.entries(server)) {
			cell.server[part] ??= emptyHistogram();
			record(cell.server[part], ms);
		}
	}

	/** How long a due send waited for a connection: the load object's own saturation. */
	queued(arm: string, scenario: string, ms: number): void {
		record(this.cell(arm, scenario).queue, ms);
	}

	error(arm: string, scenario: string, kind: string, message: string): void {
		const cell = this.cell(arm, scenario);
		const seen = cell.errors[kind];
		if (seen) seen.count++;
		else cell.errors[kind] = { count: 1, sample: message.slice(0, 300) };
	}

	/**
	 * A visit begun: its visitor and the events it makes, counted when it
	 * starts, so a load object that loses its memory part way still counts
	 * what it had begun.
	 */
	begun(
		arm: string,
		scenario: string,
		made: number,
		rows: { expected: number; cookieless: number } = { expected: made, cookieless: 0 },
	): void {
		const cell = this.cell(arm, scenario);
		cell.visitors++;
		cell.distinctEvents += made;
		cell.expectedEvents = (cell.expectedEvents ?? 0) + rows.expected;
		if (rows.cookieless > 0) cell.cookielessEvents = (cell.cookielessEvents ?? 0) + rows.cookieless;
	}

	/** A visit a restart cut off: its events were made; how many were taken is unknown. */
	orphaned(arm: string, scenario: string, made: number): void {
		const cell = this.cell(arm, scenario);
		cell.orphanedEvents = (cell.orphanedEvents ?? 0) + made;
	}

	/** A visit done: its events never taken, and its visitor's last `lab_seq`. */
	visited(
		arm: string,
		scenario: string,
		visitor: string,
		abandoned: number,
		lastSeq: number,
	): void {
		const cell = this.cell(arm, scenario);
		cell.abandonedEvents += abandoned;
		cell.lastSeq ??= {};
		cell.lastSeq[visitor] = lastSeq;
	}
}

/** Cells of the same arm and scenario, from every load object, added up. */
/**
 * Cells of the same arm and scenario, from every load object, added up. A
 * cell whose visitors outgrow `INLINE_MANIFEST` drops its `lastSeq` and
 * points at the partials instead (`manifestKey`), and gathers no more.
 */
export function mergeCells(cells: readonly Cell[], partials = "partials/"): Cell[] {
	const out = new Map<string, Cell>();
	for (const cell of cells) {
		const key = `${cell.arm}\u0000${cell.scenario}`;
		const into = out.get(key) ?? emptyCell(cell.arm, cell.scenario);
		into.visitors += cell.visitors;
		into.distinctEvents += cell.distinctEvents;
		into.abandonedEvents += cell.abandonedEvents;
		if (cell.orphanedEvents) into.orphanedEvents = (into.orphanedEvents ?? 0) + cell.orphanedEvents;
		if (cell.expectedEvents !== undefined) {
			into.expectedEvents = (into.expectedEvents ?? 0) + cell.expectedEvents;
		}
		if (cell.cookielessEvents) {
			into.cookielessEvents = (into.cookielessEvents ?? 0) + cell.cookielessEvents;
		}
		for (const kind of SEND_KINDS) {
			into.requests[kind] += cell.requests[kind] ?? 0;
			into.events[kind] += cell.events[kind] ?? 0;
			if (cell.latency[kind]) merge(into.latency[kind], cell.latency[kind]);
		}
		if (cell.queue) merge(into.queue, cell.queue);
		for (const [status, count] of Object.entries(cell.statuses)) {
			into.statuses[status] = (into.statuses[status] ?? 0) + count;
		}
		for (const [part, histogram] of Object.entries(cell.server)) {
			into.server[part] = merge(into.server[part] ?? emptyHistogram(), histogram);
		}
		for (const [kind, error] of Object.entries(cell.errors)) {
			const seen = into.errors[kind];
			if (seen) seen.count += error.count;
			else into.errors[kind] = { ...error };
		}
		if (cell.manifestKey) {
			into.manifestKey = cell.manifestKey;
			delete into.lastSeq;
		} else if (!into.manifestKey && cell.lastSeq) {
			into.lastSeq = Object.assign(into.lastSeq ?? {}, cell.lastSeq);
			if (Object.keys(into.lastSeq).length > INLINE_MANIFEST) {
				delete into.lastSeq;
				into.manifestKey = partials;
			}
		}
		out.set(key, into);
	}
	return [...out.values()];
}
