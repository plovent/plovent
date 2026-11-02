# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Rebuilds the rollup for a range of arrivals, from the events table.

    uv run scripts/rebuild_rollup.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token --from 2026-09-21T19:00Z --to 2026-09-22T00:00Z [--dry-run]

Needs a JVM (Java 17 or 21). Then have reconciliation check the range again:
`POST /_plovent/rollup/reconcile` with `{"from": <the same --from>}`.

## When

When reconciliation says the rollup disagrees with the events table for some
hours of arrivals — rows that never landed, rows from a backfill that stamped
the wrong arrival, a rollup switched on after events were already flowing —
the rollup does not answer for those hours, and this makes it able to. The
events table is the truth, and the rollup is derived from it: rebuilt, a range
holds exactly what the events that arrived in it add up to.

## What it writes

The rows the daily compaction would have produced: one per project, day,
person, event and arrival hour — and one for each event dated past the hour it
arrived in, at its own time, as ingest keeps it (`ROLLUP_SCHEMA`) — `slice` that
hour, and `__ingest_ts` the earliest arrival among them — so each lands in the partition of the day its
events arrived, as a row built at ingest does, and readers and reconciliation
find it where they look. Each event counted as many as it stands for, its
visitor sampled past a budget (`sample_interval`), and each row keeping the
least of its events', as ingest's rows do.

## Not atomic

The old rows are deleted, then the new ones inserted: two commits. Between
them the range reads short, which reconciliation already says it is. Nothing
else writes rows for past arrivals — ingest stamps rows with the present, and
the backfill job is off unless `ROLLUP_BACKFILL` is set, which it should not be
while this runs.
"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
from pathlib import Path

from r2_spark import session

SKEW = dt.timedelta(minutes=5)


def instant(text: str) -> dt.datetime:
    """An ISO 8601 instant, as UTC without a zone, which is how the tables keep time."""
    parsed = dt.datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        raise argparse.ArgumentTypeError(f"{text}: say the offset, e.g. Z")
    return parsed.astimezone(dt.UTC).replace(tzinfo=None)


def literal(at: dt.datetime) -> str:
    return f"TIMESTAMP_NTZ '{at:%Y-%m-%d %H:%M:%S}'"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    parser.add_argument(
        "--from", dest="start", required=True, type=instant, help="First arrival, on an hour"
    )
    parser.add_argument(
        "--to", dest="end", required=True, type=instant, help="End of arrivals, on an hour"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Say what would change; change nothing"
    )
    args = parser.parse_args()

    for at in (args.start, args.end):
        # A row stands for an hour of arrivals, so a range must be whole hours.
        if at.minute or at.second or at.microsecond:
            print(f"{at}: --from and --to must fall on an hour", file=sys.stderr)
            return 2
    if args.end <= args.start:
        print("--to must be after --from", file=sys.stderr)
        return 2

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-rebuild-rollup")
    ns = args.namespace
    rollup, events = f"r2.{ns}.person_event_daily", f"r2.{ns}.events"
    rows_in = f"slice >= {literal(args.start)} AND slice < {literal(args.end)}"
    arrived = (
        f"__ingest_ts >= {literal(args.start - SKEW)} AND __ingest_ts < {literal(args.end + SKEW)}"
        f" AND ingested_at >= {literal(args.start)} AND ingested_at < {literal(args.end)}"
    )
    rebuilt = f"""
        SELECT min(ingested_at) AS __ingest_ts, project_id,
               CAST(date_trunc('DAY', timestamp) AS TIMESTAMP_NTZ) AS day, person_key, event,
               sum(coalesce(sample_interval, 1)) AS events, min(timestamp) AS first_ts, max(timestamp) AS last_ts,
               CAST(date_trunc('HOUR', ingested_at) AS TIMESTAMP_NTZ) AS slice, min(sample_interval) AS sample_interval
        FROM {events} WHERE {arrived}
        GROUP BY project_id, date_trunc('DAY', timestamp), person_key, event, date_trunc('HOUR', ingested_at),
                 CASE WHEN timestamp >= date_trunc('HOUR', ingested_at) + INTERVAL 1 HOUR THEN timestamp END"""

    old = spark.sql(
        f"SELECT count(*) AS n, coalesce(sum(events), 0) AS e FROM {rollup} WHERE {rows_in}"
    ).collect()[0]
    new = spark.sql(
        f"SELECT count(*) AS n, coalesce(sum(events), 0) AS e FROM ({rebuilt})"
    ).collect()[0]
    print(f"rollup: {old['n']} rows holding {old['e']} events for these arrivals now")
    print(f"rollup: {new['n']} rows holding {new['e']} events once rebuilt from the events table")
    if args.dry_run:
        print("dry run: nothing changed")
        return 0

    spark.sql(f"DELETE FROM {rollup} WHERE {rows_in}")
    spark.sql(
        f"INSERT INTO {rollup} SELECT __ingest_ts, project_id, day, person_key, event, events, first_ts, last_ts, slice, sample_interval FROM ({rebuilt})"
    )
    after = spark.sql(
        f"SELECT count(*) AS n, coalesce(sum(events), 0) AS e FROM {rollup} WHERE {rows_in}"
    ).collect()[0]
    if (after["n"], after["e"]) != (new["n"], new["e"]):
        print(
            f"rollup: expected {new['n']} rows and {new['e']} events, found {after['n']} and {after['e']}",
            file=sys.stderr,
        )
        return 1
    print(f"rollup: rebuilt, {after['n']} rows holding {after['e']} events.")
    print(
        f'Now have reconciliation check it again: POST /_plovent/rollup/reconcile {{"from": "{args.start:%Y-%m-%dT%H:%M}:00Z"}}'
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
