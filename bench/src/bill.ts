/**
 * Cloudflare's bill for a month, from what the month used, as Cloudflare
 * works one out: each meter's use past its free allowance at its list price,
 * rounded up to a whole billing unit first where the product's pricing page
 * says it bills so — R2's storage and operations, and Durable Objects'
 * requests (`roundsUp` in `PRICING`). The others say nothing of rounding, and
 * bill what was used.
 *
 * The allowances are the account's, each taken once from the whole month, and
 * each meter rounds once: a bill is worked out from everything used together,
 * never added up from parts billed apart.
 */

import { PRICING } from "@plovent/schema";

export interface Meter {
	/** The bill's line it adds to. */
	line: string;
	/** What a month is given free, in the meter's own measure. */
	included: number;
	/** What its price buys: a million requests, a GB. */
	unit: number;
	price: number;
	/** Use past the allowance rounded up to a whole `unit` before the price applies. */
	roundsUp: boolean;
}

const { workers, durableObjects, pipelines, r2, r2Sql, queues, workflows, containers } = PRICING;

/** Every meter a month here uses, each in the measure it is metered in. */
export const METERS = {
	plan: {
		line: "Workers",
		included: 0,
		unit: 1,
		price: workers.planMonthly.value,
		roundsUp: false,
	},
	workerRequests: {
		line: "Workers",
		included: workers.includedRequests.value,
		unit: 1e6,
		price: workers.perMillionRequests.value,
		roundsUp: false,
	},
	workerCpuMs: {
		line: "Workers",
		included: workers.includedCpuMs.value,
		unit: 1e6,
		price: workers.perMillionCpuMs.value,
		roundsUp: false,
	},
	objectRequests: {
		line: "Durable Object requests",
		included: 1e6,
		unit: 1e6,
		price: durableObjects.perMillionRequests.value,
		roundsUp: durableObjects.roundsUp.value,
	},
	// Metered on the JSON each stream is sent. Every pipeline runs a SQL
	// statement into its sink, so both apply, each with its own free 50 GB.
	pipelineTransformGb: {
		line: "Pipelines",
		included: pipelines.freeTransformGb.value,
		unit: 1,
		price: pipelines.sqlTransformGb.value,
		roundsUp: false,
	},
	pipelineSinkGb: {
		line: "Pipelines",
		included: pipelines.freeSinkGb.value,
		unit: 1,
		price: pipelines.sinkGbParquet.value,
		roundsUp: false,
	},
	storedGbMonths: {
		line: "R2 storage",
		included: 10,
		unit: 1,
		price: r2.storageGbMonth.value,
		roundsUp: r2.roundsUp.value,
	},
	classA: {
		line: "R2 Class A",
		included: 1e6,
		unit: 1e6,
		price: r2.classAPerMillion.value,
		roundsUp: r2.roundsUp.value,
	},
	classB: {
		line: "R2 Class B",
		included: 10e6,
		unit: 1e6,
		price: r2.classBPerMillion.value,
		roundsUp: r2.roundsUp.value,
	},
	catalogOperations: {
		line: "Catalog operations",
		included: 1e6,
		unit: 1e6,
		price: r2.dataCatalogPerMillionOps.value,
		roundsUp: false,
	},
	compactedGb: {
		line: "Compaction",
		included: 10,
		unit: 1,
		price: r2.compactionPerGb.value,
		roundsUp: false,
	},
	scannedBytes: {
		line: "R2 SQL",
		included: r2Sql.freeGbPerMonth.value * 1e9,
		unit: 1e12,
		price: r2Sql.perTbScanned.value,
		roundsUp: false,
	},
	queueOperations: {
		line: "Queues",
		included: queues.includedOperations.value,
		unit: 1e6,
		price: queues.perMillionOperations.value,
		roundsUp: false,
	},
	workflowSteps: {
		line: "Workflows",
		included: workflows.includedSteps.value,
		unit: 1e5,
		price: workflows.perHundredThousandSteps.value,
		roundsUp: false,
	},
	containerGibSeconds: {
		line: "Containers",
		included: containers.includedMemoryGibHours.value * 3600,
		unit: 1,
		price: containers.perGibSecond.value,
		roundsUp: false,
	},
	containerVcpuSeconds: {
		line: "Containers",
		included: containers.includedVcpuMinutes.value * 60,
		unit: 1,
		price: containers.perVcpuSecond.value,
		roundsUp: false,
	},
} as const satisfies Record<string, Meter>;

/** What a month used of each meter. */
export type Use = Partial<Record<keyof typeof METERS, number>>;

const entries = (use: Use) => Object.entries(use) as Array<[keyof typeof METERS, number]>;

/** Uses added together. */
export function together(...uses: Use[]): Use {
	const all: Use = {};
	for (const use of uses) {
		for (const [meter, used] of entries(use)) all[meter] = (all[meter] ?? 0) + used;
	}
	return all;
}

/**
 * `used` past `included`, rounded up to a whole `unit` where the meter rounds.
 * A use modelled in floating point can land a hair past a whole unit, which no
 * meter would count, so a billionth of a unit is let go first.
 */
export function billable(used: number, included: number, unit: number, roundsUp: boolean): number {
	const past = Math.max(0, used - included);
	return roundsUp ? Math.max(0, Math.ceil(past / unit - 1e-9)) * unit : past;
}

/** A month's bill by line, from everything it used. */
export function bill(use: Use): Map<string, number> {
	const lines = new Map<string, number>();
	for (const [name, used] of entries(use)) {
		const meter: Meter = METERS[name];
		const usd =
			(billable(used, meter.included, meter.unit, meter.roundsUp) / meter.unit) * meter.price;
		lines.set(meter.line, (lines.get(meter.line) ?? 0) + usd);
	}
	return lines;
}

/** What `use` costs at list price, before the month's allowances and rounding. */
export function atListPrice(use: Use): number {
	let usd = 0;
	for (const [name, used] of entries(use)) {
		const meter: Meter = METERS[name];
		usd += (used / meter.unit) * meter.price;
	}
	return usd;
}
