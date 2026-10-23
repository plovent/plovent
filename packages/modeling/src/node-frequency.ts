/**
 * A project's lineage as freshness reads it, as PostHog's data modeling
 * extracts it from its graph (`products/data_modeling/backend/logic/
 * node_frequency.py` at `938cae8f0d`, MIT): which nodes are scheduled,
 * their declared targets and anchors, how often each source delivers, and
 * which sources only look fresh.
 *
 * PostHog reads these off its Node and Edge rows; here the warehouse
 * object hands them over as plain data. Its sources, in Plovent's terms:
 * - `events`, `persons` and `groups` stream, so set no floor;
 * - a synced table delivers at its schema's `sync_frequency`, and one that
 *   does not sync — `never`, paused or gone — is best-effort: it sets no
 *   floor, but is flagged, since it only looks fresh;
 * - `exchange_rate` is refreshed once a day;
 * - a revenue view takes its tables' cadence: it is no source but a node
 *   between its tables and what reads it, as PostHog's managed views are,
 *   so its floor is the finest of theirs;
 * - anything else read is of unknown delivery: streaming, but flagged.
 */

import {
	ancestorsOf,
	computeTargetBounds,
	type Edge,
	STREAMING,
	type TargetBounds,
} from "./freshness.ts";
import { MINUTES_PER_WEEK } from "./tiers.ts";

const DAY = 24 * 60 * 60;

/** A view: every one is schedulable, as PostHog's saved-query nodes are. */
export interface ViewFrequency {
	readonly id: string;
	readonly name: string;
	/** Its declared target, seconds; null or absent for none. */
	readonly targetSeconds?: number | null;
	/** Its anchor, minutes past Monday 00:00 UTC; null or absent for none. */
	readonly anchorMinutes?: number | null;
}

/** Something views read that delivers on its own. */
export type LineageSource =
	/** `events`, `persons`, `groups`. */
	| { readonly id: string; readonly name: string; readonly kind: "stream" }
	/** `exchange_rate`. */
	| { readonly id: string; readonly name: string; readonly kind: "exchange_rate" }
	/** A synced table: its schema's interval, null for `never`, and whether it syncs at all. */
	| {
			readonly id: string;
			readonly name: string;
			readonly kind: "synced";
			readonly syncFrequencySeconds: number | null;
			readonly shouldSync: boolean;
	  }
	/** Something whose delivery is not known. */
	| { readonly id: string; readonly name: string; readonly kind: "unknown" };

/** A revenue view and the nodes it reads: its tables, or `events`. */
export interface RevenueViewLineage {
	readonly id: string;
	readonly name: string;
	readonly tables: readonly string[];
}

/** How often `exchange_rate` is refreshed. */
export const EXCHANGE_RATE_INTERVAL_SECONDS = DAY;

/**
 * Each source's floor and the ones only best-effort
 * (`resolve_source_intervals`): a best-effort source counts as streaming,
 * so it floors nothing, but is flagged, so what reads it can be told its
 * freshness is not guaranteed. Streams are truly continuous; an import that
 * does not sync only looks fresh.
 */
export function resolveSourceIntervals(sources: readonly LineageSource[]): {
	sourceIntervals: Map<string, number>;
	bestEffortSourceIds: Set<string>;
} {
	const sourceIntervals = new Map<string, number>();
	const bestEffortSourceIds = new Set<string>();
	for (const source of sources) {
		switch (source.kind) {
			case "stream":
				sourceIntervals.set(source.id, STREAMING);
				break;
			case "exchange_rate":
				sourceIntervals.set(source.id, EXCHANGE_RATE_INTERVAL_SECONDS);
				break;
			case "synced":
				if (source.syncFrequencySeconds === null || !source.shouldSync) {
					sourceIntervals.set(source.id, STREAMING);
					bestEffortSourceIds.add(source.id);
				} else {
					sourceIntervals.set(source.id, source.syncFrequencySeconds);
				}
				break;
			case "unknown":
				// Assume continuous, but flag it: no floor can be proved.
				sourceIntervals.set(source.id, STREAMING);
				bestEffortSourceIds.add(source.id);
				break;
		}
	}
	return { sourceIntervals, bestEffortSourceIds };
}

/** What freshness reads of a project's graph. */
export interface FrequencyGraph {
	/** The schedulable views. */
	nodes: Set<string>;
	/** `[upstream, downstream]`, sources' included. */
	edges: Edge[];
	declaredTargets: Map<string, number>;
	/** Minutes past Monday 00:00 UTC. */
	declaredAnchors: Map<string, number>;
	sourceIntervals: Map<string, number>;
	/** Sources that count as streaming but are not guaranteed to be. */
	bestEffortSourceIds: Set<string>;
	/** Node id → display name, so a bound can name what set it. */
	names: Map<string, string>;
}

/**
 * A project's freshness graph from its views, what they read and the edges
 * between them (`build_frequency_graph`). A revenue view's tables become
 * its parents; anything an edge names that is neither a view, a source nor
 * a revenue view is a source of unknown delivery, named by its id.
 */
export function buildFrequencyGraph(input: {
	views: readonly ViewFrequency[];
	sources: readonly LineageSource[];
	revenueViews?: readonly RevenueViewLineage[];
	edges: readonly Edge[];
}): FrequencyGraph {
	const revenueViews = input.revenueViews ?? [];
	const nodes = new Set(input.views.map((view) => view.id));
	const edges: Edge[] = [
		...input.edges,
		...revenueViews.flatMap((revenue) => revenue.tables.map((table): Edge => [table, revenue.id])),
	];
	const declaredTargets = new Map<string, number>();
	const declaredAnchors = new Map<string, number>();
	for (const view of input.views) {
		if (view.targetSeconds != null) declaredTargets.set(view.id, view.targetSeconds);
		if (view.anchorMinutes != null) declaredAnchors.set(view.id, view.anchorMinutes);
	}
	const known = new Set([
		...nodes,
		...input.sources.map((source) => source.id),
		...revenueViews.map((revenue) => revenue.id),
	]);
	const unknown: LineageSource[] = [];
	for (const id of new Set(edges.flat())) {
		if (!known.has(id)) unknown.push({ id, name: id, kind: "unknown" });
	}
	const { sourceIntervals, bestEffortSourceIds } = resolveSourceIntervals([
		...input.sources,
		...unknown,
	]);
	const names = new Map<string, string>();
	for (const named of [...input.views, ...input.sources, ...revenueViews, ...unknown]) {
		names.set(named.id, named.name);
	}
	return {
		nodes,
		edges,
		declaredTargets,
		declaredAnchors,
		sourceIntervals,
		bestEffortSourceIds,
		names,
	};
}

/** A view's selectable cadences, and what a caller needs to name the blockers. */
export interface ViewFrequencyBounds {
	bounds: TargetBounds;
	names: Map<string, string>;
	/** The best-effort sources upstream of the view: its floor is a guess. */
	bestEffortSourceIds: Set<string>;
}

/**
 * Every cadence a view may be set to (`saved_query_target_bounds`): the
 * same graph and the same rule the write path checks, so a cadence offered
 * here is never refused by the write that follows. A best-effort source
 * elsewhere in the graph says nothing about this view, so only those
 * upstream of it are given.
 */
export function viewTargetBounds(graph: FrequencyGraph, viewId: string): ViewFrequencyBounds {
	const upstream = ancestorsOf(viewId, graph.edges);
	return {
		bounds: computeTargetBounds({
			nodeId: viewId,
			edges: graph.edges,
			declaredTargets: graph.declaredTargets,
			sourceIntervals: graph.sourceIntervals,
		}),
		names: graph.names,
		bestEffortSourceIds: new Set([...graph.bestEffortSourceIds].filter((id) => upstream.has(id))),
	};
}

/** Throws unless an anchor is a minute of the week, `[0, 10080)` (`set_declared_anchor`). */
export function checkAnchorMinutes(anchorMinutes: number): void {
	if (!Number.isInteger(anchorMinutes) || anchorMinutes < 0 || anchorMinutes >= MINUTES_PER_WEEK) {
		throw new RangeError(
			`anchor_minutes must be in [0, ${MINUTES_PER_WEEK}), got ${anchorMinutes}`,
		);
	}
}
