# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`expire_signals.py`, against local Iceberg tables in a temporary directory.

    uv run scripts/test_expire_signals.py

Needs a JVM (Java 17 or 21). On the daily job's Spark, against tables made
as production's are (`spark_testing.py`). Part of `pnpm verify`.

Logs that arrived on each side of the cutoff, in both their tables: those
before the day 14 days ago go, a partition at a time, with no file
rewritten; the rest stay. Metrics the same, by the day 30 days ago, and
neither signal's run touches the other's tables. A dry run changes nothing;
a deployment without the tables is passed over.

And logs stamped with their days at intake: each day's expired tiers go, a
day whose every tier has expired whole, with no file rewritten, and a day
partly expired by its tiers' rows; none kept past the cap, but spans'
attribute counts, which keep traces' days; a row with no stamp keeping
`--days`.

And recordings' rows and console lines, stamped with their recording's
days, expired as stamped logs are; heatmaps' points past 90 days, whole
days; and events kept for a time: whole days, whoever's, where every
project keeps them the same days, else one project's own; what was made
from them going by when their events arrived, however late it was written;
people never.
"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import expire_signals
from spark_testing import check, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

NOW = dt.datetime(2026, 10, 2, 12, 0)  # noqa: DTZ001 - UTC without a zone, as the tables keep time

# Arrivals: the cutoff is 2026-09-18 00:00, the start of the day 14 days ago.
ARRIVALS = [
    ("old", "2026-09-10 08:00:00"),
    ("last-expired", "2026-09-17 23:59:59"),
    ("first-kept", "2026-09-18 00:00:00"),
    ("recent", "2026-10-02 11:00:00"),
]


def left(spark, table: str, column: str) -> set[str]:
    return {r[0] for r in spark.sql(f"SELECT {column} FROM r2.ns.{table}").collect()}


def left_in(spark, namespace: str, table: str, column: str) -> set[str]:
    return {r[0] for r in spark.sql(f"SELECT {column} FROM r2.{namespace}.{table}").collect()}


def added_files(spark, namespace: str, table: str) -> list[int]:
    """Each snapshot's added data files, oldest first: none for a delete of whole files."""
    rows = spark.sql(
        f"SELECT summary FROM r2.{namespace}.{table}.snapshots ORDER BY committed_at"
    ).collect()
    return [int(row["summary"].get("added-data-files", "0")) for row in rows]


def data_files_rewritten(spark, table: str) -> int:
    """Files a delete added: none, where it drops partitions whole."""
    rows = spark.sql(
        f"SELECT summary FROM r2.ns.{table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()
    return int(rows[0]["summary"].get("added-data-files", "0"))


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="expire-signals-") as warehouse:
        spark = session(warehouse, "test-expire-signals")
        check(
            "nothing to do where there are no tables",
            expire_signals.expire(spark, "ns", NOW, 14),
            0,
        )

        create_table(spark, "ns", "logs")
        create_table(spark, "ns", "log_attributes")
        insert_rows(
            spark,
            "ns",
            "logs",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "observed_timestamp": at,
                    "body": uuid,
                }
                for uuid, at in ARRIVALS
            ],
        )
        insert_rows(
            spark,
            "ns",
            "log_attributes",
            [
                {"__ingest_ts": at, "time_bucket": at, "attribute_key": uuid, "attribute_count": 1}
                for uuid, at in ARRIVALS
            ],
        )

        check(
            "the cutoff is the start of the day 14 days ago",
            expire_signals.cutoff(NOW, 14),
            dt.datetime(2026, 9, 18),  # noqa: DTZ001
        )
        check("a dry run", expire_signals.expire(spark, "ns", NOW, 14, dry_run=True), 0)
        check("changes nothing", len(left(spark, "logs", "uuid")), 4)

        check("a run", expire_signals.expire(spark, "ns", NOW, 14), 0)
        check(
            "keeps the records that arrived since",
            left(spark, "logs", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and their attributes counted",
            left(spark, "log_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )
        check("drops the days whole, rewriting no file", data_files_rewritten(spark, "logs"), 0)
        check("again, nothing more", expire_signals.expire(spark, "ns", NOW, 14), 0)
        check("and leaves the rest", left(spark, "logs", "uuid"), {"first-kept", "recent"})

        # Metrics: the cutoff is 2026-09-02 00:00, the start of the day 30 days ago.
        check(
            "metrics without their tables: nothing to do",
            expire_signals.expire(spark, "ns", NOW, 30, signal="metrics"),
            0,
        )
        create_table(spark, "ns", "metrics")
        create_table(spark, "ns", "metric_attributes")
        points = [
            ("old", "2026-08-25 08:00:00"),
            ("last-expired", "2026-09-01 23:59:59"),
            ("first-kept", "2026-09-02 00:00:00"),
            ("recent", "2026-10-02 11:00:00"),
        ]
        insert_rows(
            spark,
            "ns",
            "metrics",
            [
                {"__ingest_ts": at, "uuid": uuid, "timestamp": at, "observed_timestamp": at}
                for uuid, at in points
            ],
        )
        insert_rows(
            spark,
            "ns",
            "metric_attributes",
            [
                {
                    "__ingest_ts": at,
                    "time_bucket": at,
                    "last_seen": at,
                    "attribute_key": uuid,
                    "attribute_count": 1,
                }
                for uuid, at in points
            ],
        )
        check(
            "the metrics' cutoff is the start of the day 30 days ago",
            expire_signals.cutoff(NOW, 30),
            dt.datetime(2026, 9, 2),  # noqa: DTZ001
        )
        check("a metrics run", expire_signals.expire(spark, "ns", NOW, 30, signal="metrics"), 0)
        check(
            "keeps the points that arrived since",
            left(spark, "metrics", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and their attributes counted",
            left(spark, "metric_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )
        check(
            "and leaves the logs as they were",
            left(spark, "logs", "uuid"),
            {"first-kept", "recent"},
        )

        # Traces: spans alone, their attribute counts being logs'. Cutoff as logs'.
        check(
            "traces without their table: nothing to do",
            expire_signals.expire(spark, "ns", NOW, 14, signal="traces"),
            0,
        )
        create_table(spark, "ns", "spans")
        spans = [
            ("old", "2026-09-10 08:00:00"),
            ("last-expired", "2026-09-17 23:59:59"),
            ("first-kept", "2026-09-18 00:00:00"),
            ("recent", "2026-10-02 11:00:00"),
        ]
        insert_rows(
            spark,
            "ns",
            "spans",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "end_time": at,
                    "observed_timestamp": at,
                }
                for uuid, at in spans
            ],
        )
        check("a traces run", expire_signals.expire(spark, "ns", NOW, 14, signal="traces"), 0)
        check(
            "keeps the spans that arrived since",
            left(spark, "spans", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and leaves the logs' attribute counts to logs",
            left(spark, "log_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )

        # Stamped logs: the 14-day cutoff is 2026-09-18, the 30-day 2026-09-02, the 60-day 2026-08-03.
        create_table(spark, "tiers", "logs")
        create_table(spark, "tiers", "log_attributes")
        # fmt: off
        stamped = [
            ("aug20-14", "2026-08-20 09:00:00", 14),
            ("aug20-90", "2026-08-20 10:00:00", 90),  # Capped at 30: gone with its day.
            ("sep10-14", "2026-09-10 09:00:00", 14),
            ("sep10-30", "2026-09-10 10:00:00", 30),
            ("sep10-none", "2026-09-10 11:00:00", None),  # `--days`: 14.
            ("sep25-14", "2026-09-25 09:00:00", 14),
        ]
        counted = [
            ("log-aug20", "2026-08-20 09:00:00", 14, "log"),
            ("span-aug20", "2026-08-20 09:00:00", 60, "span"),  # Traces' days: the cap does not reach.
            ("resource-aug10", "2026-08-10 09:00:00", 90, "resource"),
        ]
        # fmt: on
        insert_rows(
            spark,
            "tiers",
            "logs",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "observed_timestamp": at,
                    "retention_days": days,
                }
                for uuid, at, days in stamped
            ],
        )
        insert_rows(
            spark,
            "tiers",
            "log_attributes",
            [
                {
                    "__ingest_ts": at,
                    "time_bucket": at,
                    "attribute_key": key,
                    "attribute_type": kind,
                    "attribute_count": 1,
                    "retention_days": days,
                }
                for key, at, days, kind in counted
            ],
        )
        check(
            "stamped: a dry run",
            expire_signals.expire(spark, "tiers", NOW, 14, dry_run=True, max_days=30),
            0,
        )
        check("changes nothing", len(left_in(spark, "tiers", "logs", "uuid")), 6)
        check(
            "stamped: a run under a cap of 30",
            expire_signals.expire(spark, "tiers", NOW, 14, max_days=30),
            0,
        )
        check(
            "keeps each day's tiers yet to expire, and nothing past the cap",
            left_in(spark, "tiers", "logs", "uuid"),
            {"sep10-30", "sep25-14"},
        )
        check(
            "drops a day whose every tier expired whole, rewriting no file",
            added_files(spark, "tiers", "logs")[-2],
            0,
        )
        check(
            "and takes a day's expired tiers out of it",
            added_files(spark, "tiers", "logs")[-1] > 0,
            True,
        )
        check(
            "keeps spans' attribute counts their own days, past logs' cap",
            left_in(spark, "tiers", "log_attributes", "attribute_key"),
            {"span-aug20"},
        )
        check(
            "again, nothing more",
            expire_signals.expire(spark, "tiers", NOW, 14, max_days=30),
            0,
        )
        check(
            "and leaves the rest",
            left_in(spark, "tiers", "logs", "uuid"),
            {"sep10-30", "sep25-14"},
        )

        recordings(spark)
        heatmaps(spark)
        events(spark)
        spark.stop()
    return 0


def recordings(spark) -> None:
    """Recordings' rows and console lines, each stamped with its recording's days."""
    check(
        "recordings without their tables: nothing to do",
        expire_signals.expire(spark, "replay", NOW, 30, signal="recordings"),
        0,
    )
    create_table(spark, "replay", "session_replay_events")
    create_table(spark, "replay", "console_logs")
    # The 30-day cutoff is 2026-09-02, the 90-day 2026-07-04.
    # fmt: off
    stamped = [
        ("jun30-30", "2026-06-30 10:00:00", 30),
        ("jun30-90", "2026-06-30 11:00:00", 90),  # Its day's every tier expired: gone whole.
        ("sep01-30", "2026-09-01 23:59:59", 30),
        ("sep01-90", "2026-09-01 10:00:00", 90),  # Kept while its 90 days run.
        ("sep02-30", "2026-09-02 00:00:00", 30),
    ]
    # fmt: on
    insert_rows(
        spark,
        "replay",
        "session_replay_events",
        [
            {
                "__ingest_ts": at,
                "session_id": session_id,
                "first_timestamp": at,
                "last_timestamp": at,
                "urls": "[]",
                "retention_period_days": days,
            }
            for session_id, at, days in stamped
        ],
    )
    insert_rows(
        spark,
        "replay",
        "console_logs",
        [
            {
                "__ingest_ts": at,
                "session_id": session_id,
                "timestamp": at,
                "level": "info",
                "message": session_id,
                "retention_period_days": days,
            }
            for session_id, at, days in stamped
        ],
    )
    check(
        "a recordings dry run",
        expire_signals.expire(spark, "replay", NOW, 30, dry_run=True, signal="recordings"),
        0,
    )
    check(
        "changes nothing",
        len(left_in(spark, "replay", "session_replay_events", "session_id")),
        5,
    )
    check(
        "a recordings run", expire_signals.expire(spark, "replay", NOW, 30, signal="recordings"), 0
    )
    kept = {"sep01-90", "sep02-30"}
    check(
        "keeps each recording's rows until its own days have passed since they arrived",
        left_in(spark, "replay", "session_replay_events", "session_id"),
        kept,
    )
    check(
        "and its console lines with them",
        left_in(spark, "replay", "console_logs", "message"),
        kept,
    )
    check(
        "again, nothing more",
        expire_signals.expire(spark, "replay", NOW, 30, signal="recordings"),
        0,
    )
    check(
        "and leaves the rest",
        left_in(spark, "replay", "session_replay_events", "session_id"),
        kept,
    )


def heatmaps(spark) -> None:
    """Heatmaps' points, 90 days from the day they arrived: the cutoff is 2026-07-04."""
    check(
        "heatmaps without their table: nothing to do",
        expire_signals.expire(spark, "maps", NOW, 90, signal="heatmaps"),
        0,
    )
    create_table(spark, "maps", "heatmaps")
    points = [
        ("old", "2026-06-01 08:00:00"),
        ("last-expired", "2026-07-03 23:59:59"),
        ("first-kept", "2026-07-04 00:00:00"),
        ("recent", "2026-10-02 11:00:00"),
    ]
    insert_rows(
        spark,
        "maps",
        "heatmaps",
        [
            {"__ingest_ts": at, "session_id": point, "timestamp": at, "type": "click"}
            for point, at in points
        ],
    )
    check("a heatmaps run", expire_signals.expire(spark, "maps", NOW, 90, signal="heatmaps"), 0)
    check(
        "keeps the points that arrived since the day 90 days ago",
        left_in(spark, "maps", "heatmaps", "session_id"),
        {"first-kept", "recent"},
    )
    check("drops the days whole", data_files_rewritten_in(spark, "maps", "heatmaps"), 0)


def data_files_rewritten_in(spark, namespace: str, table: str) -> int:
    rows = spark.sql(
        f"SELECT summary FROM r2.{namespace}.{table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()
    return int(rows[0]["summary"].get("added-data-files", "0"))


def made(spark, namespace: str) -> None:
    """Events of three projects, what was made from them, and people, on each side of 2026-09-02."""
    for table in (
        "events",
        "person_event_daily",
        "person_event_first",
        "person_event_revenue",
        "event_counts_15m",
        "persons",
    ):
        create_table(spark, namespace, table)
    # fmt: off
    happened = [
        ("shop-old", "shop", "2026-08-20 10:00:00"),
        ("blog-old", "blog", "2026-09-01 23:59:59"),
        ("other-old", "other", "2026-08-25 10:00:00"),  # A project no longer listed.
        ("shop-new", "shop", "2026-09-02 00:00:00"),
        ("blog-new", "blog", "2026-09-30 10:00:00"),
    ]
    # fmt: on
    for table in ("events", "person_event_first", "person_event_revenue"):
        insert_rows(
            spark,
            namespace,
            table,
            [
                # A first or a revenue row is written by reconciliation, long after its event arrived.
                {
                    "__ingest_ts": "2026-09-20 10:00:00" if table != "events" else at,
                    "event_id": key,
                    "project_id": project,
                    "event": key,
                    "timestamp": at,
                    "ingested_at": at,
                }
                for key, project, at in happened
            ],
        )
    insert_rows(
        spark,
        namespace,
        "person_event_daily",
        [
            # A backfilled row lands long after the hour its events arrived in, which `slice` keeps.
            {
                "__ingest_ts": "2026-09-10 10:00:00",
                "project_id": project,
                "day": at,
                "event": key,
                "events": 1,
                "first_ts": at,
                "last_ts": at,
                "slice": at,
            }
            for key, project, at in happened
        ],
    )
    insert_rows(
        spark,
        namespace,
        "event_counts_15m",
        [
            # A mending row is written long after the hour it mends.
            {
                "__ingest_ts": "2026-09-25 10:00:00",
                "project_id": project,
                "bucket": at,
                "event": key,
                "events": 1,
                "slice": at,
            }
            for key, project, at in happened
        ],
    )
    insert_rows(
        spark,
        namespace,
        "persons",
        [
            {"__ingest_ts": "2026-08-01 10:00:00", "id": "person-of-old", "project_id": "shop"},
        ],
    )


def events(spark) -> None:
    """Events kept for a time, and what was made from them: the 30-day cutoff is 2026-09-02."""
    check(
        "the same days for every project: one whole-day group",
        expire_signals.retention_groups({"shop": 30, "blog": 30}),
        [(30, None)],
    )
    check(
        "one project's days: its own group",
        expire_signals.retention_groups({"shop": 30, "blog": None}),
        [(30, ["shop"])],
    )
    check(
        "different days: a group each",
        expire_signals.retention_groups({"shop": 30, "blog": 60}),
        [(30, ["shop"]), (60, ["blog"])],
    )
    check(
        "every project keeping them: nothing to do",
        expire_signals.expire_events(spark, "nowhere", NOW, {"shop": None}),
        0,
    )
    check(
        "a project that is no project's id is refused",
        expire_signals.expire_events(spark, "nowhere", NOW, {"shop'; DROP": 30}),
        2,
    )

    made(spark, "every")
    every = {"shop": 30, "blog": 30}
    check(
        "an events dry run",
        expire_signals.expire_events(spark, "every", NOW, every, dry_run=True),
        0,
    )
    check("changes nothing", len(left_in(spark, "every", "events", "event_id")), 5)
    check("an events run", expire_signals.expire_events(spark, "every", NOW, every), 0)
    new = {"shop-new", "blog-new"}
    check(
        "keeps what arrived since, whoever's, every project keeping the same days",
        left_in(spark, "every", "events", "event_id"),
        new,
    )
    check("drops the events' days whole", data_files_rewritten_in(spark, "every", "events"), 0)
    for table, column in (
        ("person_event_daily", "event"),
        ("person_event_first", "event_id"),
        ("person_event_revenue", "event_id"),
        ("event_counts_15m", "event"),
    ):
        check(
            f"and what was made from them, by when their events arrived: {table}",
            left_in(spark, "every", table, column),
            new,
        )
    check(
        "never people",
        left_in(spark, "every", "persons", "id"),
        {"person-of-old"},
    )

    made(spark, "some")
    some = {"shop": 30, "blog": None}
    check("a run for one project", expire_signals.expire_events(spark, "some", NOW, some), 0)
    check(
        "takes only that project's past its days",
        left_in(spark, "some", "events", "event_id"),
        {"blog-old", "other-old", "shop-new", "blog-new"},
    )
    check(
        "and only its rows made from them",
        left_in(spark, "some", "event_counts_15m", "event"),
        {"blog-old", "other-old", "shop-new", "blog-new"},
    )

    # A deployment without the derived tables: the events alone.
    create_table(spark, "bare", "events")
    insert_rows(
        spark,
        "bare",
        "events",
        [{"__ingest_ts": "2026-08-20 10:00:00", "event_id": "old", "project_id": "shop"}],
    )
    check(
        "a deployment without the derived tables",
        expire_signals.expire_events(spark, "bare", NOW, {"shop": 30}),
        0,
    )
    check("expires its events alone", left_in(spark, "bare", "events", "event_id"), set())


if __name__ == "__main__":
    sys.exit(main())
