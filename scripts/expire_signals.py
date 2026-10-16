# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Expires what is kept for a time: OpenTelemetry logs, metrics and traces;
recordings' summary rows and console lines; heatmaps' points; and, where a
deployment keeps them for a time, events and what is made from them.

    uv run scripts/expire_signals.py \\
        --signal logs|metrics|traces|recordings|heatmaps --account <id> \\
        --bucket <bucket> --token-file infra/.catalog-token [--days N] \\
        [--max-days N] [--dry-run]
    uv run scripts/expire_signals.py --signal events \\
        --retention '{"shop": 30, "blog": null}' --account <id> \\
        --bucket <bucket> --token-file infra/.catalog-token [--dry-run]

Needs a JVM (Java 17 or 21). The daily job runs it after the first-seen
table's compaction, in the container (`containers/daily/`), once for each
signal: with the days `LOGS_RETENTION_DAYS`, `METRICS_RETENTION_DAYS`,
`TRACES_RETENTION_DAYS` and `HEATMAPS_RETENTION_DAYS` say, and logs' cap
`LOGS_MAX_RETENTION_DAYS`; recordings by their own days; events by each
project's `events_retention_days`, which the Worker passes it.
`scripts/test_expire_signals.py` runs it against local tables.

## What it deletes

PostHog keeps a log record `retention_days` from when it was observed: its
first matching retention rule's, else its team's, 14 unless set
(`nodejs/src/logs/logs-ingestion-consumer.ts`, `retention/`); a metric point
30 days from its time, which no team can change yet
(`kafka_metrics_avro4_mv.sql`, `metrics-ingestion-consumer.ts`); a
recording its retention period from the day it began; and a heatmap's
points 90 days from their time (`posthog/heatmaps/sql.py`'s `ttl_period` at
7010e51660). It drops parts whole, by the day they expire, and its rollups
go with their rows.

Here a row's arrival, `__ingest_ts`, is within a day of its time and moments
of its observation, and the tables are partitioned by its day. A row is kept
its days past the day it arrived: it goes once that day is before the start
of the day its days ago, so once that many whole days have passed since.

- **Logs**, stamped each with its `retention_days` at intake (`@plovent/logs`):
  each day partition's tiers are listed from that one column and the
  partition's own value, so no other column is read. A day whose every tier
  has expired is dropped whole, as before, Iceberg rewriting no file; a day
  partly expired loses its expired tiers' rows, which rewrites its files in
  a copy-on-write table, or writes delete files that compaction applies in a
  merge-on-read one. A row with no stamp keeps `--days`; and none past
  `--max-days`, the deployment's cap, which reaches what was stored before it
  was lowered. Spans' attribute counts, in `log_attributes` too, keep the
  days they were stamped with: traces' own, which logs' cap does not reach.
- **Recordings' rows and console lines**, stamped as logs are, each with its
  recording's `retention_period_days` (`@plovent/replay`): their tiers, as
  logs'. A session leaves every list once its days have passed since the day
  it began, which is never after its first rows arrived (the recordings
  question, `packages/query/src/recordings.ts`), and its blocks leave R2 by
  the bucket's lifecycle as long after they were written (`infra/provision.sh`):
  so its rows go a day or so after it has left every list, and never before.
  A deletion's row, which has no block, goes with its days too.
- **Metrics, spans and heatmaps' points**: every day that arrived before the
  day `days` ago, whole.
- **Events**, for each project that keeps them for a time, and what is made
  from them that holds people or counts them: `person_event_daily`,
  `person_event_first`, `person_event_revenue` and `event_counts_15m`. Each
  by the column that says when its events arrived — the events' own
  partition, the derived rows' `slice` or `ingested_at`, which a row written
  long after its events, such as a count's mending row, keeps as theirs — so
  a project's events and what was made from them go together. Where every
  project listed keeps them the same days, whole days go, whoever's they are,
  and Iceberg drops the events' partitions without rewriting a file;
  otherwise each project's own, by `project_id`. People — `persons`,
  `person_overrides`, `person_distinct_ids` — are never expired here: a
  profile stays until it is deleted or erased.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path

# Each signal's tables, and PostHog's retention for it, in days.
SIGNALS = {
    "logs": (["logs", "log_attributes"], 14),
    "metrics": (["metrics", "metric_attributes"], 30),
    # Spans' attribute counts are in log_attributes, stamped with spans' days, which logs' run reads.
    "traces": (["spans"], 14),
    # Each row stamped with its recording's days; 30, PostHog's default, for one that is not.
    "recordings": (["session_replay_events", "console_logs"], 30),
    "heatmaps": (["heatmaps"], 90),
}

# The tables whose rows each say how many days they are kept, by the column that says it.
STAMPED = {
    "logs": "retention_days",
    "log_attributes": "retention_days",
    "session_replay_events": "retention_period_days",
    "console_logs": "retention_period_days",
}

# Rows of a stamped table the cap does not reach: spans' attribute counts.
UNCAPPED = {"log_attributes": "attribute_type IN ('span', 'span_resource')"}

# Events, and what is made from them, each by the column that says when its events arrived.
EVENT_TABLES = {
    "events": "__ingest_ts",
    "person_event_daily": "slice",
    "person_event_first": "ingested_at",
    "person_event_revenue": "ingested_at",
    "event_counts_15m": "slice",
}

# A project id as `PROJECTS` takes one (`packages/adapters/src/projects.ts`): safe in SQL's quotes.
PROJECT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def cutoff(now: dt.datetime, days: int) -> dt.datetime:
    """The start of the day `days` days ago: what arrived before it goes."""
    return (now - dt.timedelta(days=days)).replace(hour=0, minute=0, second=0, microsecond=0)


def kept(table: str, days: int, max_days: int | None) -> str:
    """How many days a row of `table` is kept, as SQL: its own, else `days`; none past the cap."""
    own = f"coalesce({STAMPED[table]}, {days})"
    if max_days is None:
        return own
    capped = f"least({own}, {max_days})"
    exempt = UNCAPPED.get(table)
    return capped if exempt is None else f"CASE WHEN {exempt} THEN {own} ELSE {capped} END"


def day_range(day: dt.date) -> str:
    """A day's arrivals, as a predicate Iceberg answers from the partition alone."""
    after = day + dt.timedelta(days=1)
    return (
        f"(__ingest_ts >= TIMESTAMP_NTZ '{day:%Y-%m-%d} 00:00:00' "
        f"AND __ingest_ts < TIMESTAMP_NTZ '{after:%Y-%m-%d} 00:00:00')"
    )


def tiers(spark, name: str, table: str, days: int, max_days: int | None):
    """Each day's tiers: {day: {days kept: rows}}, from the stamp and the partition alone."""
    rows = spark.sql(
        f"SELECT _partition.__ingest_ts_day AS day, {kept(table, days, max_days)} AS kept, "
        f"count(*) AS n FROM {name} GROUP BY 1, 2"
    ).collect()
    found: dict[dt.date, dict[int, int]] = {}
    for row in rows:
        day = row["day"]
        if isinstance(day, int):
            day = dt.date(1970, 1, 1) + dt.timedelta(days=day)
        found.setdefault(day, {})[int(row["kept"])] = int(row["n"])
    return found


def expire_stamped(
    spark,
    name: str,
    table: str,
    now: dt.datetime,
    days: int,
    max_days: int | None,
    dry_run: bool,
) -> None:
    """Each day's expired tiers: the whole day where every tier has, else those tiers' rows."""
    whole: list[dt.date] = []
    partly: list[tuple[dt.date, list[int]]] = []
    gone = 0
    for day, counted in sorted(tiers(spark, name, table, days, max_days).items()):
        expired = sorted(k for k in counted if day < cutoff(now, k).date())
        if not expired:
            continue
        gone += sum(counted[k] for k in expired)
        if len(expired) == len(counted):
            whole.append(day)
        else:
            partly.append((day, expired))
    verb = "would expire" if dry_run else "expired"
    print(f"{table}: {gone} rows {verb}: {len(whole)} days whole, {len(partly)} in part")
    if dry_run:
        return
    if whole:
        # Whole days, so Iceberg drops their files without reading them.
        spark.sql(f"DELETE FROM {name} WHERE {' OR '.join(day_range(day) for day in whole)}")
    if partly:
        expression = kept(table, days, max_days)
        parts = [
            f"({day_range(day)} AND {expression} IN ({', '.join(str(k) for k in expired)}))"
            for day, expired in partly
        ]
        spark.sql(f"DELETE FROM {name} WHERE {' OR '.join(parts)}")


def has_column(spark, name: str, column: str) -> bool:
    return column in {field.name for field in spark.table(name).schema.fields}


def expire(
    spark,
    namespace: str,
    now: dt.datetime,
    days: int,
    dry_run: bool = False,
    signal: str = "logs",
    max_days: int | None = None,
) -> int:
    """Deletes each of a signal's tables' expired rows. Returns the exit status."""
    before = cutoff(now, days)
    older = f"__ingest_ts < TIMESTAMP_NTZ '{before:%Y-%m-%d %H:%M:%S}'"
    for table in SIGNALS[signal][0]:
        name = f"r2.{namespace}.{table}"
        if not spark.catalog.tableExists(name):
            print(f"{table}: no such table here")
            continue
        # A table made before rows were stamped expires whole days, as it always did.
        if table in STAMPED and has_column(spark, name, STAMPED[table]):
            expire_stamped(spark, name, table, now, days, max_days, dry_run)
            continue
        rows = spark.sql(f"SELECT count(*) AS n FROM {name} WHERE {older}").collect()[0]["n"]
        if dry_run:
            print(f"{table}: {rows} rows from before {before:%Y-%m-%d} would expire")
            continue
        if rows > 0:
            spark.sql(f"DELETE FROM {name} WHERE {older}")
        print(f"{table}: {rows} rows from before {before:%Y-%m-%d} expired")
    return 0


def retention_groups(retention: dict[str, int | None]) -> list[tuple[int, list[str] | None]]:
    """
    Each number of days a project keeps its events, with the projects that
    keep them so: None for every project, where every one listed does.
    """
    by_days: dict[int, list[str]] = {}
    for project, days in sorted(retention.items()):
        if days is not None:
            by_days.setdefault(days, []).append(project)
    if len(by_days) == 1 and all(days is not None for days in retention.values()):
        return [(next(iter(by_days)), None)]
    return sorted(by_days.items())


def expire_events(
    spark,
    namespace: str,
    now: dt.datetime,
    retention: dict[str, int | None],
    dry_run: bool = False,
) -> int:
    """Deletes each project's events past its days, and what was made from them. The exit status."""
    for project, days in retention.items():
        if not PROJECT_ID.match(project) or not (
            days is None or (isinstance(days, int) and days >= 1)
        ):
            print(f"not a project and its days: {project!r} {days!r}", file=sys.stderr)
            return 2
    groups = retention_groups(retention)
    if not groups:
        print("events: every project keeps them until they are deleted")
        return 0
    for table, arrived in EVENT_TABLES.items():
        name = f"r2.{namespace}.{table}"
        if not spark.catalog.tableExists(name):
            print(f"{table}: no such table here")
            continue
        for days, projects in groups:
            before = cutoff(now, days)
            where = f"{arrived} < TIMESTAMP_NTZ '{before:%Y-%m-%d %H:%M:%S}'"
            whose = "every project's"
            if projects is not None:
                quoted = ", ".join(f"'{project}'" for project in projects)
                where += f" AND project_id IN ({quoted})"
                whose = ", ".join(projects) + "'s"
            rows = spark.sql(f"SELECT count(*) AS n FROM {name} WHERE {where}").collect()[0]["n"]
            verb = "would expire" if dry_run else "expired"
            print(f"{table}: {rows} of {whose} rows from before {before:%Y-%m-%d} {verb}")
            if rows > 0 and not dry_run:
                spark.sql(f"DELETE FROM {name} WHERE {where}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    parser.add_argument("--signal", choices=[*sorted(SIGNALS), "events"], default="logs")
    parser.add_argument(
        "--days",
        type=int,
        default=None,
        help="How many days are kept, where a row does not say: 14 for logs and traces, "
        "30 for metrics and recordings, 90 for heatmaps, unless said",
    )
    parser.add_argument(
        "--max-days",
        type=int,
        default=None,
        help="The most days any log record is kept, whatever it says: none unless said",
    )
    parser.add_argument(
        "--retention",
        default=None,
        help='For events: each project\'s days, JSON, null for kept until deleted: {"shop": 30}',
    )
    parser.add_argument("--dry-run", action="store_true", help="Say what would go; change nothing")
    args = parser.parse_args()
    retention: dict[str, int | None] = {}
    if args.signal == "events":
        try:
            retention = json.loads(args.retention or "{}")
        except json.JSONDecodeError:
            print("--retention must be JSON: each project's days, or null", file=sys.stderr)
            return 2
        if not isinstance(retention, dict):
            print("--retention must be a JSON object of each project's days", file=sys.stderr)
            return 2
        days = 1
    else:
        days = SIGNALS[args.signal][1] if args.days is None else args.days
    if days < 1 or (args.max_days is not None and args.max_days < 1):
        print("--days and --max-days must be 1 or more", file=sys.stderr)
        return 2

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, f"plovent-expire-{args.signal}")
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    if args.signal == "events":
        return expire_events(spark, args.namespace, now, retention, args.dry_run)
    return expire(spark, args.namespace, now, days, args.dry_run, args.signal, args.max_days)


if __name__ == "__main__":
    sys.exit(main())
