/**
 * Cloudflare's bill for a month, from what the month used, as Cloudflare
 * works one out: each meter's use past its free allowance at its list price,
 * rounded up to a whole billing unit first where the product's pricing page
 * says it bills so — R2's storage and operations, and Durable Objects'
 * requests (`roundsUp` in `PRICING`) — or to the nearest one where it says
 * so — Browser Run's month of browser time, to the nearest hour, before its
 * allowance (`roundsTotalTo`) — or where Cloudflare's invoice does:
 * Workers requests and CPU, and Queues' operations, each a whole million past
 * the allowance on invoice IN-86595395 (October 2026). The others bill what
 * was used.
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
	/** The month's whole use rounded to the nearest multiple of this, half up, before the allowance. */
	roundsTotalTo?: number;
}

const {
	workers,
	durableObjects,
	pipelines,
	r2,
	r2Sql,
	queues,
	workflows,
	containers,
	observability,
	browserRun,
} = PRICING;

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
		roundsUp: true,
	},
	workerCpuMs: {
		line: "Workers",
		included: workers.includedCpuMs.value,
		unit: 1e6,
		price: workers.perMillionCpuMs.value,
		roundsUp: true,
	},
	// Observability's volume pricing from 2026-12-01: what the logs ingest, and keep.
	logIngestedGb: {
		line: "Workers Logs",
		included: observability.includedIngestedGb.value,
		unit: 1,
		price: observability.perGbIngested.value,
		roundsUp: false,
	},
	logStoredGbMonths: {
		line: "Workers Logs",
		included: observability.includedStoredGbMonths.value,
		unit: 1,
		price: observability.perGbMonthStored.value,
		roundsUp: false,
	},
	objectRequests: {
		line: "Durable Object requests",
		included: 1e6,
		unit: 1e6,
		price: durableObjects.perMillionRequests.value,
		roundsUp: durableObjects.roundsUp.value,
	},
	// Wall-clock time an object is in memory, at 128 MB each, concurrent
	// requests sharing it: 0.128 GB-s a second.
	objectGbSeconds: {
		line: "Durable Object duration",
		included: 400_000,
		unit: 1e6,
		price: durableObjects.perMillionGbSeconds.value,
		roundsUp: durableObjects.roundsUp.value,
	},
	objectRowsRead: {
		line: "Durable Object rows",
		included: 25e9,
		unit: 1e6,
		price: durableObjects.sqliteRowsReadPerMillion.value,
		roundsUp: durableObjects.roundsUp.value,
	},
	// Indexes count: a row written to a table with two indexes is three.
	objectRowsWritten: {
		line: "Durable Object rows",
		included: 50e6,
		unit: 1e6,
		price: durableObjects.sqliteRowsWrittenPerMillion.value,
		roundsUp: durableObjects.roundsUp.value,
	},
	objectStoredGbMonths: {
		line: "Durable Object storage",
		included: 5,
		unit: 1,
		price: durableObjects.sqliteStorageGbMonth.value,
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
		roundsUp: true,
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
	// Browser Run (a proposed slot variant's gates, API.md §5.52): its browser
	// time in seconds, the month's total rounded to the nearest hour (1,800 s
	// or more up) and then past the allowance; and its concurrent browsers,
	// each day's peak averaged over the month, billed as used.
	browserSeconds: {
		line: "Browser Run",
		included: browserRun.includedHoursPerMonth.value * 3600,
		unit: 3600,
		price: browserRun.perBrowserHour.value,
		roundsUp: false,
		roundsTotalTo: 3600,
	},
	browserConcurrency: {
		line: "Browser Run",
		included: browserRun.includedConcurrentBrowsers.value,
		unit: 1,
		price: browserRun.perExtraConcurrentBrowser.value,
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
		const whole = meter.roundsTotalTo
			? Math.floor(used / meter.roundsTotalTo + 0.5) * meter.roundsTotalTo
			: used;
		const usd =
			(billable(whole, meter.included, meter.unit, meter.roundsUp) / meter.unit) * meter.price;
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

/**
 * A proposed slot variant's gates (API.md §5.52): one Browser Run session
 * loading the page four times (control and variant at desktop and mobile),
 * each load, a second's settling, axe and two screenshots about five
 * seconds, and the session's start about five more; three loads fewer
 * seconds where the control's renders, kept six hours, are reused. Modelled
 * from the gates' own limits and a local Chromium's timings, not measured on
 * Browser Run.
 */
export const PROPOSAL_BROWSER_SECONDS = { cold: 25, controlReused: 15 } as const;

/** Screenshots a proposal keeps, about 200 KB each: the viewport and the slot, each arm at each viewport. */
const PROPOSAL_SHOTS = 8;
const SHOT_GB = 0.0002;

/**
 * What `proposals` gated proposals use in a month, `reused` of them with the
 * control's renders kept: browser seconds, one browser at a time (each day's
 * peak 1), and the screenshots written (a head and a put each) and kept.
 */
export function proposalUse(proposals: number, reused = 0): Use {
	const cold = proposals - reused;
	return {
		browserSeconds:
			cold * PROPOSAL_BROWSER_SECONDS.cold + reused * PROPOSAL_BROWSER_SECONDS.controlReused,
		browserConcurrency: proposals > 0 ? 1 : 0,
		classA: cold * PROPOSAL_SHOTS + reused * (PROPOSAL_SHOTS / 2),
		classB: cold * PROPOSAL_SHOTS + reused * (PROPOSAL_SHOTS / 2),
		storedGbMonths: (cold * PROPOSAL_SHOTS + reused * (PROPOSAL_SHOTS / 2)) * SHOT_GB,
	};
}

/**
 * One daily read of one ad account (API.md §5.64, `@plovent/warehouse/ads`),
 * by platform, as its Workflow runs it: its steps (start, each part, finish;
 * Meta's insights job polled about three times, each poll and the sleep
 * before it a step, counted as steps to be safe), the tables it commits,
 * and its parts' CPU. Each table's commit is about five R2 writes (the data
 * file, the replaced keys' delete file, two manifests and the manifest
 * list), three reads and five catalog operations (found twice, loaded,
 * committed, loaded again); the object answers four requests a run (start,
 * finish, the tables, the alarm) and writes a few rows. The platforms' own
 * requests are subrequests, which Cloudflare does not bill. Modelled from
 * the code, not measured.
 */
export const AD_READ_RUN = {
	google: { steps: 7, tables: 7, cpuMs: 250 },
	meta: { steps: 13, tables: 5, cpuMs: 200 },
	openai: { steps: 5, tables: 6, cpuMs: 150 },
} as const;

/** What `accounts` ad accounts by platform use reading daily for `days`. */
export function adReadUse(
	accounts: Partial<Record<keyof typeof AD_READ_RUN, number>>,
	days = 30,
): Use {
	const use: Use = {};
	for (const [platform, count] of Object.entries(accounts) as Array<
		[keyof typeof AD_READ_RUN, number]
	>) {
		const run = AD_READ_RUN[platform];
		const runs = count * days;
		use.workflowSteps = (use.workflowSteps ?? 0) + runs * run.steps;
		use.workerCpuMs = (use.workerCpuMs ?? 0) + runs * run.cpuMs;
		use.classA = (use.classA ?? 0) + runs * run.tables * 5;
		use.classB = (use.classB ?? 0) + runs * run.tables * 3;
		use.catalogOperations = (use.catalogOperations ?? 0) + runs * run.tables * 5;
		use.objectRequests = (use.objectRequests ?? 0) + runs * 4;
		use.objectRowsWritten = (use.objectRowsWritten ?? 0) + runs * 8;
	}
	return use;
}
