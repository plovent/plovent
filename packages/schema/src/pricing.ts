/**
 * Cloudflare list prices, as constants, so the benchmark resolves measured
 * resource counts into dollars instead of hand-waving.
 *
 * Every number carries its source and the date it was checked. Nothing in here
 * is an estimate: if a price could not be verified it is `null` and the cost
 * model reports it as a gap rather than guessing. That distinction is the whole
 * point — the original research's cost model failed precisely because it mixed
 * verified inputs with unverified assumptions.
 */

export interface Price<T = number> {
	value: T;
	unit: string;
	source: string;
	checked: string;
}

const CHECKED = "2026-09-17";

function p(value: number, unit: string, source: string): Price {
	return { value, unit, source, checked: CHECKED };
}

const WORKERS = "https://developers.cloudflare.com/workers/platform/pricing/";
/** Cloudflare's notice of Observability's volume pricing, emailed November 2026, from December 1. */
const OBSERVABILITY = "https://developers.cloudflare.com/workers/observability/";
const R2 = "https://developers.cloudflare.com/r2/pricing/";
/** R2 Standard storage at $0.0185, announced 2026-12-08: new pay-as-you-go subscriptions from 2027-01-01, existing ones from 2027-03-15. */
const R2_STORAGE_2027 =
	"https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/";
const R2_SQL = "https://developers.cloudflare.com/r2-sql/platform/pricing/";
const PIPELINES = "https://developers.cloudflare.com/pipelines/platform/pricing/";
const DO = "https://developers.cloudflare.com/durable-objects/platform/pricing/";
const WORKERS_AI = "https://developers.cloudflare.com/workers-ai/platform/pricing/";
const QUEUES = "https://developers.cloudflare.com/queues/platform/pricing/";
const WORKFLOWS = "https://developers.cloudflare.com/workflows/reference/pricing/";
const CONTAINERS = "https://developers.cloudflare.com/containers/pricing/";

/** The prices of what the features built since read, checked later than the rest. */
function later(value: number, unit: string, source: string): Price {
	return { value, unit, source, checked: "2026-10-03" };
}
const BROWSER_RUN = "https://developers.cloudflare.com/browser-run/pricing/";
function browser(value: number, unit: string): Price {
	return { value, unit, source: BROWSER_RUN, checked: "2026-11-14" };
}

/**
 * Billable use — past the free allowance — rounded up to the next billing
 * unit before the rate applies: a million and one operations billed as two
 * million. Only R2's and Durable Objects' pricing pages say they bill so; the
 * rest, and Cloudflare's billing policy, say nothing of it.
 */
function roundsUp(source: string): Price<boolean> {
	return {
		value: true,
		unit: "billable use rounded up to the next billing unit",
		source,
		checked: "2026-10-03",
	};
}

export const PRICING = {
	workers: {
		planMonthly: p(5, "USD/month", WORKERS),
		includedRequests: p(10_000_000, "requests/month", WORKERS),
		perMillionRequests: p(0.3, "USD/million requests", WORKERS),
		/** Duration is not billed; CPU time is. Decoding and normalizing lands here. */
		includedCpuMs: p(30_000_000, "CPU-ms/month", WORKERS),
		perMillionCpuMs: p(0.02, "USD/million CPU-ms", WORKERS),
	},

	/**
	 * Observability from 2026-12-01: Workers Logs and Traces, Containers logs,
	 * Issues and the rest by GB ingested and GB-month stored, allowances shared
	 * across them. Before, Workers Logs were $0.60 a million events past 20M.
	 */
	observability: {
		includedIngestedGb: p(50, "GB/month", OBSERVABILITY),
		perGbIngested: p(0.25, "USD/GB ingested", OBSERVABILITY),
		includedStoredGbMonths: p(10, "GB-month", OBSERVABILITY),
		perGbMonthStored: p(0.1, "USD/GB-month stored", OBSERVABILITY),
		/** Workers Logs are kept seven days on a paid plan. */
		retentionDays: p(7, "days", OBSERVABILITY),
	},

	/**
	 * The ingest spine's biggest unknown. One DO touch per identified event is
	 * the line the original cost model excluded; `bench` measures the real
	 * touch ratio, and these prices turn it into money.
	 */
	durableObjects: {
		perMillionRequests: p(0.15, "USD/million requests", DO),
		perMillionGbSeconds: p(12.5, "USD/million GB-s", DO),
		sqliteStorageGbMonth: p(0.2, "USD/GB-month", DO),
		sqliteRowsReadPerMillion: p(0.001, "USD/million rows read", DO),
		sqliteRowsWrittenPerMillion: p(1.0, "USD/million rows written", DO),
		/** Each meter: 500,000 GB-s past the allowance is billed as 1,000,000. */
		roundsUp: roundsUp(DO),
	},

	pipelines: {
		ingestGb: p(0, "USD/GB — streams are unlimited and free", PIPELINES),
		sqlTransformGb: p(0.04, "USD/GB after 50 GB free", PIPELINES),
		sinkGbJson: p(0.03, "USD/GB after 50 GB free", PIPELINES),
		sinkGbParquet: p(0.06, "USD/GB after 50 GB free — Iceberg lands here", PIPELINES),
		freeTransformGb: p(50, "GB/month", PIPELINES),
		freeSinkGb: p(50, "GB/month", PIPELINES),
		/** Sink egress is measured uncompressed, so JSON blobs cost their full size. */
		sinkMeasuredUncompressed: true,
	},

	r2: {
		storageGbMonth: {
			value: 0.0185,
			unit: "USD/GB-month (was 0.015 until the 2027 change)",
			source: R2_STORAGE_2027,
			checked: "2026-12-14",
		},
		classAPerMillion: p(4.5, "USD/million Class A operations", R2),
		classBPerMillion: p(0.36, "USD/million Class B operations", R2),
		egressGb: p(0, "USD/GB — no egress fees", R2),
		dataCatalogPerMillionOps: p(9.0, "USD/million operations after 1M free", R2),
		/**
		 * Not optional in practice. A 60s roll interval produces thousands of small
		 * files a day, and R2 SQL then pays to scan all of them — twice, once in
		 * bytes scanned and once in Class B operations.
		 */
		compactionPerGb: p(0.005, "USD/GB after 10 GB free", R2),
		compactionPerMillionObjects: p(2.0, "USD/million objects after 1M free", R2),
		/** Storage and operations: 1.1 GB-month is billed as 2. The catalog's own page says nothing of it. */
		roundsUp: roundsUp(R2),
	},

	/** The cost question. Query cost, not ingest, decides whether this works. */
	r2Sql: {
		perTbScanned: p(2.5, "USD/TB scanned", R2_SQL),
		freeGbPerMonth: p(10, "GB/month", R2_SQL),
		minimumBilledPerQueryMb: p(10, "MB minimum billed per query", R2_SQL),
		/** Bytes scanned are compressed on-disk Parquet, not decoded rows. */
		scannedBytesAreCompressed: true,
	},

	workersAi: {
		perThousandNeurons: p(0.011, "USD/1000 Neurons", WORKERS_AI),
		freeNeuronsPerDay: p(10_000, "Neurons/day", WORKERS_AI),
	},

	/** Destinations' invocations: written, read and acknowledged, each an operation. */
	queues: {
		includedOperations: later(1_000_000, "operations/month", QUEUES),
		perMillionOperations: later(0.4, "USD/million operations", QUEUES),
		/** Each 64 KB of a message written, read or deleted counts as one. */
		operationBytes: later(65_536, "bytes an operation", QUEUES),
	},

	/**
	 * Batch exports' runs, imports' syncs and alerts' checks. Requests and CPU as
	 * Workers'; steps billed apart, retries not counted.
	 */
	workflows: {
		includedSteps: later(500_000, "steps/month", WORKFLOWS),
		perHundredThousandSteps: later(0.8, "USD/100,000 steps", WORKFLOWS),
		includedStorageGbMonth: later(1, "GB-month", WORKFLOWS),
		storageGbMonth: later(0.2, "USD/GB-month", WORKFLOWS),
	},

	/** The daily job: Spark on a `standard-2` (1 vCPU, 6 GiB). */
	containers: {
		includedMemoryGibHours: later(25, "GiB-hours/month", CONTAINERS),
		perGibSecond: later(0.0000025, "USD/GiB-second", CONTAINERS),
		includedVcpuMinutes: later(375, "vCPU-minutes/month", CONTAINERS),
		perVcpuSecond: later(0.00002, "USD/vCPU-second", CONTAINERS),
	},

	/**
	 * A proposed slot variant's gates (API.md §5.52), and v3 replay
	 * rasterization (unmeasured, DESIGN.md §6). Browser hours are each day's
	 * seconds summed over the month, the total rounded to the nearest whole
	 * hour (1,800 s or more up) before the allowance; concurrency is each
	 * day's peak, averaged over the month. Re-checked 2026-11-14.
	 */
	browserRun: {
		includedHoursPerMonth: browser(10, "browser-hours/month"),
		perBrowserHour: browser(0.09, "USD/browser-hour"),
		includedConcurrentBrowsers: browser(10, "concurrent browsers, averaged monthly"),
		perExtraConcurrentBrowser: browser(2.0, "USD/concurrent browser"),
	},
} as const;

/** Prices below this confidence threshold must not be reported as fact. */
export const UNVERIFIED: readonly string[] = [
	// Populated by the cost model when a lookup returns a null price.
];
