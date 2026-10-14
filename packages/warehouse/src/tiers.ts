/**
 * A project's cadence tiers (API.md §5.37): PostHog's per-tier Temporal
 * schedules (`products/data_modeling/backend/logic/schedule_reconcile.py`
 * and `node_frequency.py` at `938cae8f0d`, MIT), kept as rows of the imports
 * object, whose alarm fires them. The rules are `@plovent/modeling`'s; this
 * is what the object keeps for them, and the graph it reads them over.
 *
 * - **`tiers`**: one row a tier, by its key — its cadence and anchor, the
 *   zone its fire times were read in, when it next fires, and the run its
 *   last fire started, which a fire waits on: a fire while it still goes on
 *   is skipped, as PostHog's schedules skip an overlap.
 * - **`tier_nodes`**: the views each tier runs, a row each. A project can
 *   have any number of views at one cadence, where one row holds 2 MB
 *   (`SQL_LIMITS`): about 50,000 views' ids. So they are written a part at a
 *   time (`inParts`), never as one list in the tier's row, whose `node_ids`
 *   is left `[]`; a tier's list kept there before is moved here when the
 *   object starts.
 * - **`tier_revenue`**: what each revenue view reads (§5.35), as the API last
 *   compiled one a view reads: a revenue view takes its tables' cadence.
 *
 * The freshness graph is the views, their lineage, and what each source
 * delivers: `events`, `persons` and `groups` stream; a synced table delivers
 * at its schema's `sync_frequency`, and one that does not sync — off, never
 * set up, or gone — is best-effort; `exchange_rate` is refreshed daily.
 */

import {
	type Edge as FreshnessEdge,
	type FrequencyGraph,
	type LineageSource,
	type RevenueViewLineage,
	type Tier,
	type TierReconcile,
	buildFrequencyGraph,
	syncFrequencyToSeconds,
	tier,
} from "@plovent/modeling";
import { inParts } from "@plovent/schema";
import type { WarehouseSchema, WarehouseSource, WarehouseTable } from "./records.ts";
import type { Sql } from "./store.ts";
import type { Edge, StoredView } from "./views.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tiers (
	key TEXT PRIMARY KEY,
	interval_seconds INTEGER NOT NULL,
	anchor_minutes INTEGER,
	node_ids TEXT NOT NULL,
	zone TEXT NOT NULL,
	next_fire INTEGER,
	last_fire INTEGER,
	last_run TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tier_nodes (
	key TEXT NOT NULL,
	node_id TEXT NOT NULL,
	PRIMARY KEY (key, node_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tier_revenue (
	node TEXT PRIMARY KEY,
	reads TEXT NOT NULL
);
`;

/**
 * A tier's views kept in its row before they had rows of their own, moved
 * into them: binding nothing, and harmless to run again — the first adds
 * what it has not, the second leaves no list behind to add.
 */
const MOVE_NODE_LISTS = [
	`INSERT OR IGNORE INTO tier_nodes (key, node_id)
	 SELECT t.key, j.value FROM tiers AS t, json_each(t.node_ids) AS j WHERE t.node_ids <> '[]'`,
	"UPDATE tiers SET node_ids = '[]' WHERE node_ids <> '[]'",
];

/** A tier as the object keeps it. Times are epoch ms. */
export interface StoredTier {
	key: string;
	tier: Tier;
	/** The views it runs, sorted. */
	node_ids: string[];
	/** The zone its spread fire times are read in: the project's when it was written. */
	zone: string;
	/** When it fires next; null where it never will. */
	next_fire: number | null;
	last_fire: number | null;
	/** The run its last fire started. */
	last_run: string | null;
	created_at: number;
	updated_at: number;
}

interface TierRow {
	[key: string]: string | number | null;
	key: string;
	interval_seconds: number;
	anchor_minutes: number | null;
	zone: string;
	next_fire: number | null;
	last_fire: number | null;
	last_run: string | null;
	created_at: number;
	updated_at: number;
}

const stored = (row: TierRow, nodes: readonly string[]): StoredTier => ({
	key: row.key,
	tier: tier(
		Number(row.interval_seconds),
		row.anchor_minutes === null ? null : Number(row.anchor_minutes),
	),
	node_ids: [...nodes],
	zone: row.zone,
	next_fire: row.next_fire === null ? null : Number(row.next_fire),
	last_fire: row.last_fire === null ? null : Number(row.last_fire),
	last_run: row.last_run,
	created_at: Number(row.created_at),
	updated_at: Number(row.updated_at),
});

/** The tiers and the revenue views' lineage, in the object's SQLite. */
export class TiersState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		for (const statement of SCHEMA.split(";")
			.map((s) => s.trim())
			.filter(Boolean))
			this.sql.exec(statement);
		for (const statement of MOVE_NODE_LISTS) this.sql.exec(statement);
	}

	/** Each of these tiers with its views, sorted. */
	private withNodes(rows: readonly TierRow[]): StoredTier[] {
		const nodes = new Map<string, string[]>();
		for (const row of this.sql
			.exec<{ key: string; node_id: string }>(
				"SELECT key, node_id FROM tier_nodes ORDER BY key, node_id",
			)
			.toArray()) {
			let held = nodes.get(row.key);
			if (!held) nodes.set(row.key, (held = []));
			held.push(row.node_id);
		}
		return rows.map((row) => stored(row, nodes.get(row.key) ?? []));
	}

	/** Every tier, by cadence, the spread one before the pinned. */
	tiers(): StoredTier[] {
		return this.withNodes(
			this.sql
				.exec<TierRow>(
					"SELECT * FROM tiers ORDER BY interval_seconds, coalesce(anchor_minutes, -1), key",
				)
				.toArray(),
		);
	}

	tier(key: string): StoredTier | null {
		const row = this.sql.exec<TierRow>("SELECT * FROM tiers WHERE key = ?", key).toArray()[0];
		if (!row) return null;
		const nodes = this.sql
			.exec<{ node_id: string }>(
				"SELECT node_id FROM tier_nodes WHERE key = ? ORDER BY node_id",
				key,
			)
			.toArray()
			.map((one) => one.node_id);
		return stored(row, nodes);
	}

	/**
	 * A reconcile's steps written, as one transaction of the object's: a new
	 * tier fires first at `fireAt` of it; one kept keeps its next fire, unless
	 * the project's zone has changed since it was read, or it has none.
	 */
	apply(
		result: Pick<TierReconcile, "steps">,
		fireAt: (t: Tier) => number | null,
		zone: string,
		now: number,
	): void {
		for (const step of result.steps) {
			if (step.op === "delete") {
				this.sql.exec("DELETE FROM tiers WHERE key = ?", step.key);
				this.sql.exec("DELETE FROM tier_nodes WHERE key = ?", step.key);
				continue;
			}
			const kept = step.op === "update" ? this.tier(step.key) : null;
			const next =
				kept && kept.zone === zone && kept.next_fire !== null ? kept.next_fire : fireAt(step.tier);
			this.sql.exec(
				`INSERT INTO tiers (key, interval_seconds, anchor_minutes, node_ids, zone, next_fire, last_fire, last_run, created_at, updated_at)
				VALUES (?, ?, ?, '[]', ?, ?, NULL, NULL, ?, ?)
				ON CONFLICT (key) DO UPDATE SET node_ids = '[]', zone = excluded.zone,
					next_fire = excluded.next_fire, updated_at = excluded.updated_at`,
				step.key,
				step.tier.intervalSeconds,
				step.tier.anchorMinutes,
				zone,
				next,
				now,
				now,
			);
			// Its views, a part at a time: the key and 99 ids a statement.
			this.sql.exec("DELETE FROM tier_nodes WHERE key = ?", step.key);
			for (const part of inParts([...new Set(step.nodeIds)], 1)) {
				this.sql.exec(
					`INSERT INTO tier_nodes (key, node_id)
					 SELECT ?, column1 FROM (VALUES ${part.map(() => "(?)").join(", ")})`,
					step.key,
					...part,
				);
			}
		}
	}

	/** The tiers due at `now`, soonest first. */
	due(now: number): StoredTier[] {
		return this.withNodes(
			this.sql
				.exec<TierRow>(
					"SELECT * FROM tiers WHERE next_fire IS NOT NULL AND next_fire <= ? ORDER BY next_fire, key",
					now,
				)
				.toArray(),
		);
	}

	/** A tier's fire taken: when it fires next, and, where it started one, its run. */
	fired(key: string, at: number, next: number | null, run: string | null): void {
		this.sql.exec(
			"UPDATE tiers SET next_fire = ?, last_fire = ?, last_run = coalesce(?, last_run), updated_at = ? WHERE key = ?",
			next,
			at,
			run,
			at,
			key,
		);
	}

	/** When the soonest tier fires; null with none to fire. */
	nextFire(): number | null {
		const row = this.sql
			.exec<{ at: number | null }>("SELECT min(next_fire) AS at FROM tiers")
			.toArray()[0];
		return row?.at === null || row?.at === undefined ? null : Number(row.at);
	}

	/** What each revenue view reads, by node. */
	revenue(): Map<string, string[]> {
		return new Map(
			this.sql
				.exec<{ node: string; reads: string }>("SELECT node, reads FROM tier_revenue")
				.toArray()
				.map((row) => [row.node, JSON.parse(row.reads) as string[]]),
		);
	}

	/** What these revenue views read, kept until the API compiles them again. */
	noteRevenue(lineage: Readonly<Record<string, readonly string[]>>): void {
		for (const [node, reads] of Object.entries(lineage)) {
			this.sql.exec(
				"INSERT INTO tier_revenue (node, reads) VALUES (?, ?) ON CONFLICT (node) DO UPDATE SET reads = excluded.reads",
				node,
				JSON.stringify([...new Set(reads)].sort()),
			);
		}
	}
}

/** The built-in tables that stream, by node: they are always fresh. */
const STREAMS = new Set(["posthog:events", "posthog:persons", "posthog:groups"]);
const EXCHANGE_RATE = "posthog:exchange_rate";

/**
 * A view's target, seconds, from its `sync_frequency`: a choice's interval,
 * or a cadence spelled as the buckets are (`45min`), which only a view
 * written past the API carries and a reconcile refuses; null for none.
 */
export function targetSecondsOf(frequency: string | null | undefined): number | null {
	if (frequency === null || frequency === undefined || frequency === "never") return null;
	try {
		return syncFrequencyToSeconds(frequency);
	} catch {
		const match = /^(\d+)(min|hour|day)$/.exec(frequency);
		if (!match) return null;
		const unit = { min: 60, hour: 3600, day: 86_400 }[match[2] as "min" | "hour" | "day"];
		return Number(match[1]) * unit;
	}
}

/** What the freshness graph is read from: the object's views, lineage, and synced tables. */
export interface FrequencyInputs {
	/** The live views. */
	views: readonly StoredView[];
	edges: readonly Edge[];
	/** The live synced tables, and the schemas and sources behind them. */
	tables: readonly WarehouseTable[];
	schemas: readonly WarehouseSchema[];
	sources: readonly WarehouseSource[];
	/** What each revenue view reads, by node. */
	revenue: ReadonlyMap<string, readonly string[]>;
}

/**
 * The project's freshness graph (`build_frequency_graph`): every live view
 * schedulable, its target and anchor; each thing views read described as a
 * source; a revenue view between its tables and what reads it.
 */
export function frequencyGraphOf(inputs: FrequencyInputs): FrequencyGraph {
	const live = new Set(inputs.views.map((view) => view.id));
	const nodes = new Set<string>();
	for (const edge of inputs.edges) {
		if (!live.has(edge.source)) nodes.add(edge.source);
	}
	const revenueViews: RevenueViewLineage[] = [];
	const read = [...nodes];
	for (let i = 0; i < read.length; i++) {
		const node = read[i] as string;
		const reads = node.startsWith("posthog:") ? inputs.revenue.get(node) : undefined;
		if (!reads || STREAMS.has(node) || node === EXCHANGE_RATE) continue;
		revenueViews.push({ id: node, name: node.slice("posthog:".length), tables: [...reads] });
		for (const one of reads) {
			if (!nodes.has(one)) {
				nodes.add(one);
				read.push(one);
			}
		}
	}
	const revenueIds = new Set(revenueViews.map((view) => view.id));
	const sources: LineageSource[] = [];
	for (const node of nodes) {
		if (revenueIds.has(node) || live.has(node)) continue;
		const source = describeSource(node, inputs);
		if (source) sources.push(source);
	}
	return buildFrequencyGraph({
		views: inputs.views.map((view) => ({
			id: view.id,
			name: view.name,
			targetSeconds: targetSecondsOf(view.sync_frequency),
			anchorMinutes: view.anchor_minutes ?? null,
		})),
		sources,
		revenueViews,
		edges: inputs.edges
			.filter((edge) => live.has(edge.target))
			.map((edge): FreshnessEdge => [edge.source, edge.target]),
	});
}

/** What a node views read delivers, as `resolve_source_intervals` classifies it; null for one unknown. */
function describeSource(node: string, inputs: FrequencyInputs): LineageSource | null {
	const name = node.slice(node.indexOf(":") + 1);
	if (STREAMS.has(node)) return { id: node, name, kind: "stream" };
	if (node === EXCHANGE_RATE) return { id: node, name, kind: "exchange_rate" };
	if (!node.startsWith("table:")) return null;
	const table = inputs.tables.find((one) => one.name === name && !one.deleted);
	const schema = table
		? inputs.schemas.find((one) => one.table_id === table.id && !one.deleted)
		: undefined;
	const source = schema
		? inputs.sources.find((one) => one.id === schema.source_id && !one.deleted)
		: undefined;
	// A table that does not sync — turned off, never set up, or gone — only looks fresh.
	const syncs = Boolean(schema?.should_sync && schema.sync_type !== null && source);
	return {
		id: node,
		name,
		kind: "synced",
		syncFrequencySeconds: syncs && schema ? schema.sync_frequency_interval : null,
		shouldSync: syncs,
	};
}

/** The project's zone, `PROJECT_TIMEZONE`, where `Intl` knows it; UTC otherwise. */
export function projectZone(setting: string | undefined): string {
	const zone = setting?.trim() || "UTC";
	try {
		const format = new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return format.resolvedOptions().timeZone ? zone : "UTC";
	} catch {
		console.error(
			`PROJECT_TIMEZONE is \`${zone}\`, which is not an IANA time zone: tiers fire in UTC`,
		);
		return "UTC";
	}
}
