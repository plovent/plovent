# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`compact_firsts.py`, against a local Iceberg table in a temporary directory.

    uv run scripts/test_compact_firsts.py

Needs a JVM (Java 17 or 21). On the daily job's Spark, against a table made
as production's is (`spark_testing.py`). Part of `pnpm verify`.

Each pair is one way the table grows, and the answer is what must be left:
a row superseded by a later write in another day's partition, a copy in a
day of its own, two events sharing a first millisecond, rows in a day still
arriving, a copy whose time a retried batch corrected differently. Then the
write it must refuse: a day changed after the snapshot it read.
"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import compact_firsts
from spark_testing import check, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

TABLE = "r2.ns.person_event_first"
NOW = dt.datetime(2026, 9, 25, 12, 0)  # noqa: DTZ001 - UTC without a zone, as the tables keep time


def at(text: str) -> dt.datetime:
    return dt.datetime.fromisoformat(text)


# (event_id, person_key, event, timestamp, __ingest_ts): ingested_at is a minute after it happened.
ROWS = [
    # A late event, written days later, supersedes the first first.
    ("e1", "k1", "click", "2026-09-20 10:00:00", "2026-09-20 11:00:00"),
    ("e2", "k1", "click", "2026-09-20 09:00:00", "2026-09-22 09:00:00"),
    # A send landed twice: the copy is a day's only row.
    ("e3", "k2", "click", "2026-09-20 12:00:00", "2026-09-20 13:00:00"),
    ("e3", "k2", "click", "2026-09-20 12:00:00", "2026-09-21 10:00:00"),
    # Two events at the first millisecond: both kept.
    ("e4", "k3", "signup", "2026-09-20 14:00:00", "2026-09-20 15:00:00"),
    ("e5", "k3", "signup", "2026-09-20 14:00:00", "2026-09-20 15:00:00"),
    # Today's, still arriving: left alone, superseded or not.
    ("e6", "k4", "click", "2026-09-25 10:00:00", "2026-09-25 10:30:00"),
    ("e7", "k4", "click", "2026-09-25 09:00:00", "2026-09-25 11:00:00"),
    # Superseded by a row written today: gone from its settled day, today's kept.
    ("e8", "k5", "click", "2026-09-20 15:00:00", "2026-09-20 16:00:00"),
    ("e9", "k5", "click", "2026-09-20 01:00:00", "2026-09-25 11:00:00"),
    # A retried batch's copy, its time corrected later: not at the first.
    ("e10", "k6", "click", "2026-09-22 10:00:00", "2026-09-22 10:01:00"),
    ("e10", "k6", "click", "2026-09-22 10:00:00.250", "2026-09-22 10:02:00"),
    # And one corrected earlier, arriving after: the copy at the first is kept,
    # though the other arrived first.
    ("e11", "k6", "signup", "2026-09-22 11:00:00.500", "2026-09-22 11:01:00"),
    ("e11", "k6", "signup", "2026-09-22 11:00:00", "2026-09-22 11:05:00"),
    # A pair of one row.
    ("e12", "k7", "click", "2026-09-20 17:00:00", "2026-09-20 18:00:00"),
]

LEFT = {
    # (event_id, timestamp, day of __ingest_ts)
    ("e2", "2026-09-20 09:00:00", "2026-09-22"),
    ("e3", "2026-09-20 12:00:00", "2026-09-20"),
    ("e4", "2026-09-20 14:00:00", "2026-09-20"),
    ("e5", "2026-09-20 14:00:00", "2026-09-20"),
    ("e6", "2026-09-25 10:00:00", "2026-09-25"),
    ("e7", "2026-09-25 09:00:00", "2026-09-25"),
    ("e9", "2026-09-20 01:00:00", "2026-09-25"),
    ("e10", "2026-09-22 10:00:00", "2026-09-22"),
    ("e11", "2026-09-22 11:00:00", "2026-09-22"),
    ("e12", "2026-09-20 17:00:00", "2026-09-20"),
}


def create(spark) -> None:
    create_table(spark, "ns", "person_event_first")
    insert(spark, ROWS)


def insert(spark, rows) -> None:
    insert_rows(
        spark,
        "ns",
        "person_event_first",
        [
            {
                "__ingest_ts": ingest,
                "event_id": e,
                "project_id": "p",
                "event": name,
                "timestamp": ts,
                "ingested_at": at(ts) + dt.timedelta(minutes=1),
                "person_key": key,
                "properties": "{}",
            }
            for e, key, name, ts, ingest in rows
        ],
    )


def left(spark) -> set[tuple[str, str, str]]:
    return {
        (r["event_id"], r["ts"].rstrip("0").rstrip(".") if "." in r["ts"] else r["ts"], r["d"])
        for r in spark.sql(
            f"""SELECT event_id, date_format(timestamp, 'yyyy-MM-dd HH:mm:ss.SSS') AS ts,
                       date_format(__ingest_ts, 'yyyy-MM-dd') AS d FROM {TABLE}"""
        ).collect()
    }


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="compact-firsts-") as warehouse:
        spark = session(warehouse, "test-compact-firsts")
        create(spark)

        snapshot = compact_firsts.latest_snapshot(spark, TABLE)
        source = f"{TABLE} VERSION AS OF {snapshot}"
        kept = compact_firsts.kept_rows(spark, source)
        days = compact_firsts.days_to_compact(spark, source, kept, NOW)
        check(
            "the settled days holding something to drop, and what each keeps",
            [(f"{d}", n, k) for d, n, k in days],
            [("2026-09-20", 6, 4), ("2026-09-21", 1, 0), ("2026-09-22", 5, 3)],
        )

        check("a run compacts them", compact_firsts.compact(spark, TABLE, NOW), 0)
        check("and leaves each pair's first events, each once", left(spark), LEFT)
        check("nothing is lost", compact_firsts.lost_firsts(spark, source, TABLE), 0)
        check("a second run finds nothing", compact_firsts.compact(spark, TABLE, NOW), 0)
        check(
            "and nothing to drop",
            compact_firsts.days_to_compact(
                spark, TABLE, compact_firsts.kept_rows(spark, TABLE), NOW
            ),
            [],
        )

        # A day changed after the snapshot a run read: its write is refused.
        create(spark)
        snapshot = compact_firsts.latest_snapshot(spark, TABLE)
        kept = compact_firsts.kept_rows(spark, f"{TABLE} VERSION AS OF {snapshot}").persist()
        kept.count()
        insert(spark, [("e13", "k8", "click", "2026-09-20 20:00:00", "2026-09-20 21:00:00")])
        try:
            compact_firsts.compact_day(spark, TABLE, snapshot, kept, dt.date(2026, 9, 20))
            refused = False
        except Exception as error:  # noqa: BLE001
            refused = "conflict" in str(error).lower() or "validation" in str(error).lower()
        check("a day written to after the snapshot is not overwritten", refused, True)
        check(
            "and keeps the row written since",
            ("e13", "2026-09-20 20:00:00", "2026-09-20") in left(spark),
            True,
        )
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
