/**
 * The month's model behind `pnpm bench:month` (`month.ts`): the deployment's
 * use at a volume of events, as the ingest lab measured it on Cloudflare
 * (`MEASURED`) and billed as Cloudflare bills it (`bill.ts`), and a dashboard's questions over tables
 * built to the test deployment's measured layout. `month.ts` prints it; the
 * site's price comparison is written from it (`site-prices.ts`).
 *
 * Importing it runs the simulation, `--events` of it (100,000 by default), for
 * the person overrides it makes.
 */

import {
	type DataFile,
	estimateScans,
	funnelQuery,
	MIN_BILLED_BYTES,
	type QueryPlan,
	retentionQuery,
	type TableFiles,
	trendQuery,
} from "@plovent/query";
import { PRICING } from "@plovent/schema";
import { atListPrice, bill, METERS, together, type Use } from "./bill.ts";
import { DEFAULT_PROFILE } from "./generate.ts";
import { simulate } from "./simulate.ts";

const index = process.argv.indexOf("--events");
export const EVENTS = index >= 0 ? Number(process.argv[index + 1]) : 100_000;

// ---------------------------------------------------------------------------
// The inputs, and where each came from.

/**
 * Bytes a row of each column holds, as the test deployment stored them on
 * 2026-10-01: its manifests' column sizes over their rows. Its events are
 * load-generated; `properties` in real traffic is likely larger.
 */
export const EVENTS_LAYOUT: Record<string, number> = {
	__ingest_ts: 0.1,
	event_id: 21.25,
	project_id: 0.02,
	event: 0.39,
	timestamp: 1.07,
	ingested_at: 1.03,
	distinct_id: 1.18,
	person_id: 2.5,
	person_key: 1.55,
	session_id: 1.2,
	window_id: 4.76,
	properties: 20.69,
	person_properties: 3.52,
	person_created_at: 0.43,
	person_mode: 0.1,
	groups: 0.02,
	elements_chain: 0.01,
	lib: 0.02,
	lib_version: 0.02,
	url: 0.46,
	host: 0.06,
	pathname: 0.44,
	referrer: 0.19,
	country: 0.02,
	region: 0.02,
	city: 0.02,
	// As the test deployment's new table stored them on 2026-10-01: its load
	// sent one browser and one OS, and no device type, so taken at the most of them.
	browser: 0.03,
	os: 0.03,
	device_type: 0.03,
	// Not measured: as `referrer`, which holds the same kind of text.
	referring_domain: 0.19,
	utm_source: 0.19,
	utm_medium: 0.19,
	utm_campaign: 0.19,
	utm_term: 0.19,
	utm_content: 0.19,
	decision_id: 0.01,
	sample_interval: 0.01,
};
const ROLLUP_LAYOUT: Record<string, number> = {
	__ingest_ts: 1.23,
	project_id: 0.01,
	day: 0.01,
	person_key: 3.27,
	event: 0.23,
	events: 0.52,
	first_ts: 2.94,
	last_ts: 2.95,
	slice: 0.01,
};
const OVERRIDES_LAYOUT: Record<string, number> = {
	__ingest_ts: 2.69,
	project_id: 0.02,
	distinct_id: 7.65,
	from_person_id: 23.5,
	person_id: 23.5,
	from_person_key: 10.87,
	person_key: 10.87,
	version: 0.02,
	created_at: 4.59,
};
/** Not measured at scale. It cannot matter: the count table's questions bill R2 SQL's minimum. */
const COUNTS_LAYOUT: Record<string, number> = {
	__ingest_ts: 1,
	project_id: 0.1,
	bucket: 1,
	event: 1,
	events: 2,
	slice: 1,
};

/** Compaction's target file (ARCHITECTURE.md §8). */
const FILE_BYTES = 128 * 2 ** 20;
/** Rows a row group holds as compaction writes them: the test deployment's 309,905 rows in three. */
const ROWS_PER_GROUP = 103_000;
/** Events a rollup row holds, compacted daily (`bench/ROLLUP-INGEST.md`). */
const EVENTS_PER_ROLLUP_ROW = 2.4;
/** The count table's rows a day: one per quarter hour and event name, of fifty names. */
const COUNT_ROWS_PER_DAY = 96 * 50;
/** How long the tables are kept: storage, and the overrides every person question reads whole. */
export const MONTHS_KEPT = 12;
/**
 * The daily job's minutes a day on its `standard-2` Container (1 vCPU, 6 GiB):
 * erasures, compactions, expiries. Every deployment runs it, so it is the
 * core's. One run measured 183 s.
 */
export const DAILY_JOB = { minutes: 10, vcpu: 1, gib: 6 } as const;
/** A dashboard's questions a month: the research's figure for an active team (DESIGN.md §5). */
export const QUESTIONS = 22_000;
/**
 * The jobs' own queries an hour, each billed R2 SQL's minimum: the late
 * index's twelve (API.md §3.8), and the hourly jobs' writes and checks of the
 * count, first-seen and rollup tables.
 */
const JOB_QUERIES_PER_HOUR = 20;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-01T12:00:00Z");
const TODAY = Math.floor(NOW / DAY) * DAY;
/** Enough history for the longest window, and the day of arrivals before it. */
const HISTORY_DAYS = 100;

// ---------------------------------------------------------------------------
// Tables, as their manifests would describe them.

type Bounds = { min: number; max: number };

export const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0);

/** One compacted file of `rows` rows, its arrivals and times `[from, to]`. */
function file(layout: Record<string, number>, rows: number, from: number, to: number): DataFile {
	const groups = Math.max(1, Math.ceil(rows / ROWS_PER_GROUP));
	const pages = Math.max(1, Math.ceil(rows / groups / 20_000));
	const columns = Object.fromEntries(
		Object.entries(layout).map(([column, bytes]) => [column, Math.round(bytes * rows)]),
	);
	const width = Object.keys(layout).length;
	// A footer of about 200 bytes a column chunk, and the page index's 47 a page.
	const rest = 200 * width * groups + 47 * width * groups * pages;
	return {
		content: 0,
		file_size: sum(Object.values(columns)) + rest,
		record_count: rows,
		ingest: { min: from, max: to },
		happened: { min: from - 60_000, max: to },
		names: { min: "$autocapture", max: "~" },
		row_groups: groups,
		columns,
	};
}

/**
 * A table of `perDay` rows a day, each day's arrivals compacted into files of
 * `FILE_BYTES`, each file a slice of its day. `bounds` gives a derived
 * table's own columns' bounds.
 */
function daily(
	layout: Record<string, number>,
	perDay: number,
	bounds: (from: number, to: number, day: number) => Record<string, Bounds> = () => ({}),
	days = HISTORY_DAYS,
): TableFiles {
	const rowsPerFile = Math.floor(FILE_BYTES / sum(Object.values(layout)));
	const files: DataFile[] = [];
	const manifests: NonNullable<TableFiles["manifests"]> = [];
	for (let day = TODAY - days * DAY; day <= TODAY; day += DAY) {
		const span = day === TODAY ? NOW - TODAY : DAY;
		const rows = Math.round((perDay * span) / DAY);
		for (let start = 0; start < rows; start += rowsPerFile) {
			const n = Math.min(rowsPerFile, rows - start);
			const from = day + Math.floor((span * start) / rows);
			const to = day + Math.floor((span * (start + n)) / rows) - 1;
			files.push({ ...file(layout, n, from, to), bounds: bounds(from, to, day) });
		}
		manifests.push({ bytes: 8_000, ingest: { min: day, max: day + DAY - 1 } });
	}
	return {
		snapshot_id: "model",
		files,
		list_bytes: 4_000 + 100 * manifests.length,
		manifests,
		order: Object.keys(layout),
	};
}

const hourOf = (ms: number) => Math.floor(ms / HOUR) * HOUR;

export function tablesAt(eventsPerMonth: number, overridesPerEvent: number) {
	const perDay = eventsPerMonth / 30;
	return {
		events: daily(EVENTS_LAYOUT, perDay),
		rollup: daily(ROLLUP_LAYOUT, perDay / EVENTS_PER_ROLLUP_ROW, (from, to, day) => ({
			slice: { min: hourOf(from), max: hourOf(to) },
			day: { min: day, max: day },
			first_ts: { min: from - 60_000, max: to },
		})),
		counts: daily(COUNTS_LAYOUT, COUNT_ROWS_PER_DAY, (from, to) => ({
			slice: { min: hourOf(from), max: hourOf(to) },
			bucket: { min: from - (from % 900_000), max: to - (to % 900_000) },
		})),
		// Every override kept, a day's to each partition: a question reads those
		// from a day before its first arrival on (`overridesSince`).
		person_overrides: daily(
			OVERRIDES_LAYOUT,
			perDay * overridesPerEvent,
			() => ({}),
			MONTHS_KEPT * 30,
		),
	};
}

// ---------------------------------------------------------------------------
// A dashboard's questions: a window running to now, as a dashboard asks it.

function questions(days: number, breakdown: string): Array<[string, QueryPlan]> {
	const window = { from: new Date(TODAY - days * DAY), to: new Date(NOW) };
	const given = { project: "bench", rollup_until: new Date(NOW - HOUR) };
	const base = { window, interval: "day" as const, zone: "UTC", week_start: "sunday" as const };
	const pageviews = { event: "$pageview", math: "total" as const };
	return [
		["pageviews a day", trendQuery({ ...base, series: [pageviews] }, given)],
		["people a day", trendQuery({ ...base, series: [{ event: "$pageview", math: "dau" }] }, given)],
		[
			"a two-step funnel",
			funnelQuery(
				{
					window,
					steps: [{ event: "$pageview" }, { event: "signup" }],
					conversion_window_s: 14 * 86_400,
				},
				given,
			),
		],
		[
			"retention",
			retentionQuery(
				{
					...base,
					total_intervals: Math.min(days, 30),
					target: { event: "$pageview" },
					returning: { event: "$pageview" },
				},
				given,
			),
		],
		[
			`pageviews by ${breakdown}`,
			trendQuery(
				{
					...base,
					series: [pageviews],
					breakdown: {
						parts: [{ property: { type: "event", key: breakdown } }],
						limit: 10,
						hide_other: false,
					},
				},
				given,
			),
		],
	];
}

interface Asked {
	/** What each question reads, by its label. */
	bytes: Record<string, number>;
	/** R2 SQL's charge for the month's questions, its minimum per query applied. */
	billed: number;
	/** Data files opened, for R2's Class B operations. */
	files: number;
}

/** A month of `QUESTIONS`, the shapes asked equally often. */
export function ask(tables: ReturnType<typeof tablesAt>, days: number, breakdown: string): Asked {
	const asked = questions(days, breakdown);
	const bytes: Record<string, number> = {};
	let billed = 0;
	let files = 0;
	for (const [label, plan] of asked) {
		const estimate = estimateScans(plan.scans ?? [], tables);
		if (!estimate) throw new Error(`${label}: a table it reads is not modelled`);
		bytes[label] = estimate.bytes;
		billed += (estimate.billed_bytes * QUESTIONS) / asked.length;
		files += (estimate.files * QUESTIONS) / asked.length;
	}
	return { bytes, billed, files };
}

// ---------------------------------------------------------------------------
// The month's use, measured on Cloudflare.

/**
 * Ingest's use as Cloudflare billed it on the ingest lab, arm d (a queue in
 * front of ingest, the design chosen on 2026-10-30), from its billing
 * analytics (research/lab-runs, `scripts/lab/cost.ts`): lab-20261030192102,
 * 6,535,173 events from 206,250 visitors browsing as plovent-browser batches
 * (browser-mix), and lab-20261030214710, 3,122,383 events each its own
 * request and visitor (browser-arrivals), which splits what a request costs
 * from what a new person does. Every lab visitor was new and made a person.
 */
export const MEASURED = {
	/** Events a capture request carries, as plovent-browser batched browser-mix's visits. */
	eventsPerRequest: 1.72,
	/** Worker invocations a capture request makes: itself, its share of the queue's consumer runs, the rest. */
	workerRequestsPerRequest: 1.085,
	/** Worker CPU, split by the two runs: 2.72 ms an event at 1.72 a request, 4.15 at one. */
	cpuMsPerEvent: 0.73,
	cpuMsPerRequest: 3.42,
	/** The deduplicator's claim and settle, and its objects' time, a request. */
	dedupeCallsPerRequest: 1.95,
	dedupeGbSecondsPerRequest: 0.0037,
	/** The queue in front: each message (a request, under 64 KB) written, read and deleted. */
	queueOperationsPerRequest: 3,
	/** Flags, usage and cookieless objects, an event: calls, rows written and time. */
	otherCallsPerEvent: 0.077,
	otherRowsWrittenPerEvent: 0.041,
	otherGbSecondsPerEvent: 0.00011,
	/** A person's object after its first request: its calls a later request. */
	personCallsPerLaterRequest: 0.11,
	/** A new person: calls, time, rows written (indexes count) and read. */
	personCallsPerNew: 3.45,
	personGbSecondsPerNew: 0.165,
	/**
	 * Rows written as a cell in a pool, as packages/person's cell-size test
	 * counts them: 7.0. The lab billed 9.8 when every person had an object of
	 * its own, which the same count made 12.0 locally, so this is the higher
	 * of the two ways to carry it over.
	 */
	personRowsWrittenPerNew: 7.0,
	personRowsReadPerNew: 59,
	/**
	 * A person's rows kept, as a cell in a pool: 974 bytes, from 10,000 in one
	 * pool's SQLite (packages/person's cell-size test). The lab's PersonDO
	 * namespace held 122,029,260,000 bytes after its ~3.0M visitors when every
	 * person had a database of its own (durableObjectsSqlStorageGroups,
	 * 2026-10-31), 40.5 KB each, which the same test measured as 40,960 bytes:
	 * the local figure stands for Cloudflare's.
	 */
	personStoredBytes: 974,
	/** What Cloudflare billed Pipelines and R2 an event, every stream together. */
	transformBytesPerEvent: 2_040,
	sinkBytesPerEvent: 650,
	classAPerEvent: 0.01,
	classBPerEvent: 0.0024,
} as const;

/**
 * Events a new visitor sends: 10, where the lab's browsing visitors sent 32.
 * A cautious figure, as new visitors are what cost.
 */
export const EVENTS_PER_NEW_VISITOR = 10;

/**
 * Who a visitor is to ingest. `anonymous`: plovent-browser's default
 * (`identified_only`), an anonymous visitor's events personless, their
 * person only looked up, which writes nothing. `identified`: every visitor a
 * person, its database kept as long as the tables.
 */
export type People = "anonymous" | "identified";

const sim = await simulate({ ...DEFAULT_PROFILE, events: EVENTS });
export const perEvent = {
	requests: MEASURED.workerRequestsPerRequest / MEASURED.eventsPerRequest,
	cpuMs: MEASURED.cpuMsPerEvent + MEASURED.cpuMsPerRequest / MEASURED.eventsPerRequest,
	/** Persons made a month, each an event in EVENTS_PER_NEW_VISITOR. */
	newVisitors: 1 / EVENTS_PER_NEW_VISITOR,
	overrides: sim.overrides / sim.events,
};
export const parquetPerEvent =
	sum(Object.values(EVENTS_LAYOUT)) + sum(Object.values(ROLLUP_LAYOUT)) / EVENTS_PER_ROLLUP_ROW;

/** Ingest's use at `volume` events a month, its visitors `people`. */
export function ingesting(volume: number, people: People): Use {
	const requests = volume / MEASURED.eventsPerRequest;
	const visitors = volume * perEvent.newVisitors;
	const identified = people === "identified";
	const personCalls =
		(identified ? MEASURED.personCallsPerNew : 1) * visitors +
		MEASURED.personCallsPerLaterRequest * Math.max(0, requests - visitors);
	return {
		workerRequests: requests * MEASURED.workerRequestsPerRequest,
		workerCpuMs: volume * perEvent.cpuMs,
		queueOperations: requests * MEASURED.queueOperationsPerRequest,
		objectRequests:
			requests * MEASURED.dedupeCallsPerRequest +
			volume * MEASURED.otherCallsPerEvent +
			personCalls,
		objectGbSeconds:
			requests * MEASURED.dedupeGbSecondsPerRequest +
			volume * MEASURED.otherGbSecondsPerEvent +
			// An anonymous visitor's lookup wakes its object as a new person's first write does.
			visitors * MEASURED.personGbSecondsPerNew,
		objectRowsWritten:
			volume * MEASURED.otherRowsWrittenPerEvent +
			(identified ? visitors * MEASURED.personRowsWrittenPerNew : 0),
		objectRowsRead: identified ? visitors * MEASURED.personRowsReadPerNew : 0,
		// The persons of the months kept, on average half of the newest month's.
		objectStoredGbMonths: identified
			? (visitors * (MONTHS_KEPT - 0.5) * MEASURED.personStoredBytes) / 1e9
			: 0,
		pipelineTransformGb: (volume * MEASURED.transformBytesPerEvent) / 1e9,
		pipelineSinkGb: (volume * MEASURED.sinkBytesPerEvent) / 1e9,
		classA: volume * MEASURED.classAPerEvent,
		classB: volume * MEASURED.classBPerEvent,
	};
}

/** Everything but the questions: the same whatever a dashboard asks. */
export function running(volume: number, people: People = "anonymous"): Use {
	const jobSeconds = DAILY_JOB.minutes * 60 * 30;
	return {
		plan: 1,
		...ingesting(volume, people),
		storedGbMonths: (volume * MONTHS_KEPT * parquetPerEvent) / 1e9,
		compactedGb: (volume * parquetPerEvent) / 1e9,
		containerGibSeconds: jobSeconds * DAILY_JOB.gib,
		containerVcpuSeconds: jobSeconds * DAILY_JOB.vcpu,
	};
}

/** The questions' use: R2 SQL's scans, with the jobs', and R2's reads of the files. */
export function asking(asked: Asked): Use {
	return {
		scannedBytes: asked.billed + JOB_QUERIES_PER_HOUR * 24 * 30 * MIN_BILLED_BYTES,
		classB: asked.files,
	};
}

/**
 * The core's catalog operations, not modelled: inside their free allowance
 * at a five-minute roll, so taken as the whole of it, and the features'
 * billed from their first.
 */
export const UNMODELLED: Use = {
	catalogOperations: METERS.catalogOperations.included,
};

/**
 * Workers Logs for `use`: a deployment logs every invocation, its Durable
 * Objects' too (`observability.enabled`, every request sampled). October
 * 2026's invoice billed 93M log events for 91.2M invocations, 1.02 each; 165
 * of plovent-test's, read back from its telemetry on 2026-11-01, averaged
 * 1,058 bytes. Each is kept the paid plan's seven days.
 */
export const LOG_EVENTS_PER_INVOCATION = 1.02;
export const LOG_EVENT_BYTES = 1_058;
export const logged = (use: Use): Use => {
	const ingested =
		(LOG_EVENTS_PER_INVOCATION *
			((use.workerRequests ?? 0) + (use.objectRequests ?? 0)) *
			LOG_EVENT_BYTES) /
		1e9;
	return {
		...use,
		logIngestedGb: (use.logIngestedGb ?? 0) + ingested,
		logStoredGbMonths:
			(use.logStoredGbMonths ?? 0) + (ingested * PRICING.observability.retentionDays.value) / 30,
	};
};

export const billed = (use: Use) => sum(bill(logged(use)).values());

/** Each allowance the core draws on: its meter, its name, its unit, and what an event uses of it. */
export const ALLOWANCES: Array<[keyof typeof METERS, string, string, number]> = [
	...(
		[
			["workerRequests", "Workers requests", "requests"],
			["workerCpuMs", "Workers CPU", "CPU-ms"],
			["queueOperations", "Queues", "operations"],
			["logIngestedGb", "Workers Logs, ingested", "GB"],
			["objectRequests", "Durable Object requests", "requests"],
			["objectGbSeconds", "Durable Object duration", "GB-s"],
			["objectRowsWritten", "Durable Object rows written", "rows"],
			["pipelineTransformGb", "Pipelines, transform", "GB"],
			["pipelineSinkGb", "Pipelines, sink", "GB"],
			["classA", "R2 writes", "operations"],
		] as const
	).map(
		([meter, name, unit]) =>
			[meter, name, unit, (logged(ingesting(1e6, "anonymous"))[meter] ?? 0) / 1e6] as [
				keyof typeof METERS,
				string,
				string,
				number,
			],
	),
	[
		"storedGbMonths",
		`R2 storage, ${MONTHS_KEPT} months kept`,
		"GB-months",
		(MONTHS_KEPT * parquetPerEvent) / 1e9,
	],
	["compactedGb", "Compaction", "GB", parquetPerEvent / 1e9],
];
/**
 * Ingest and a year's storage of a million events past every allowance, at
 * list price: what a deployment's budget counts each stored event at
 * (`pnpm bench:prices` writes it into @plovent/schema's `event-cost.gen.ts`).
 */
export const USD_PER_MILLION_EVENTS = atListPrice(
	Object.fromEntries(ALLOWANCES.map(([meter, , , use]) => [meter, use * 1e6])),
);

/** The core's month at `volume`, its questions over `days` windows: the tables' Total. */
export function core(volume: number, days: number, people: People = "anonymous"): number {
	const asked = ask(tablesAt(volume, perEvent.overrides), days, "$browser");
	return billed(together(running(volume, people), asking(asked)));
}
