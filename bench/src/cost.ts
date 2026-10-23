/**
 * The cost model: measured resource counts in, dollars out.
 *
 * The original research's cost model failed because it mixed verified list
 * prices with unverified assumptions about how much of each resource a real
 * workload consumes, then reported the product as if the whole thing were
 * known. This one separates them structurally: `Measured` holds only numbers
 * the harness actually observed, and anything it cannot observe is absent
 * rather than guessed. `estimate()` will not silently invent a figure.
 */

import { PRICING } from "@plovent/schema";
import { billable } from "./bill.ts";

/** Every field here must come from a real measurement, never an assumption. */
export interface Measured {
	/** The workload this describes. */
	events_per_month: number;

	/** Worker invocations. One per ingest request, not per event. */
	worker_requests: number;
	/** Summed CPU milliseconds across those requests. */
	worker_cpu_ms: number;

	/**
	 * The number the original model was missing. Includes every object a merge
	 * fans out to, not just the calls made.
	 */
	do_requests: number;
	do_gb_seconds: number;
	do_rows_read: number;
	do_rows_written: number;
	do_stored_gb: number;

	/** Uncompressed, which is how Pipelines meters sink egress. */
	pipelines_transform_gb: number;
	pipelines_sink_gb: number;

	/** Compressed Parquet on disk. */
	r2_stored_gb: number;
	r2_class_a_ops: number;
	r2_class_b_ops: number;
	catalog_ops: number;
	compaction_gb: number;
	compaction_objects: number;

	/** Compressed bytes read, summed across the month's queries. */
	r2_sql_scanned_gb: number;
	r2_sql_queries: number;
}

export interface LineItem {
	label: string;
	/** Billable quantity after the free allowance, rounded up to a whole unit where Cloudflare rounds it. */
	billable: number;
	unit: string;
	usd: number;
}

export interface CostEstimate {
	lines: LineItem[];
	total_usd: number;
	usd_per_million_events: number;
	/** Dimensions the caller did not measure. Reported, never filled in. */
	unmeasured: string[];
}

/** Billable quantity after a free allowance, floored at zero. */
function over(used: number, included: number): number {
	return Math.max(0, used - included);
}

export function estimate(m: Measured): CostEstimate {
	const lines: LineItem[] = [];
	const unmeasured: string[] = [];

	const add = (label: string, billable: number, unit: string, usd: number) => {
		lines.push({ label, billable, unit, usd });
	};

	// --- Workers ---
	add("Workers subscription", 1, "month", PRICING.workers.planMonthly.value);
	const billableRequests = over(m.worker_requests, PRICING.workers.includedRequests.value);
	add(
		"Workers requests",
		billableRequests,
		"requests",
		(billableRequests / 1e6) * PRICING.workers.perMillionRequests.value,
	);
	const billableCpu = over(m.worker_cpu_ms, PRICING.workers.includedCpuMs.value);
	add(
		"Workers CPU",
		billableCpu,
		"CPU-ms",
		(billableCpu / 1e6) * PRICING.workers.perMillionCpuMs.value,
	);

	// --- Durable Objects: the line that decides the ingest economics ---
	// Each meter's use past its allowance is billed rounded up to a whole unit.
	const objectsRound = PRICING.durableObjects.roundsUp.value;
	const billableDoRequests = billable(m.do_requests, 1e6, 1e6, objectsRound);
	add(
		"Durable Object requests",
		billableDoRequests,
		"requests",
		(billableDoRequests / 1e6) * PRICING.durableObjects.perMillionRequests.value,
	);
	const billableGbS = billable(m.do_gb_seconds, 400_000, 1e6, objectsRound);
	add(
		"Durable Object duration",
		billableGbS,
		"GB-s",
		(billableGbS / 1e6) * PRICING.durableObjects.perMillionGbSeconds.value,
	);
	const billableRowsRead = billable(m.do_rows_read, 25e9, 1e6, objectsRound);
	add(
		"Durable Object rows read",
		billableRowsRead,
		"rows",
		(billableRowsRead / 1e6) * PRICING.durableObjects.sqliteRowsReadPerMillion.value,
	);
	const billableRowsWritten = billable(m.do_rows_written, 50e6, 1e6, objectsRound);
	add(
		"Durable Object rows written",
		billableRowsWritten,
		"rows",
		(billableRowsWritten / 1e6) * PRICING.durableObjects.sqliteRowsWrittenPerMillion.value,
	);
	const billableDoStorage = billable(m.do_stored_gb, 5, 1, objectsRound);
	add(
		"Durable Object storage",
		billableDoStorage,
		"GB-month",
		billableDoStorage * PRICING.durableObjects.sqliteStorageGbMonth.value,
	);

	// --- Pipelines ---
	const billableTransform = over(m.pipelines_transform_gb, PRICING.pipelines.freeTransformGb.value);
	add(
		"Pipelines transform",
		billableTransform,
		"GB",
		billableTransform * PRICING.pipelines.sqlTransformGb.value,
	);
	const billableSink = over(m.pipelines_sink_gb, PRICING.pipelines.freeSinkGb.value);
	add(
		"Pipelines sink (Parquet)",
		billableSink,
		"GB",
		billableSink * PRICING.pipelines.sinkGbParquet.value,
	);

	// --- R2 and the catalog ---
	// R2's storage and operations are billed rounded up to a whole unit; the catalog's as used.
	const r2Rounds = PRICING.r2.roundsUp.value;
	const billableStorage = billable(m.r2_stored_gb, 10, 1, r2Rounds);
	add("R2 storage", billableStorage, "GB-month", billableStorage * PRICING.r2.storageGbMonth.value);
	const billableClassA = billable(m.r2_class_a_ops, 1e6, 1e6, r2Rounds);
	add(
		"R2 Class A",
		billableClassA,
		"ops",
		(billableClassA / 1e6) * PRICING.r2.classAPerMillion.value,
	);
	const billableClassB = billable(m.r2_class_b_ops, 10e6, 1e6, r2Rounds);
	add(
		"R2 Class B",
		billableClassB,
		"ops",
		(billableClassB / 1e6) * PRICING.r2.classBPerMillion.value,
	);
	const billableCatalog = over(m.catalog_ops, 1e6);
	add(
		"R2 Data Catalog ops",
		billableCatalog,
		"ops",
		(billableCatalog / 1e6) * PRICING.r2.dataCatalogPerMillionOps.value,
	);
	const billableCompactionGb = over(m.compaction_gb, 10);
	add(
		"Compaction data",
		billableCompactionGb,
		"GB",
		billableCompactionGb * PRICING.r2.compactionPerGb.value,
	);
	const billableCompactionObjects = over(m.compaction_objects, 1e6);
	add(
		"Compaction objects",
		billableCompactionObjects,
		"objects",
		(billableCompactionObjects / 1e6) * PRICING.r2.compactionPerMillionObjects.value,
	);

	// --- R2 SQL: the cost question ---
	// Every query is billed at a 10 MB floor, which dominates when a dashboard
	// fires many small queries. Charging the floor per query, then the excess,
	// is the only way to get this right.
	const flooredScanGb = Math.max(
		m.r2_sql_scanned_gb,
		(m.r2_sql_queries * PRICING.r2Sql.minimumBilledPerQueryMb.value) / 1024,
	);
	const billableScan = over(flooredScanGb, PRICING.r2Sql.freeGbPerMonth.value);
	add(
		"R2 SQL scanned",
		billableScan,
		"GB",
		(billableScan / 1024) * PRICING.r2Sql.perTbScanned.value,
	);

	if (m.r2_sql_queries === 0) {
		unmeasured.push("R2 SQL query volume — no queries were run, so read cost is unproven");
	}
	if (m.worker_cpu_ms === 0) {
		unmeasured.push("Workers CPU time — not captured by this run");
	}
	if (m.compaction_gb === 0 && m.pipelines_sink_gb > 0) {
		unmeasured.push("Compaction — not measured, and it is not optional at this volume");
	}

	const total = lines.reduce((sum, line) => sum + line.usd, 0);
	return {
		lines,
		total_usd: total,
		usd_per_million_events:
			m.events_per_month > 0 ? (total / m.events_per_month) * 1e6 : Number.NaN,
		unmeasured,
	};
}

/** The comparison that motivates the project. PostHog list prices, verified 2026-09-13, and unchanged in its live billing API on 2026-10-01. */
export const POSTHOG_LIST_USD: ReadonlyArray<{
	events: number;
	anonymous: number;
	identified: number;
}> = [
	{ events: 10e6, anonymous: 324, identified: 1080 },
	{ events: 50e6, anonymous: 1528, identified: 3893 },
	{ events: 100e6, anonymous: 2618, identified: 5713 },
	{ events: 250e6, anonymous: 4868, identified: 8518 },
];

/** A price in tiers: each tier's units at its rate, as PostHog's billing works one out. */
export interface Tier {
	/** The last unit at this rate; null for every unit after. */
	upTo: number | null;
	usd: number;
}

/** What `units` cost in `tiers`. */
export function tiered(units: number, tiers: readonly Tier[]): number {
	let total = 0;
	let from = 0;
	for (const tier of tiers) {
		if (units <= from) break;
		const to = tier.upTo ?? Number.POSITIVE_INFINITY;
		total += (Math.min(units, to) - from) * tier.usd;
		from = to;
	}
	return total;
}

/**
 * PostHog's list prices for each product Plovent now has, from its billing
 * API (`billing.posthog.com/api/products-v2?plan=standard`) on 2026-10-03,
 * each product's paid plan; batch exports are the realtime destinations'
 * addon. `productAnalytics` gives back `POSTHOG_LIST_USD`'s anonymous prices,
 * and with `identifiedEvents` (its `enhanced_persons` addon, read 2026-10-04)
 * its identified ones, which checks the reading (`posthogAnalyticsUsd`).
 */
export const POSTHOG_PRODUCTS = {
	productAnalytics: {
		unit: "event",
		tiers: [
			{ upTo: 1_000_000, usd: 0 },
			{ upTo: 2000000, usd: 0.00005 },
			{ upTo: 15000000, usd: 0.0000343 },
			{ upTo: 50000000, usd: 0.0000295 },
			{ upTo: 100000000, usd: 0.0000218 },
			{ upTo: 250000000, usd: 0.000015 },
			{ upTo: null, usd: 0.000009 },
		],
	},
	identifiedEvents: {
		unit: "identified event",
		tiers: [
			{ upTo: 1_000_000, usd: 0 },
			{ upTo: 2000000, usd: 0.000198 },
			{ upTo: 15000000, usd: 0.0000697 },
			{ upTo: 50000000, usd: 0.000036 },
			{ upTo: 100000000, usd: 0.0000146 },
			{ upTo: 250000000, usd: 0.0000037 },
			{ upTo: null, usd: 0.000001 },
		],
	},
	sessionReplay: {
		unit: "recording",
		tiers: [
			{ upTo: 5000, usd: 0 },
			{ upTo: 15000, usd: 0.005 },
			{ upTo: 50000, usd: 0.0035 },
			{ upTo: 150000, usd: 0.002 },
			{ upTo: 500000, usd: 0.0017 },
			{ upTo: null, usd: 0.0015 },
		],
	},
	realtimeDestinations: {
		unit: "trigger event",
		tiers: [
			{ upTo: 10000, usd: 0 },
			{ upTo: 50000, usd: 0.0005 },
			{ upTo: 100000, usd: 0.0003 },
			{ upTo: 1_000_000, usd: 0.00015 },
			{ upTo: 10000000, usd: 0.0001 },
			{ upTo: 100000000, usd: 0.00005 },
			{ upTo: null, usd: 0.000025 },
		],
	},
	batchExports: {
		unit: "row",
		tiers: [
			{ upTo: 1_000_000, usd: 0 },
			{ upTo: 10000000, usd: 0.000015 },
			{ upTo: 50000000, usd: 0.000005 },
			{ upTo: 100000000, usd: 0.0000025 },
			{ upTo: null, usd: 0.00000125 },
		],
	},
	dataWarehouse: {
		unit: "row synced",
		tiers: [
			{ upTo: 1_000_000, usd: 0 },
			{ upTo: 10000000, usd: 0.000015 },
			{ upTo: 25000000, usd: 0.00001 },
			{ upTo: 50000000, usd: 0.000008 },
			{ upTo: 100000000, usd: 0.000005 },
			{ upTo: 1000000000, usd: 0.000002 },
			{ upTo: null, usd: 0.000001 },
		],
	},
	errorTracking: {
		unit: "exception",
		tiers: [
			{ upTo: 100000, usd: 0 },
			{ upTo: 325000, usd: 0.00037 },
			{ upTo: 10000000, usd: 0.00014 },
			{ upTo: null, usd: 0.000115 },
		],
	},
	logs: {
		unit: "MB ingested",
		tiers: [
			{ upTo: 10000, usd: 0 },
			{ upTo: 300000, usd: 0.00025 },
			{ upTo: null, usd: 0.00015 },
		],
	},
} as const satisfies Record<string, { unit: string; tiers: readonly Tier[] }>;

/**
 * PostHog's product analytics price for `events` a month: every event at the
 * anonymous rate, and identified ones the addon's on top.
 */
export function posthogAnalyticsUsd(events: number, identified: boolean): number {
	const anonymous = tiered(events, POSTHOG_PRODUCTS.productAnalytics.tiers);
	return identified
		? anonymous + tiered(events, POSTHOG_PRODUCTS.identifiedEvents.tiers)
		: anonymous;
}

export function formatEstimate(m: Measured, cost: CostEstimate): string {
	const rows = cost.lines
		.filter((line) => line.usd > 0)
		.map(
			(line) => `| ${line.label} | ${fmt(line.billable)} ${line.unit} | $${line.usd.toFixed(2)} |`,
		)
		.join("\n");

	const posthog = POSTHOG_LIST_USD.find((p) => p.events === m.events_per_month);
	const comparison = posthog
		? `\nPostHog list at ${fmt(m.events_per_month)} events/month: ` +
			`$${posthog.anonymous} anonymous, $${posthog.identified} identified.\n`
		: "";

	const gaps =
		cost.unmeasured.length > 0
			? `\n**Not measured** (excluded from the total, so the total is a floor):\n${cost.unmeasured
					.map((u) => `- ${u}`)
					.join("\n")}\n`
			: "";

	return `### ${fmt(m.events_per_month)} events/month

| Line | Billable | Cost |
|---|---|---|
${rows}
| **Total** | | **$${cost.total_usd.toFixed(2)}** |

$${cost.usd_per_million_events.toFixed(2)} per million events.
${comparison}${gaps}`;
}

function fmt(n: number): string {
	return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
