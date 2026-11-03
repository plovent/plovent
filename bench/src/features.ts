/**
 * What the features built since 2026-10-01 add to a month, each beside
 * PostHog's price for the same use.
 *
 * Their use is not measured: it is a scenario, stated here and scaled with
 * the events a month, each assumption beside its number. Each feature's
 * Cloudflare line is its use at list price, before the free allowances and
 * the rounding, which are the month's and so no one feature's: the month's
 * bill (`bill.ts`) takes them, from the core's use and the features'
 * together. PostHog's are its list prices, its free tiers included, as its
 * bill works them out (`POSTHOG_PRODUCTS`).
 *
 * Left out of both: dashboards, insights, notebooks, annotations and
 * playlists, whose questions the core's question line already prices and
 * which PostHog includes; and metrics, which PostHog does not yet bill.
 */

import { PRICING } from "@plovent/schema";
import { atListPrice, type Use } from "./bill.ts";
import { POSTHOG_PRODUCTS, tiered } from "./cost.ts";

const MB = 1e6;
const GB = 1e9;
const MONTH_HOURS = 24 * 30;

// ---------------------------------------------------------------------------
// The scenario.

/**
 * Recordings a month for each event: a session of about twenty events, one
 * session in ten recorded.
 */
const RECORDINGS_PER_EVENT = 1 / 200;
/**
 * Blocks a recording writes, each request one (REPLAY.md §2): plovent-test's
 * real recordings sent some ten a recorded minute (2026-11-03), so 50 is a
 * recording of PostHog's published median length, about five minutes.
 */
const BLOCKS_PER_RECORDING = 50;
/** A block's summary row, as `session_replay_events` is sent it, uncompressed JSON. */
export const REPLAY_ROW_BYTES = 400;
/**
 * What a recording's block uses, measured on plovent-test on 2026-11-03.
 * Two runs of synthetic posthog-js sessions through `/posthog/s/`, 29,571 and
 * 30,524 blocks, the second's lengths PostHog's published ones (a median of
 * some 5 minutes, a mean of 28): a Worker request each, one R2 write, 0.18
 * calls to its project's usage object, 0.73 console lines. Its CPU and its
 * bytes from the deployment's real recordings, which change more than the
 * synthetic ones did: 35 ms of CPU a block on average, over 430 real requests
 * that week (median 6 ms; the runs' lighter blocks took 4.5), and 54 KB kept
 * a block, gzipped, over 3,484 real blocks, steady from short recordings to
 * long. Real recordings sent some ten blocks a recorded minute, so a
 * five-minute one is about 50.
 */
export const REPLAY_BLOCK = { cpuMs: 35, usageCalls: 0.18, consoleLines: 0.73, bytes: 54_000 };
/** A console line as `console_logs` is sent it, uncompressed JSON. Not measured. */
const CONSOLE_LINE_BYTES = 300;
/** What `blocks` of recordings use, but for what R2 keeps of them. */
export const replayBlocks = (blocks: number): Use => ({
	workerRequests: blocks,
	workerCpuMs: blocks * REPLAY_BLOCK.cpuMs,
	classA: blocks,
	objectRequests: blocks * REPLAY_BLOCK.usageCalls,
	...piped(blocks * (REPLAY_ROW_BYTES + REPLAY_BLOCK.consoleLines * CONSOLE_LINE_BYTES)),
});
/** How long recordings are kept: PostHog's default. */
const REPLAY_RETENTION_DAYS = 30;

/** OpenTelemetry logs a month for each million events. Not measured: a service's chattiness varies widely. */
const LOGS_BYTES_PER_MILLION_EVENTS = 1 * GB;
/** Logs' Parquet against their JSON: what storage keeps. */
const LOGS_COMPRESSION = 5;
/** Logs' default retention here (`LOGS_RETENTION_DAYS`). */
const LOGS_RETENTION_DAYS = 14;

/** Exceptions for each event: one in a thousand. */
const EXCEPTIONS_PER_EVENT = 1 / 1_000;
/** Worker CPU an exception's processing takes: grouping, rules and a cached source map's frames. Not measured. */
const CPU_MS_PER_EXCEPTION = 5;
/**
 * The issues object's rows written and time an exception: the ingest lab's
 * error storm (lab-20261030182214), 71,275 rows and 25.8 GB-s for 97,639
 * events, nearly all exceptions, taken as one row each.
 */
const ROWS_WRITTEN_PER_EXCEPTION = 1;
const GB_SECONDS_PER_EXCEPTION = 0.0003;

/** Events a destination hears: one in twenty, to one webhook. */
const TRIGGERS_PER_EVENT = 1 / 20;
/** Worker CPU an invocation takes: its Hog run and its fetch's bookkeeping. Not measured. */
const CPU_MS_PER_INVOCATION = 2;
/** Queue operations an invocation takes: written, read, acknowledged; under 64 KB. */
const QUEUE_OPERATIONS_PER_INVOCATION = 3;
/** Invocations a batch admits in one object call. */
const INVOCATIONS_PER_ADMISSION = 100;

/** One hourly batch export of every event: four slices an hour, each a query (API.md §5.26). */
const EXPORT_QUERIES_PER_HOUR = 4;
/** A run's steps: start, four slices, a log, the upload and the finish. */
const EXPORT_STEPS_PER_RUN = 8;

/** Rows synced from Stripe a month for each event: a million at 100M events. */
const SYNCED_ROWS_PER_EVENT = 1 / 100;
/** Rows a sync's step reads and commits: twenty of Stripe's pages. */
const SYNCED_ROWS_PER_BATCH = 2_000;
/** R2 writes a batch's commit makes: its data file, manifest, manifest list and table metadata. */
const WRITES_PER_BATCH = 4;
/** Catalog operations a commit makes: the table loaded, and the commit. */
const CATALOG_OPERATIONS_PER_BATCH = 2;
/** A synced row in Parquet. */
const SYNCED_ROW_BYTES = 200;
/** Webhook deliveries Stripe sends a month for each synced row: an object's few events, made, changed, paid. */
const DELIVERIES_PER_SYNCED_ROW = 3;
/** Webhook tables with something delivered every hour, so drained every hour (API.md §5.27). */
const DRAINING_TABLES = 5;
/** A drain's steps: start, claim, read, commit and finish, a batch of up to 500 objects. */
const STEPS_PER_DRAIN = 5;
/** Object calls a drain makes: its start, its claim, its commit's report and its finish. */
const OBJECT_CALLS_PER_DRAIN = 4;
/** R2 writes a drain makes: the reads staged, a data file, a key file, a manifest, a manifest list, the table's metadata. */
const WRITES_PER_DRAIN = 6;

/**
 * Ten alerts, by cadence, and the share of checks that ask Basin SQL rather
 * than the five-minute cache: a real-time alert's checks come every two
 * minutes, so up to three in five find their answer cached (API.md §5.29).
 */
const ALERTS = [
	{ cadence: "real-time", count: 2, checks: 21_600, asked: 0.4 },
	{ cadence: "hourly", count: 3, checks: 720, asked: 1 },
	{ cadence: "daily", count: 5, checks: 30, asked: 1 },
] as const;
/** A check's steps: evaluate, record, notify, and the occasional fourth. */
const STEPS_PER_CHECK = 4;

// ---------------------------------------------------------------------------
// What each uses.

/** Through a pipeline's SQL into its Parquet sink, both metered on the JSON sent. */
export const piped = (bytes: number): Use => ({
	pipelineTransformGb: bytes / GB,
	pipelineSinkGb: bytes / GB,
});
const minimumBilled = PRICING.r2Sql.minimumBilledPerQueryMb.value * MB;

export interface FeatureLine {
	feature: string;
	usage: string;
	/** What it uses of each meter Cloudflare bills. */
	use: Use;
	/** That use at list price, before the month's allowances and rounding. */
	plovent: number;
	/** PostHog's list price for the same; null where PostHog bills nothing for it. */
	posthog: number | null;
}

const count = (n: number) =>
	n >= 1e6
		? `${(n / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })}M`
		: n.toLocaleString("en-US", { maximumFractionDigits: 0 });

/** Exceptions for each event, as the scenario has them: for the site's calculator. */
export const SCENARIO_EXCEPTIONS_PER_EVENT = EXCEPTIONS_PER_EVENT;

/**
 * Each feature's month at `events` a month. `bytesPerEvent` is what Basin SQL
 * reads of an event's columns, from the core's layout. `recordings` is the
 * scenario's, one in 200 events, unless a caller sets its own.
 */
export function featureLines(
	events: number,
	bytesPerEvent: number,
	recordings = events * RECORDINGS_PER_EVENT,
): FeatureLine[] {
	const blocks = recordings * BLOCKS_PER_RECORDING;
	const logsBytes = (events / 1e6) * LOGS_BYTES_PER_MILLION_EVENTS;
	const exceptions = events * EXCEPTIONS_PER_EVENT;
	const triggers = events * TRIGGERS_PER_EVENT;
	const exportQueries = EXPORT_QUERIES_PER_HOUR * MONTH_HOURS;
	// Each query bills its slice's reads, or Basin SQL's minimum where they are less.
	const exportBilled =
		exportQueries * Math.max(minimumBilled, (events * bytesPerEvent) / exportQueries);
	const synced = events * SYNCED_ROWS_PER_EVENT;
	const batches = synced / SYNCED_ROWS_PER_BATCH;
	// Each delivery a Worker request and a note in the imports object; each drain a short Workflow.
	const deliveries = synced * DELIVERIES_PER_SYNCED_ROW;
	const drains = DRAINING_TABLES * MONTH_HOURS;
	const checks = ALERTS.reduce((n, alert) => n + alert.count * alert.checks, 0);
	const asked = ALERTS.reduce((n, alert) => n + alert.count * alert.checks * alert.asked, 0);
	const lines: Array<Omit<FeatureLine, "plovent">> = [
		{
			feature: "Session replay",
			usage: `${count(recordings)} recordings, ${count(blocks)} blocks`,
			use: {
				...replayBlocks(blocks),
				storedGbMonths: (blocks * REPLAY_BLOCK.bytes * (REPLAY_RETENTION_DAYS / 30)) / GB,
			},
			posthog: tiered(recordings, POSTHOG_PRODUCTS.sessionReplay.tiers),
		},
		{
			feature: "Logs",
			usage: `${count(logsBytes / GB)} GB, ${LOGS_RETENTION_DAYS} days kept`,
			use: {
				...piped(logsBytes),
				storedGbMonths: ((logsBytes / LOGS_COMPRESSION) * (LOGS_RETENTION_DAYS / 30)) / GB,
				workerRequests: logsBytes / MB,
			},
			posthog: tiered(logsBytes / MB, POSTHOG_PRODUCTS.logs.tiers),
		},
		{
			feature: "Error tracking",
			usage: `${count(exceptions)} exceptions`,
			use: {
				objectRequests: exceptions,
				objectRowsWritten: exceptions * ROWS_WRITTEN_PER_EXCEPTION,
				objectGbSeconds: exceptions * GB_SECONDS_PER_EXCEPTION,
				workerCpuMs: exceptions * CPU_MS_PER_EXCEPTION,
			},
			posthog: tiered(exceptions, POSTHOG_PRODUCTS.errorTracking.tiers),
		},
		{
			feature: "Destinations",
			usage: `${count(triggers)} invocations`,
			use: {
				queueOperations: triggers * QUEUE_OPERATIONS_PER_INVOCATION,
				workerCpuMs: triggers * CPU_MS_PER_INVOCATION,
				objectRequests: triggers / INVOCATIONS_PER_ADMISSION,
			},
			posthog: tiered(triggers, POSTHOG_PRODUCTS.realtimeDestinations.tiers),
		},
		{
			feature: "Batch export, hourly",
			usage: `${count(events)} rows, ${count(exportQueries)} queries`,
			use: { scannedBytes: exportBilled, workflowSteps: MONTH_HOURS * EXPORT_STEPS_PER_RUN },
			posthog: tiered(events, POSTHOG_PRODUCTS.batchExports.tiers),
		},
		{
			feature: "Stripe import",
			usage: `${count(synced)} rows, ${count(deliveries)} webhook deliveries, ${count(drains)} drains`,
			use: {
				workerRequests: deliveries,
				objectRequests: deliveries + drains * OBJECT_CALLS_PER_DRAIN,
				classA: batches * WRITES_PER_BATCH + drains * WRITES_PER_DRAIN,
				catalogOperations: (batches + drains) * CATALOG_OPERATIONS_PER_BATCH,
				workflowSteps: batches + drains * STEPS_PER_DRAIN,
				storedGbMonths: (synced * SYNCED_ROW_BYTES) / GB,
			},
			posthog: tiered(synced, POSTHOG_PRODUCTS.dataWarehouse.tiers),
		},
		{
			feature: "Alerts, ten",
			usage: `${count(checks)} checks, ${count(asked)} asked`,
			use: {
				workflowSteps: checks * STEPS_PER_CHECK,
				workerRequests: checks,
				scannedBytes: asked * minimumBilled,
			},
			posthog: null,
		},
	];
	return lines.map((line) => ({ ...line, plovent: atListPrice(line.use) }));
}

/** The scenario, said once. */
export const SCENARIO = `A scenario, not measured, scaled with events: one recording in 200 events, of
${BLOCKS_PER_RECORDING} blocks of ${REPLAY_BLOCK.bytes / 1000} KB, kept ${REPLAY_RETENTION_DAYS} days; ${LOGS_BYTES_PER_MILLION_EVENTS / GB} GB of logs a million events, kept
${LOGS_RETENTION_DAYS} days; an exception in a thousand events; one event in twenty to a webhook;
an hourly batch export of every event; a Stripe row synced in 100 events, and
${DELIVERIES_PER_SYNCED_ROW} webhook deliveries a row, ${DRAINING_TABLES} tables drained hourly; ten
alerts (two real-time, three hourly, five daily). Each line here is the feature's use at list price, before the free
allowances and the rounding, which the month's bill takes once, with the core's;
PostHog's with its free tiers, as its bill has them. PostHog bills alerts nowhere
apart. The daily job, which every deployment runs, is billed with the core.`;
