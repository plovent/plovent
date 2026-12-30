/**
 * Generates the Pipelines infrastructure definitions from `packages/schema`,
 * and emits a runnable script that applies them in the right order.
 *
 * This exists because a stream's schema, a pipeline's SQL and a sink's config
 * are all **create-only** on Cloudflare — none can be edited in place, and
 * changing any of them means delete and recreate. Hand-maintained copies of the
 * schema would drift from `Event` silently and be discovered at the worst
 * moment, so they are generated and committed instead.
 *
 * It emits a script rather than running the commands itself: these create
 * billable, immutable resources, and they should be read before they are run.
 *
 * Usage:
 *   node --experimental-strip-types scripts/provision.ts [--bucket NAME] [--products LIST] [--backup [DAYS]] [--location HINT]
 *
 * A parked product's tables are made only where `--products`, or the
 * `PRODUCTS` the Worker is deployed with, offers it (API.md §3.12): by
 * default all twelve products. Their definitions are generated whatever, so
 * offering one later is regenerating with it named and running the steps
 * `provision.sh` then has.
 *
 * `--backup` adds the daily backup's bucket (docs/recovery.md §6),
 * `<bucket>-backup`, with the lifecycle rule that deletes each copy DAYS
 * after it was written: 21 unless given, and at most. `provision.sh
 * --backup-only` then makes it alone, for a deployment made before.
 *
 * `--location` asks R2 to keep both buckets in a region, by its location hint
 * (`LOCATION_HINTS`); unset, Cloudflare places them near where they are
 * first written.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	backupRetentionDays,
	COUNTS_SCHEMA,
	COUNTS_TABLE,
	DEFAULT_BACKUP_RETENTION_DAYS,
	EVENTS_NAMESPACE,
	EVENTS_SCHEMA,
	EVENTS_TABLE,
	FIRSTS_SCHEMA,
	FIRSTS_TABLE,
	REVENUE_EVENTS_SCHEMA,
	REVENUE_EVENTS_TABLE,
	GROUPS_SCHEMA,
	GROUPS_TABLE,
	PERSON_DISTINCT_IDS_SCHEMA,
	PERSON_DISTINCT_IDS_TABLE,
	PERSON_OVERRIDES_SCHEMA,
	PERSON_OVERRIDES_TABLE,
	PERSONS_SCHEMA,
	PERSONS_TABLE,
	CONSOLE_LOGS_SCHEMA,
	CONSOLE_LOGS_TABLE,
	RECORDINGS_SCHEMA,
	HEATMAPS_SCHEMA,
	HEATMAPS_TABLE,
	offers,
	type Product,
	productsOf,
	RECORDINGS_TABLE,
	RETENTION_DAYS,
	type StreamColumn,
	ROLLUP_SCHEMA,
	ROLLUP_TABLE,
	streamSchemaFile,
} from "../packages/schema/src/index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INFRA = join(ROOT, "infra");

/**
 * One stream, sink and pipeline per table. Events are the bulk; overrides are
 * a few rows per merge, persons a row per person write, distinct ids a row
 * per id whose person changed, and groups a row per `$groupidentify` that
 * changed something — each lives apart so that reading it never scans
 * events. All seventeen count against the beta's 20-per-account limits: the
 * loop's ten are made by default, and a parked product's only where offered.
 */
export interface Table {
	table: string;
	schema: readonly StreamColumn[];
	stream: string;
	sink: string;
	pipeline: string;
	schemaFile: string;
	sqlFile: string;
	/** The Worker binding that sends to this stream. */
	binding: string;
	/** The parked products it is made for, any of them offered; none, the loop's, always made. */
	products?: readonly Product[];
}

export const TABLES: Table[] = [
	{
		table: EVENTS_TABLE,
		schema: EVENTS_SCHEMA,
		stream: "plovent_events",
		sink: "plovent_events_sink",
		pipeline: "plovent_events_pipeline",
		schemaFile: "stream-schema.json",
		sqlFile: "pipeline.sql",
		binding: "STREAM",
	},
	{
		table: PERSON_OVERRIDES_TABLE,
		schema: PERSON_OVERRIDES_SCHEMA,
		stream: "plovent_person_overrides",
		sink: "plovent_person_overrides_sink",
		pipeline: "plovent_person_overrides_pipeline",
		schemaFile: "person-overrides-schema.json",
		sqlFile: "person-overrides.sql",
		binding: "OVERRIDES",
	},
	{
		table: PERSONS_TABLE,
		schema: PERSONS_SCHEMA,
		stream: "plovent_persons",
		sink: "plovent_persons_sink",
		pipeline: "plovent_persons_pipeline",
		schemaFile: "persons-schema.json",
		sqlFile: "persons.sql",
		binding: "PERSONS",
	},
	{
		table: PERSON_DISTINCT_IDS_TABLE,
		schema: PERSON_DISTINCT_IDS_SCHEMA,
		stream: "plovent_person_distinct_ids",
		sink: "plovent_person_distinct_ids_sink",
		pipeline: "plovent_person_distinct_ids_pipeline",
		schemaFile: "person-distinct-ids-schema.json",
		sqlFile: "person-distinct-ids.sql",
		binding: "PERSON_DISTINCT_IDS",
		// What a persons batch export reads.
		products: ["batch_exports"],
	},
	{
		table: GROUPS_TABLE,
		schema: GROUPS_SCHEMA,
		stream: "plovent_groups",
		sink: "plovent_groups_sink",
		pipeline: "plovent_groups_pipeline",
		schemaFile: "groups-schema.json",
		sqlFile: "groups.sql",
		binding: "GROUPS",
	},
	{
		// Written by the scheduled rollup job rather than by ingest, so nothing
		// on the request path binds it — but the stream and table have to exist
		// before the first run, and a stream's schema is create-only.
		table: ROLLUP_TABLE,
		schema: ROLLUP_SCHEMA,
		stream: "plovent_person_event_daily",
		sink: "plovent_person_event_daily_sink",
		pipeline: "plovent_person_event_daily_pipeline",
		schemaFile: "person-event-daily-schema.json",
		sqlFile: "person-event-daily.sql",
		binding: "ROLLUP",
	},
	{
		// Written by reconciliation, from the cron, like the rollup's backfill:
		// events per quarter hour, which let a count of events answer in any
		// time zone (`packages/rollup/src/counts.ts`).
		table: COUNTS_TABLE,
		schema: COUNTS_SCHEMA,
		stream: "plovent_event_counts_15m",
		sink: "plovent_event_counts_15m_sink",
		pipeline: "plovent_event_counts_15m_pipeline",
		schemaFile: "event-counts-15m-schema.json",
		sqlFile: "event-counts-15m.sql",
		binding: "COUNTS",
	},
	{
		// Written by reconciliation too: each person's first event of each
		// name, which answers first-time questions without reading all of
		// history (`packages/rollup/src/firsts.ts`).
		table: FIRSTS_TABLE,
		schema: FIRSTS_SCHEMA,
		stream: "plovent_person_event_first",
		sink: "plovent_person_event_first_sink",
		pipeline: "plovent_person_event_first_pipeline",
		schemaFile: "person-event-first-schema.json",
		sqlFile: "person-event-first.sql",
		binding: "FIRSTS",
	},
	{
		// Written by reconciliation too: each of the project's revenue events
		// once, which a person's revenue reads without reading all of
		// history (`packages/rollup/src/revenue.ts`, API.md §5.35).
		table: REVENUE_EVENTS_TABLE,
		schema: REVENUE_EVENTS_SCHEMA,
		stream: "plovent_person_event_revenue",
		sink: "plovent_person_event_revenue_sink",
		pipeline: "plovent_person_event_revenue_pipeline",
		schemaFile: "person-event-revenue-schema.json",
		sqlFile: "person-event-revenue.sql",
		binding: "REVENUE_EVENTS",
		products: ["revenue_analytics"],
	},
	{
		// Written by `/s/`: a summary row for each block of a recording, whose
		// blocks themselves go to R2 under `recordings/` (REPLAY.md §4).
		table: RECORDINGS_TABLE,
		schema: RECORDINGS_SCHEMA,
		stream: "plovent_session_replay_events",
		sink: "plovent_session_replay_events_sink",
		pipeline: "plovent_session_replay_events_pipeline",
		schemaFile: "session-replay-events-schema.json",
		sqlFile: "session-replay-events.sql",
		binding: "RECORDINGS",
	},
	{
		// Written by `/s/` beside them: each block's distinct console lines,
		// which a recordings question searches (REPLAY.md §4).
		table: CONSOLE_LOGS_TABLE,
		schema: CONSOLE_LOGS_SCHEMA,
		stream: "plovent_console_logs",
		sink: "plovent_console_logs_sink",
		pipeline: "plovent_console_logs_pipeline",
		schemaFile: "console-logs-schema.json",
		sqlFile: "console-logs.sql",
		binding: "CONSOLE_LOGS",
	},
	{
		table: HEATMAPS_TABLE,
		schema: HEATMAPS_SCHEMA,
		stream: "plovent_heatmaps",
		sink: "plovent_heatmaps_sink",
		pipeline: "plovent_heatmaps_pipeline",
		schemaFile: "heatmaps-schema.json",
		sqlFile: "heatmaps.sql",
		binding: "HEATMAPS",
	},
];

/** The tables a deployment offering these parked products has made: the loop's, and those any of them needs. */
export function tablesFor(products: ReadonlySet<Product>): Table[] {
	return TABLES.filter(
		(table) => !table.products || table.products.some((product) => offers(products, product)),
	);
}

/**
 * 300 seconds — the sink default, and deliberately not the 60-second minimum.
 *
 * Roll interval decides how many objects the table is spread across, and
 * what that costs was measured (DESIGN.md §4, "Small files are the expensive
 * trap"): every R2 SQL query pays R2
 * Class B operations per file it touches, so a 60-second roll produces five
 * times the files and five times that charge for identical data. Before
 * compaction catches up, the difference is roughly $1,000/month versus
 * $5,100/month at 22k queries — and it is the same either way at 10M events or
 * 250M, because files are produced by the clock rather than by traffic.
 *
 * The cost of 300s is latency to queryable: up to five minutes rather than one.
 * For product analytics that is unremarkable. And the value is immutable once
 * the sink exists, so the conservative choice is the right one.
 */
const ROLL_INTERVAL_SECONDS = 300;

/** The catalog compaction default, and the target `R2-LAYER.md` assumes. */
const COMPACTION_TARGET_MB = 128;

/**
 * How long a table's old snapshots are kept, and so how long anything erased
 * stays in R2 after the daily job has rewritten it out of the live files: a
 * row is gone from the bucket once no snapshot that names its file is left.
 *
 * Expiration is off by default, which keeps every erased row in R2 for ever,
 * reachable by time travel; and its own defaults — 30 days, and the last five
 * snapshots kept whatever their age — would keep an erased person in a table
 * that rarely changes past the month GDPR allows (Article 12(3)). So it is
 * switched on with the last snapshot kept and a week of history: a week of
 * time travel to recover from a bad write, and erased rows gone from R2
 * about a week after the job that erased them — measured on the test
 * deployment as the job's day, plus this, plus one maintenance run of up to
 * two hours. The DPA's timeline states it.
 */
const SNAPSHOT_RETENTION_DAYS = 7;

/**
 * What the ingest queue leaves in the tables' bucket, and the days after
 * which the bucket itself deletes each, should the Worker's own deleting
 * stop: as the installer's release sets them (`scripts/build-release.ts`).
 * An event too big for a queue message is kept until it is ingested, a day
 * past the dead-letter queue's 14 (`SPILL_PREFIX`, ingest-queue.ts); a batch
 * the queue gave up on, which the hourly cron deletes after
 * `DEAD_LETTER_DAYS`, at the most that may be (`DEAD_PREFIX`,
 * `MAX_DEAD_LETTER_DAYS`, dead-letters.ts). Both hold visitors' events as
 * they arrived, their addresses with them.
 */
export const INGEST_EXPIRY = [
	{ id: "ingest-spill", prefix: "ingest/spill/", days: 15 },
	{ id: "ingest-dead", prefix: "ingest/dead/", days: 90 },
] as const;

/**
 * And what the destinations queue leaves there. An event too big for a
 * queue message, kept until its invocation is run, which the consumer then
 * deletes: this deletes one no message names any more, a day past the 4 its
 * queue keeps a message and the 14 its dead-letter queue does, by when it
 * is run or kept whole as a dead message (`DESTINATIONS_SPILL_PREFIX`,
 * @plovent/destinations' dispatch.ts). And the messages the queue gave up
 * on, kept to be queued again, which the hourly cron deletes
 * `DEAD_LETTER_DAYS` after each first died; this at the most that may be,
 * should the cron stop (`DESTINATIONS_DEAD_PREFIX`,
 * destination-dead-letters.ts). Both hold visitors' events as they were to
 * be sent on.
 */
export const DESTINATIONS_EXPIRY = [
	{ id: "destinations-spill", prefix: "destinations/spill/", days: 19 },
	{ id: "destinations-dead", prefix: "destinations/dead/", days: 90 },
] as const;

/** Every rule that deletes what a queue left in the tables' bucket, and what that is. */
const QUEUE_EXPIRY = [
	...INGEST_EXPIRY.map((rule) => ({ ...rule, holds: "visitors' events as they arrived" })),
	...DESTINATIONS_EXPIRY.map((rule) => ({
		...rule,
		holds: "visitors' events as they were to be sent on",
	})),
];

function arg(name: string, fallback: string): string {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const bucket = arg("bucket", "plovent-events");

/** The parked products offered: `--products`, else the `PRODUCTS` the Worker is deployed with. */
export const DEFAULT_PRODUCTS = [
	"surveys",
	"early_access_features",
	"revenue_analytics",
	"warehouse",
	"ai_observability",
	"prompts",
	"evaluations",
	"subscriptions",
	"batch_exports",
	"notebooks",
	"data_modeling",
	"endpoints",
] as const satisfies readonly Product[];
const products = productsOf(arg("products", process.env.PRODUCTS ?? DEFAULT_PRODUCTS.join(",")));

/** What `provision.sh` makes and `verify.sh` checks. `teardown.sh` deletes every table, whatever was made. */
const MADE = tablesFor(products);

/**
 * How many days the daily backup's copies last, `--backup [DAYS]`: 21 where
 * no number follows, and at most 21; null without `--backup`, which makes no
 * backup bucket. Anything else is refused.
 */
export function backupDaysOf(argv: readonly string[]): number | null {
	const at = argv.indexOf("--backup");
	if (at < 0) return null;
	const next = argv[at + 1];
	return backupRetentionDays(next === undefined || next.startsWith("--") ? undefined : next);
}

const BACKUP_DAYS = backupDaysOf(process.argv);

/**
 * R2's location hints, `wrangler r2 bucket create --location`, each by the
 * region Cloudflare names it for. A hint is best effort, not a guarantee, and
 * is honoured only when a bucket of its name is first made: one made before
 * stays where it is. It is all the tables can have: Basin Catalog refuses a
 * bucket with a jurisdiction, `R2 bucket not found` (measured 2026-09-22, and
 * again 2026-10-21). The Durable Objects take a real one,
 * `JURISDICTION` (apps/edge-self/src/jurisdiction.ts).
 */
export const LOCATION_HINTS = {
	wnam: "Western North America",
	enam: "Eastern North America",
	weur: "Western Europe",
	eeur: "Eastern Europe",
	apac: "Asia-Pacific",
	oc: "Oceania",
} as const;

export type LocationHint = keyof typeof LOCATION_HINTS;

/** The buckets' location hint, `--location HINT`; null without it. Anything else is refused. */
export function locationOf(argv: readonly string[]): LocationHint | null {
	const at = argv.indexOf("--location");
	if (at < 0) return null;
	const given = argv[at + 1] ?? "";
	if (!Object.hasOwn(LOCATION_HINTS, given)) {
		throw new Error(`--location ${given}: one of ${Object.keys(LOCATION_HINTS).join(", ")}`);
	}
	return given as LocationHint;
}

const LOCATION = locationOf(process.argv);

/** What `wrangler r2 bucket create` is given after the bucket's name. */
const placing = (location: LocationHint | null) => (location ? ` --location ${location}` : "");

/**
 * The transform. A plain projection today — no filtering, no aggregation —
 * because Pipelines SQL is stateless and because anything dropped here is
 * unrecoverable. Columns are listed explicitly rather than `SELECT *` so that
 * adding a column to `Event` without regenerating this file fails loudly at
 * provision time instead of silently landing a null column.
 */
function pipelineSql(table: Table): string {
	const columns = table.schema.map((c) => `\t${c.name}`).join(",\n");
	return `-- Generated by scripts/provision.ts. Do not edit.
-- Pipeline SQL cannot be modified after creation; changing this file means
-- deleting and recreating the pipeline.
INSERT INTO ${table.sink}
SELECT
${columns}
FROM ${table.stream};
`;
}

/** Stream, sink and pipeline for one table, as numbered provision.sh steps. */
function tableSteps(table: Table, first: number, total: number): string {
	return `
# HTTP ingest is off: records arrive through the Worker binding, which keeps
# the token check and person resolution in the request path.
echo "==> ${first}/${total}  Stream: ${table.table}"
run npx wrangler pipelines streams create ${table.stream} \\
  --schema-file infra/${table.schemaFile} \\
  --http-enabled false

# --roll-interval is immutable. ${ROLL_INTERVAL_SECONDS}s is chosen over the 60s
# minimum because file count, not byte count, drives the Class B charge.
echo "==> ${first + 1}/${total}  Sink: ${table.table}"
run npx wrangler pipelines sinks create ${table.sink} \\
  --type r2-data-catalog \\
  --bucket "$BUCKET" \\
  --namespace ${EVENTS_NAMESPACE} \\
  --table ${table.table} \\
  --catalog-token "$CATALOG_TOKEN" \\
  --compression zstd \\
  --target-row-group-size 256 \\
  --roll-interval ${ROLL_INTERVAL_SECONDS}

echo "==> ${first + 2}/${total}  Pipeline: ${table.table}"
run npx wrangler pipelines create ${table.pipeline} --sql-file infra/${table.sqlFile}
`;
}

/**
 * Compaction is enabled at **catalog level, before the table exists**, so that
 * the table Pipelines creates inherits it. Doing it afterwards as a separate
 * step is how you end up with a table that silently never compacts — and an
 * uncompacted table costs roughly 2,000x more in Class B operations than a
 * compacted one for the same bytes and the same queries.
 *
 * With `backupDays`, the daily backup's bucket too, beside the tables' and
 * before anything is made in either, and `--backup-only` to make it alone.
 */
export function provisionScript(
	backupDays: number | null = BACKUP_DAYS,
	location: LocationHint | null = LOCATION,
): string {
	const backup = backupDays !== null;
	const additions = MADE.filter((table) => table.products);
	const steps = 5 + (backup ? 2 : 0) + MADE.length * 3;
	let done = 0;
	/** The next step's number, as `provision.sh` counts them. */
	const step = () => `${++done}/${steps}`;
	/** The catalog's step, whose output names the warehouse: after the buckets and the recordings' rules. */
	const catalogStep = backup ? 5 : 3;
	return `#!/usr/bin/env bash
#
# Generated by scripts/provision.ts. Regenerate rather than editing.
#
# Creates the Pipelines resources Plovent ingests through. Every one of
# them is CREATE-ONLY: a stream's schema, a sink's config and a pipeline's SQL
# cannot be changed afterwards, only deleted and recreated. Read this before
# running it.
#
# Products offered: ${products.size === 0 ? "none, so the loop's tables alone" : [...products].sort().join(", ")}.
# Their tables are made only where PRODUCTS offers them (API.md §3.12):
# regenerate with \`pnpm provision --products <list>\` to select a subset.
#
# ${
		location
			? `Buckets placed in ${LOCATION_HINTS[location]}, R2 location hint ${location}: best effort,
# and only for a bucket made now, not one made before.`
			: "Buckets placed where Cloudflare puts them: regenerate with --location <hint> to choose."
	}
#${
		backup
			? `
# And the daily backup's bucket, its copies deleted ${backupDays} days after each is
# written (docs/recovery.md §6). For a deployment made before, make it alone:
#   ./infra/provision.sh --backup-only
#`
			: ""
	}
# Requires CATALOG_TOKEN — a Cloudflare API token with R2 Admin Read & Write.
# A wrangler OAuth login is NOT enough: the catalog and sink calls take a token
# argument, and OAuth does not mint one. Make it at
# dash.cloudflare.com > R2 > Manage API tokens.
#
#   ./infra/provision.sh --dry-run          # preview with credentials redacted
#   ./infra/provision.sh --products-only    # only the selected optional tables
#   CATALOG_TOKEN=... ./infra/provision.sh  # create the resources
#
# The token is read from infra/.catalog-token when CATALOG_TOKEN is not set.
# That file is gitignored, which is the point: a token pasted onto a command
# line ends up in shell history and in any transcript of the session.
#
set -euo pipefail

DRY_RUN=""
PRODUCTS_ONLY=""
${backup ? 'BACKUP_ONLY=""\n' : ""}for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=yes ;;
    --products-only) PRODUCTS_ONLY=yes ;;
${backup ? "    --backup-only) BACKUP_ONLY=yes ;;\n" : ""}    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done${
		backup
			? `
if [ -n "$PRODUCTS_ONLY" ] && [ -n "$BACKUP_ONLY" ]; then
  echo "Choose either --products-only or --backup-only" >&2
  exit 2
fi`
			: ""
	}

# The token is only needed for real: a dry run should work with nothing set up,
# because reading the plan is the point of it.${backup ? " The backup's bucket needs none." : ""}
if [ -n "$DRY_RUN" ]; then
  CATALOG_TOKEN="<CATALOG_TOKEN>"
elif [ -z "\${CATALOG_TOKEN:-}" ] && [ -f infra/.catalog-token ]; then
  CATALOG_TOKEN="$(tr -d '[:space:]' < infra/.catalog-token)"
fi
if [ -z "$DRY_RUN" ]${backup ? ` && [ -z "$BACKUP_ONLY" ]` : ""}; then
  : "\${CATALOG_TOKEN:?Set CATALOG_TOKEN, or put the token in infra/.catalog-token}"
fi
CATALOG_TOKEN="\${CATALOG_TOKEN:-<CATALOG_TOKEN>}"

BUCKET="\${BUCKET:-${bucket}}"${
		backup
			? `
BACKUP_BUCKET="\${BACKUP_BUCKET:-$BUCKET-backup}"
# Its rule deletes everything in it: on the tables' bucket, the tables.
if [ "$BACKUP_BUCKET" = "$BUCKET" ]; then
  echo "REFUSED: the backup's bucket is the tables' own, $BUCKET: its rule would delete the tables." >&2
  exit 1
fi`
			: ""
	}
cd "$(dirname "$0")/.."

# Everything that touches the account goes through here, so --dry-run cannot
# miss one.
run() {
  if [ -n "$DRY_RUN" ]; then
    printf '    %s\\n' "$*"
  else
    "$@"
  fi
}

if [ -n "$DRY_RUN" ]; then
  echo
  echo "DRY RUN — nothing below is executed."
  echo "Account: $(npx wrangler whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | head -1)"
  echo "Bucket:  $BUCKET"${backup ? `\n  echo "Backup:  $BACKUP_BUCKET"` : ""}
  echo
fi
# Existing catalog with compaction and snapshot expiry already enabled.
if [ -n "$PRODUCTS_ONLY" ]; then
${additions.map((table, i) => tableSteps(table, i * 3 + 1, additions.length * 3)).join("")}
  echo "Selected product tables: ${additions.map((table) => table.table).join(", ") || "none"}"
  exit 0
fi
${backup ? backupSteps(backupDays, location) : ""}
echo "==> ${step()}  Bucket${location ? `, in ${LOCATION_HINTS[location]} (${location})` : ""}"
run npx wrangler r2 bucket create "$BUCKET"${placing(location)} || echo "    (already exists, continuing)"
${backup ? `backup ${step()} ${step()}\n` : ""}
# A recording's blocks go to R2 under recordings/{retention}/, and a session
# expires at the start of the day it began plus its retention, as PostHog's
# recordings do (REPLAY.md §4). Each rule removes a block that long after it
# was written, which is never before its session has expired.
echo "==> ${step()}  Recording expiry"
${Object.entries(RETENTION_DAYS)
	.map(
		([period, days]) =>
			`run npx wrangler r2 bucket lifecycle add "$BUCKET" recordings-${period} recordings/${period}/ --expire-days ${days} --force\n`,
	)
	.join("")}
# What the ingest queue leaves in the bucket, visitors' events as they arrived:
# an event too big for a queue message, kept until it is ingested, and a batch
# the queue gave up on, kept to be sent again. And the destinations queue's:
# an event too big for a message, kept until it is sent on, and what the queue
# gave up on, kept to be queued again (API.md §5.25). The Worker deletes each;
# these delete what it left, should its cron stop (API.md §4.8).
${QUEUE_EXPIRY.map(
	(rule) =>
		`run npx wrangler r2 bucket lifecycle add "$BUCKET" ${rule.id} ${rule.prefix} --expire-days ${rule.days} --force\n`,
).join("")}
echo "==> ${step()}  Iceberg catalog"
run npx wrangler r2 bucket catalog enable "$BUCKET"

# Before the table exists, so the table inherits it. This is not tuning.
#
# Every R2 SQL query pays R2 Class B operations for each file it touches, and an
# uncompacted table is spread across hundreds of thousands of them. Measured
# (DESIGN.md §4): ~$2.58/month compacted versus ~$1,023/month not, for
# identical data and identical queries. Enabling it later leaves a window where
# the table is accumulating files that nothing will merge.
echo "==> ${step()}  Compaction (mandatory — see DESIGN.md §4)"
run npx wrangler r2 bucket catalog compaction enable "$BUCKET" \\
  --target-size ${COMPACTION_TARGET_MB} \\
  --token "$CATALOG_TOKEN"

# Also before the tables. An erased row leaves the live files at the daily job,
# and R2 only when no snapshot names its file any more. Off by default — which
# keeps every erased row for ever — and its own defaults (30 days, the last 5
# snapshots whatever their age) outlast the month GDPR allows on a quiet table.
echo "==> ${step()}  Snapshot expiration (how erased data leaves R2)"
run npx wrangler r2 bucket catalog snapshot-expiration enable "$BUCKET" \\
  --older-than-days ${SNAPSHOT_RETENTION_DAYS} \\
  --retain-last 1 \\
  --token "$CATALOG_TOKEN"
${MADE.map((table) => {
	const first = done + 1;
	done += 3;
	return tableSteps(table, first, steps);
}).join("")}
if [ -n "$DRY_RUN" ]; then
  echo
  echo "DRY RUN — nothing was created. Re-run with CATALOG_TOKEN set to do it."
  exit 0
fi

echo
echo "Done. ${backup ? "Three" : "Two"} things left:"
echo
echo "  - Run ./infra/verify.sh to confirm compaction is actually on."
echo
echo "  - Write the Workers' configs with the stream IDs above in them:"
echo "       pnpm configure --name <worker> --bucket $BUCKET --subdomain <workers.dev subdomain> --products '${[...products].join(",")}'${location ? ` --location ${location}` : ""}"
echo "    (scripts/configure.ts; README.md, \\"Deploy your own\\"). By hand, each binding is:"
${MADE.map((t) => `echo '       { "binding": "${t.binding}", "stream": "<${t.stream} ID>" }'`).join("\n")}
echo${
		backup
			? `
echo "  - Bind the backup's bucket, and deploy (docs/recovery.md §6):"
bound
echo`
			: ""
	}
echo "Note the warehouse name printed in step ${catalogStep} — R2 SQL needs it, and the"
echo "HTTP API wants the bucket name instead. They are not the same string."
`;
}

/**
 * The daily backup's two steps, a function `provision.sh` calls with their
 * numbers, and what to bind; and, with `--backup-only`, them alone.
 */
function backupSteps(days: number, location: LocationHint | null): string {
	return `
# The daily backup's bucket (docs/recovery.md §6), never the tables' own: its
# rule deletes everything in it, each copy ${days} days after it was written,
# which keeps an erased person's rows out of it within the month an erasure has.
# The rule is put on afresh, so a run with other days
# changes it. The Worker copies to the bucket once it binds it as BACKUP.
backup() {
  echo "==> $1  Backup bucket"
  run npx wrangler r2 bucket create "$BACKUP_BUCKET"${placing(location)} || echo "    (already exists, continuing)"
  echo "==> $2  Backup expiry: each copy deleted ${days} days after it was written"
  run npx wrangler r2 bucket lifecycle remove "$BACKUP_BUCKET" --name backup-expiry 2>/dev/null || true
  run npx wrangler r2 bucket lifecycle add "$BACKUP_BUCKET" backup-expiry --expire-days ${days} --force
}

# What the Worker binds: in apps/edge-self/wrangler.example.jsonc, where it
# waits commented out, so that \`pnpm configure\` keeps it; or wrangler.jsonc.
bound() {
  echo '       { "binding": "BACKUP", "bucket_name": "'"$BACKUP_BUCKET"'" }   in "r2_buckets"'${
		days === DEFAULT_BACKUP_RETENTION_DAYS
			? ""
			: `\n  echo '       "BACKUP_RETENTION_DAYS": ${days}   in "vars": as long as its rule keeps a copy'`
	}
}

if [ -n "$BACKUP_ONLY" ]; then
  backup 1/2 2/2
  if [ -n "$DRY_RUN" ]; then
    echo
    echo "DRY RUN — nothing was created."
    exit 0
  fi
  echo
  echo "Done. Bind it, and deploy (docs/recovery.md §6):"
  bound
  exit 0
fi
`;
}

/**
 * Compaction failing to enable is silent: the table works, queries return
 * correct results, and the bill grows. So it gets its own check rather than
 * being assumed from a command that appeared to succeed. So does the backup's
 * expiry, where there is a backup: without it, nothing says that its copies,
 * an erased person's among them, are never deleted.
 */
export function verifyScript(backupDays: number | null = BACKUP_DAYS): string {
	return `#!/usr/bin/env bash
#
# Generated by scripts/provision.ts. Regenerate rather than editing.
#
# Checks the things that fail silently. A table with compaction off behaves
# correctly in every way except the invoice, so nothing else will tell you.
#
set -euo pipefail

BUCKET="\${BUCKET:-${bucket}}"${backupDays === null ? "" : `\nBACKUP_BUCKET="\${BACKUP_BUCKET:-$BUCKET-backup}"`}
cd "$(dirname "$0")/.."
fail=0

echo "==> Catalog"
npx wrangler r2 bucket catalog get "$BUCKET"

echo
echo "==> Compaction"
# \`wrangler r2 bucket catalog get\` does not report compaction at all, and there
# is no \`compaction status\` subcommand — enable and disable are the only ones.
# So this asks the API, which returns the whole maintenance config. An earlier
# version grepped wrangler's output and reported "could not confirm" on a
# correctly configured catalog, which is the worst possible answer from a check
# that exists to catch a silent misconfiguration.
if [ -z "\${CATALOG_TOKEN:-}" ] && [ -f infra/.catalog-token ]; then
  CATALOG_TOKEN="$(tr -d '[:space:]' < infra/.catalog-token)"
fi
ACCOUNT="$(npx wrangler whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | head -1)"
if [ -z "\${CATALOG_TOKEN:-}" ] || [ -z "$ACCOUNT" ]; then
  echo "    SKIPPED: needs CATALOG_TOKEN (or infra/.catalog-token) and an account id."
  fail=1
else
  MAINTENANCE="$(curl -s -H "Authorization: Bearer $CATALOG_TOKEN" \\
    "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/r2-catalog/$BUCKET")"
  if echo "$MAINTENANCE" | grep -q '"compaction":{"state":"enabled"'; then
    echo "    enabled: $(echo "$MAINTENANCE" | grep -oE '"target_size_mb":"[0-9]+"' | head -1)"
    echo "    maintenance interval: $(echo "$MAINTENANCE" | grep -oE '"interval":"[^"]+"' | head -1)"
  else
    echo "    COMPACTION IS NOT ENABLED."
    echo "    An uncompacted table costs roughly 400x more in R2 Class B"
    echo "    operations for identical data — see DESIGN.md §4."
    echo "    Response: $MAINTENANCE"
    fail=1
  fi

  echo
  echo "==> Snapshot expiration"
  if echo "$MAINTENANCE" | grep -q '"snapshot_expiration":{"state":"enabled"'; then
    echo "    enabled: $(echo "$MAINTENANCE" | grep -oE '"max_snapshot_age":"[^"]+"' | head -1), $(echo "$MAINTENANCE" | grep -oE '"min_snapshots_to_keep":[0-9]+' | head -1)"
    echo "    should be ${SNAPSHOT_RETENTION_DAYS}d and 1: how long an erased row stays in R2 after the daily job."
  else
    echo "    SNAPSHOT EXPIRATION IS NOT ENABLED."
    echo "    Every row ever erased is still in R2, reachable by time travel."
    fail=1
  fi
fi

echo
echo "==> Ingest and destinations expiry"
# What the ingest queue and the destinations queue leave in the bucket is
# deleted by the Worker's cron, and by these rules should it stop. A bucket
# made before they were is without.
INGEST_RULES="$(npx wrangler r2 bucket lifecycle list "$BUCKET" 2>/dev/null || true)"
${QUEUE_EXPIRY.map(
	(rule) => `if echo "$INGEST_RULES" | grep -q "${rule.prefix}"; then
  echo "    ${rule.prefix} expires"
else
  echo "    NOTHING EXPIRES ${rule.prefix}, which holds ${rule.holds}. Put the rule on:"
  echo "      npx wrangler r2 bucket lifecycle add $BUCKET ${rule.id} ${rule.prefix} --expire-days ${rule.days} --force"
  fail=1
fi`,
).join("\n")}
${backupDays === null ? "" : backupCheck(backupDays)}
${MADE.map(
	(t) => `echo
echo "==> Sink: ${t.table}"
npx wrangler pipelines sinks get ${t.sink} --json 2>/dev/null \\
  | grep -E 'roll|interval|compression' || echo "    (could not read sink config)"
echo "    roll interval should be ${ROLL_INTERVAL_SECONDS}s; it is immutable, so if it"
echo "    is 60 the sink needs deleting and recreating."

echo
echo "==> Stream: ${t.table}"
npx wrangler pipelines streams get ${t.stream} --json 2>/dev/null \\
  | head -40 || echo "    (could not read stream config)"
`,
).join("\n")}
exit "$fail"
`;
}

/**
 * `verify.sh`'s look at the backup's bucket: the rule that deletes each copy,
 * as wrangler lists it (`Expire objects after N days`, wrangler 4.147).
 */
function backupCheck(days: number): string {
	return `
echo
echo "==> Backup expiry"
RULES="$(npx wrangler r2 bucket lifecycle list "$BACKUP_BUCKET" 2>/dev/null || true)"
if echo "$RULES" | grep -q "Expire objects after ${days} days"; then
  echo "    $BACKUP_BUCKET: each copy deleted ${days} days after it was written"
else
  echo "    THE BACKUP'S COPIES DO NOT EXPIRE AFTER ${days} DAYS."
  echo "    An erased person's rows would outlast the month an erasure has."
  echo "    ./infra/provision.sh --backup-only puts the rule on."
  echo "    Its rules: $RULES"
  fail=1
fi
`;
}

/**
 * The reverse, in the order that works.
 *
 * Cloudflare has no tags or resource groups for any of this, so the only thing
 * marking these as ours is the `plovent` prefix every name carries. That
 * makes a teardown script the difference between an experiment and a mess, and
 * it is generated from the same `TABLES` as `provision.sh` so the two cannot
 * drift — a table added to one is deleted by the other.
 *
 * Order matters, and it is the opposite of creation: a pipeline holds its
 * stream and sink open, a sink holds the catalog table, and the bucket cannot
 * go while the catalog is enabled.
 *
 * Everything is `|| true`: a half-finished provision leaves some of these
 * absent, and a teardown that stops at the first missing resource is exactly
 * the teardown that leaves things behind.
 *
 * And nothing is deleted on a guess (2026-10-16). The stream, sink and
 * pipeline names are the same for every deployment, so a teardown run on an
 * account a live deployment shares would take that deployment's streams too.
 * So it names nothing by default, refuses a bucket, Worker or stream that a
 * Worker config in this repository binds, and wants the bucket's name typed.
 *
 * Nor is a backup ever deleted (docs/recovery.md §6). It refuses the backup
 * bucket of a bucket a config binds, as it refuses that bucket, whether or
 * not the config binds the backup yet; and it leaves a torn-down deployment's
 * own backup, which is what a teardown made by mistake is restored from, and
 * which its lifecycle rule empties within 21 days.
 */
export function teardownScript(): string {
	return `#!/usr/bin/env bash
#
# Generated by scripts/provision.ts. Regenerate rather than editing.
#
# Deletes everything provision.sh and the Worker's deploy created, and NOTHING
# else. Every resource is named for the prefix below; anything not matching it
# is not touched.
#
# **This destroys the events table and the bucket holding it.** It is for
# tearing down a test deployment, not for fixing a production one, so it
# deletes nothing on a guess:
# - BUCKET and WORKER must be named. There is no default for either.
# - It refuses a bucket, a Worker or a stream that a Worker config in this
#   repository (apps/*/wrangler.jsonc, commercial/*/wrangler.jsonc) binds:
#   what a config binds is what a deployment runs on. To tear one down, take
#   it out of its config first.
# - It refuses such a bucket's backup, <bucket>-backup, as it refuses the
#   bucket, and deletes no backup: a deployment's backup is what a teardown
#   made by mistake is restored from (docs/recovery.md §6), and its lifecycle
#   rule empties it within 21 days.
# - It shows what it would delete, then deletes only once the bucket's name
#   is typed.
#
#   BUCKET=<bucket> WORKER=<worker> ./infra/teardown.sh
#
set -euo pipefail

cd "$(dirname "$0")/.."
: "\${BUCKET:?Name the bucket to tear down: BUCKET=<bucket> WORKER=<worker> ./infra/teardown.sh. There is no default.}"
: "\${WORKER:?Name the Worker to tear down: BUCKET=<bucket> WORKER=<worker> ./infra/teardown.sh. There is no default.}"
for NAME in "$BUCKET" "$WORKER"; do
  if ! echo "$NAME" | grep -qE '^[a-z0-9][a-z0-9-]{0,62}$'; then
    echo "REFUSED: $NAME is not a bucket or Worker name." >&2
    exit 1
  fi
done

# The Worker configs in this repository: what they bind, a deployment runs on.
CONFIGS="$(ls apps/*/wrangler.jsonc commercial/*/wrangler.jsonc 2>/dev/null || true)"
bound_by() {
  [ -n "$CONFIGS" ] || return 1
  # shellcheck disable=SC2086
  grep -lE "$1" $CONFIGS 2>/dev/null | tr '\\n' ' '
}
if BY="$(bound_by "\\"(bucket_name|R2_SQL_BUCKET)\\"[[:space:]]*:[[:space:]]*\\"$BUCKET\\"")"; then
  echo "REFUSED: the bucket $BUCKET is bound by \${BY% }, so a deployment runs on it. Take it out of that config first." >&2
  exit 1
fi
# The backup of a bucket a deployment runs on, whether or not its config binds it yet.
LIVE="\${BUCKET%-backup}"
if [ "$LIVE" != "$BUCKET" ] && BY="$(bound_by "\\"(bucket_name|R2_SQL_BUCKET)\\"[[:space:]]*:[[:space:]]*\\"$LIVE\\"")"; then
  echo "REFUSED: the bucket $BUCKET is the backup of $LIVE, which \${BY% } binds: what that deployment is restored from (docs/recovery.md §6). Nothing here deletes a backup; its lifecycle rule empties it." >&2
  exit 1
fi
if BY="$(bound_by "\\"name\\"[[:space:]]*:[[:space:]]*\\"$WORKER\\"")"; then
  echo "REFUSED: $WORKER is named by \${BY% }, so a deployment runs as it. Take it out of that config first." >&2
  exit 1
fi

ACCOUNT="$(npx wrangler whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | head -1 || true)"
echo "This deletes, from account $ACCOUNT:"
echo
echo "  Worker          $WORKER  (with its PersonDO, GroupDO, RollupDO and ErasureDO storage)"
echo "  Container app   $WORKER-dailyjob  (erasures and rollup compaction) and its images"
${TABLES.map((t) => `echo "  Pipeline        ${t.pipeline}"`).join("\n")}
${TABLES.map((t) => `echo "  Sink            ${t.sink}"`).join("\n")}
${TABLES.map((t) => `echo "  Stream          ${t.stream}"`).join("\n")}
echo "  Catalog table   ${EVENTS_NAMESPACE}.{${TABLES.map((t) => t.table).join(",")}}"
echo "  R2 bucket       $BUCKET  (and everything in it)"
echo
echo "It leaves its backup's bucket, $BUCKET-backup, if it has one: what a teardown"
echo "made by mistake is restored from, which its lifecycle rule empties within 21 days."
echo

# The streams' names are every deployment's: one a config binds, by its id, is
# a live deployment's on this account, and stays.
echo "Checking that no Worker config here binds these streams..."
for STREAM in ${TABLES.map((t) => t.stream).join(" ")}; do
  for ID in $(npx wrangler pipelines streams get "$STREAM" --json 2>/dev/null | grep -oE '[0-9a-f]{32}' | sort -u || true); do
    [ "$ID" = "$ACCOUNT" ] && continue
    if BY="$(bound_by "$ID")"; then
      echo "REFUSED: the stream $STREAM ($ID) is bound by \${BY% }, so a deployment on this account writes to it." >&2
      exit 1
    fi
  done
done

printf "Type the bucket's name, %s, to delete all of the above: " "$BUCKET"
TYPED=""
read -r TYPED || true
if [ "$TYPED" != "$BUCKET" ]; then
  echo
  echo "Nothing deleted."
  exit 1
fi

echo "==> Worker and its Durable Objects"
# The name is positional; \`--force\` here means "even if another Worker depends
# on this one", not "skip the prompt".
npx wrangler delete "$WORKER" --force || true

# The daily job's container application, and the images it was built from.
# Wrangler names both for the Worker and the class, and deleting the Worker is
# not documented to remove either, so they are found by that name here. Neither
# delete has a flag to skip a confirmation, so one is answered if it is asked.
echo "==> Container: $WORKER-dailyjob"
APP_ID=$(npx wrangler containers list --json 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try { const app = JSON.parse(s).find((c) => c.name === process.argv[1]); if (app) console.log(app.id); } catch {}
  });' "$WORKER-dailyjob" || true)
if [ -n "$APP_ID" ]; then
  yes | npx wrangler containers delete "$APP_ID" || true
else
  echo "    no container application"
fi
for IMAGE in $(npx wrangler containers images list --json 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try { for (const i of JSON.parse(s)) if (i.name === process.argv[1]) for (const t of i.tags) console.log(i.name + ":" + t); } catch {}
  });' "$WORKER-dailyjob" || true); do
  echo "    image $IMAGE"
  yes | npx wrangler containers images delete "$IMAGE" || true
done

${TABLES.map(
	(t) => `echo "==> Pipeline: ${t.table}"
npx wrangler pipelines delete ${t.pipeline} --force || true`,
).join("\n")}

${TABLES.map(
	(t) => `echo "==> Sink: ${t.table}"
npx wrangler pipelines sinks delete ${t.sink} --force || true`,
).join("\n")}

${TABLES.map(
	(t) => `echo "==> Stream: ${t.table}"
npx wrangler pipelines streams delete ${t.stream} --force || true`,
).join("\n")}

# The catalog holds the Iceberg metadata; the bucket holds the Parquet. Both go.
#
# Disabling a catalog does not forget its tables: a bucket made again under the
# same name gets them back, pointing at files that are gone, and Pipelines will
# not create a sink over an existing table. So they are dropped first, through
# the Iceberg REST catalog, with the catalog token provision.sh used.
#
# \`catalog disable\` has no \`--force\` — wrangler 4.133 refuses the argument and
# disables nothing — so a confirmation is answered if it is asked.
echo "==> Catalog"
if [ -z "\${CATALOG_TOKEN:-}" ] && [ -f infra/.catalog-token ]; then
  CATALOG_TOKEN="$(tr -d '[:space:]' < infra/.catalog-token)"
fi
if [ -n "\${CATALOG_TOKEN:-}" ] && [ -n "$ACCOUNT" ]; then
  # Asked above, and checked against the configs: said so, as neither script deletes unasked.
  CATALOG_TOKEN="$CATALOG_TOKEN" node --experimental-strip-types scripts/drop-catalog.ts "$ACCOUNT" "$BUCKET" --confirmed "$BUCKET" || true
else
  echo "    tables NOT dropped: needs CATALOG_TOKEN or infra/.catalog-token. A bucket"
  echo "    made again under this name will get them back."
fi
yes | npx wrangler r2 bucket catalog disable "$BUCKET" || true

# R2 refuses to delete a bucket with objects in it, and wrangler can neither
# list a bucket's objects nor delete them in bulk. The R2 REST API can, with a
# Cloudflare API token that may write R2: CLOUDFLARE_API_TOKEN, as wrangler
# reads it, or the one in .env. Without one this says plainly what to do,
# rather than pretending it worked.
echo "==> Bucket"
# Without a .env, sed fails, and \`set -e\` would end the script here unsaid.
API_TOKEN="\${CLOUDFLARE_API_TOKEN:-$(sed -n 's/^CLOUDFLARE_API_TOKEN=//p' .env 2>/dev/null | head -1 || true)}"
if [ -n "$API_TOKEN" ] && [ -n "$ACCOUNT" ]; then
  CLOUDFLARE_API_TOKEN="$API_TOKEN" node --experimental-strip-types scripts/empty-bucket.ts "$ACCOUNT" "$BUCKET" --confirmed "$BUCKET" || true
fi
if npx wrangler r2 bucket delete "$BUCKET" 2>/dev/null; then
  echo "    deleted"
else
  echo "    NOT deleted: an R2 bucket must be empty first, and without a"
  echo "    Cloudflare API token that may write R2 nothing here can empty it."
  echo "    Any of these finishes it:"
  echo
  echo "      CLOUDFLARE_API_TOKEN=... BUCKET=$BUCKET WORKER=$WORKER ./infra/teardown.sh"
  echo
  echo "      Dashboard:  R2 > $BUCKET > Settings > Empty bucket, then delete."
  echo "      Or expire everything and delete it tomorrow:"
  echo "        npx wrangler r2 bucket lifecycle add $BUCKET expire-all --expire-days 1"
  echo
  echo "    Nothing writes to it now — the pipelines above are gone — so it is"
  echo "    inert either way, at \\$0.0185/GB-month until it goes."
fi

echo
echo "Done. Check for leftovers:"
echo "  npx wrangler pipelines list"
echo "  npx wrangler pipelines streams list"
echo "  npx wrangler r2 bucket list"
echo "  npx wrangler containers list"
echo "  npx wrangler containers images list"
`;
}

function main(): void {
	mkdirSync(INFRA, { recursive: true });
	// Every table's definition, made or not: offering a parked product later needs them.
	for (const table of TABLES) {
		writeFileSync(join(INFRA, table.schemaFile), streamSchemaFile(table.schema));
		writeFileSync(join(INFRA, table.sqlFile), pipelineSql(table));
	}
	writeFileSync(join(INFRA, "provision.sh"), provisionScript());
	writeFileSync(join(INFRA, "verify.sh"), verifyScript());
	writeFileSync(join(INFRA, "teardown.sh"), teardownScript());
	chmodSync(join(INFRA, "provision.sh"), 0o755);
	chmodSync(join(INFRA, "verify.sh"), 0o755);
	chmodSync(join(INFRA, "teardown.sh"), 0o755);
	const parkedTables = TABLES.filter((table) => !MADE.includes(table));

	console.log(`Generated into infra/

${TABLES.map(
	(t) => `  ${t.schemaFile.padEnd(29)}${t.schema.length} columns of ${t.table}, from packages/schema
  ${t.sqlFile.padEnd(29)}the projection, column by column`,
).join("\n")}
  provision.sh                 creates everything, in order, compaction before the tables
  verify.sh                    checks the parts that fail silently

provision.sh makes ${MADE.length} of the ${TABLES.length} tables. ${
		parkedTables.length === 0
			? "Every parked product is offered."
			: `Parked, so not made: ${parkedTables.map((t) => t.table).join(", ")}.
Name their products in --products, or PRODUCTS, to make them (API.md §3.12).`
	}
${
	BACKUP_DAYS === null
		? ""
		: `
And the daily backup's bucket, ${bucket}-backup, each copy deleted ${BACKUP_DAYS} days after
it was written (docs/recovery.md §6). For a deployment made before, make it alone:
  ./infra/provision.sh --backup-only
`
}
Then:

  CATALOG_TOKEN=<r2 admin read+write token> ./infra/provision.sh
  ./infra/verify.sh
  pnpm configure --name <worker> --bucket ${bucket} --subdomain <workers.dev subdomain>${LOCATION ? ` --location ${LOCATION}` : ""}

Every resource it creates is immutable. Three choices are baked in and worth
knowing before you run it:

  roll interval   ${ROLL_INTERVAL_SECONDS}s, not the 60s minimum. File count drives the R2
                  Class B charge, and 60s produces five times the files for the
                  same data. Costs up to 5 minutes' latency to queryable.
  compaction      enabled at catalog level before the table exists, so the table
                  inherits it. ~$2.58/month versus ~$1,023/month at 100M events.
  expiration      snapshots older than ${SNAPSHOT_RETENTION_DAYS} days expire, the last one kept: a
                  week of time travel, and erased rows gone from R2 about a
                  week after the daily job erases them. Off, they never go.

The first two are measured in DESIGN.md §4; the third in its §8.
`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
