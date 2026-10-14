/**
 * What views' cadence tiers read that only the API knows (API.md §5.37), and
 * what the graph's nodes say of their cadence.
 *
 * - **What a revenue view reads** (§5.35): its tables — an Invoice table's
 *   lines are its own — the rates, and the events, through the other revenue
 *   views it reads. The object keeps it, so a revenue view takes its tables'
 *   cadence, as PostHog's managed views take theirs from their parents.
 * - **A node's cadence**: its tier's, as a `sync_frequency`, and when that
 *   tier next fires; and whether it is behind schedule — stored rows older
 *   than twice the cadence it declares, PostHog's rule
 *   (`products/data_modeling/frontend/freshness.ts` at `938cae8f0d`, MIT).
 */

import { behindSchedule } from "@plovent/modeling";
import { RATES_CTE, type SqlView } from "@plovent/query";
import {
	posthogNode,
	tableNode,
	type WarehouseClient,
	type WarehouseTable,
} from "@plovent/warehouse";

/** The built-in nodes, which are no revenue view. */
const BUILT_IN_NODES = new Set(["events", "persons", "groups", "exchange_rate"].map(posthogNode));

/**
 * What each revenue view among `parents` reads, by node: the synced tables
 * its scans name, `exchange_rate` for the rates, `events` for a view over
 * them, and through each view it reads, what that reads.
 */
export function revenueLineage(
	parents: readonly string[],
	revenue: readonly SqlView[],
	tables: readonly WarehouseTable[],
): Record<string, string[]> {
	const byName = new Map(revenue.map((view) => [view.name, view]));
	const byCte = new Map(revenue.map((view) => [view.cte, view]));
	const tableAt = new Map<string, string>();
	for (const table of tables) {
		if (table.deleted) continue;
		tableAt.set(`${table.namespace}.${table.table}`, tableNode(table.name));
		if (table.revenue_lines)
			tableAt.set(`${table.namespace}.${table.revenue_lines}`, tableNode(table.name));
	}
	const readsOf = (view: SqlView, seen: Set<string>, into: Set<string>): void => {
		if (seen.has(view.cte)) return;
		seen.add(view.cte);
		if (view.make || view.window) into.add(posthogNode("events"));
		for (const scan of view.scans) {
			const node = tableAt.get(scan.location);
			if (node) into.add(node);
		}
		for (const cte of view.uses) {
			if (cte === RATES_CTE) into.add(posthogNode("exchange_rate"));
			else {
				const used = byCte.get(cte);
				if (used) readsOf(used, seen, into);
			}
		}
	};
	const lineage: Record<string, string[]> = {};
	for (const parent of parents) {
		if (!parent.startsWith("posthog:") || BUILT_IN_NODES.has(parent)) continue;
		const view = byName.get(parent.slice("posthog:".length));
		if (!view) continue;
		const reads = new Set<string>();
		readsOf(view, new Set(), reads);
		lineage[parent] = [...reads].sort();
	}
	return lineage;
}

/** What a view reads of the revenue views, kept by the project's object: asked only where it reads one. */
export async function noteRevenueLineage(
	store: WarehouseClient,
	revenue: () => Promise<readonly SqlView[]>,
	parents: readonly string[],
): Promise<void> {
	if (!parents.some((node) => node.startsWith("posthog:") && !BUILT_IN_NODES.has(node))) return;
	const [views, tables] = await Promise.all([revenue(), store.tables()]);
	const lineage = revenueLineage(parents, views, tables);
	if (Object.keys(lineage).length > 0) await store.noteRevenueLineage(lineage);
}

/** What a node says of its freshness, besides what it reads of its runs. */
interface NodeShape {
	id: string;
	type: string;
	sync_interval: string | null;
	last_run_at: string | null;
	created_at: string | null;
}

/**
 * A node with its cadence: its tier's, as a `sync_frequency`, null where it
 * rides with what reads it or is a table; when that tier next fires; and
 * whether it is behind schedule at `now`.
 */
export function withCadence<Node extends NodeShape>(
	node: Node,
	cadences: Readonly<Record<string, { cadence: string | null; next_fire: number | null }>>,
	now: number,
) {
	const scheduled = cadences[node.id];
	return {
		...node,
		cadence: scheduled?.cadence ?? null,
		next_run_at:
			scheduled?.next_fire === null || scheduled?.next_fire === undefined
				? null
				: new Date(scheduled.next_fire).toISOString(),
		behind_schedule:
			node.created_at !== null &&
			behindSchedule({ ...node, created_at: node.created_at }, now) !== null,
	};
}
