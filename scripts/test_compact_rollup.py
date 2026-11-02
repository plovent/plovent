# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`compact_rollup.py`, against a local rollup table made as production's is, on
the daily job's Spark (`spark_testing.py`).

    uv run scripts/test_compact_rollup.py

Needs a JVM (Java 17 or 21). Part of `pnpm verify`.

A settled day of rows as ingest writes them — a row per request, person, day
and event — becomes a row per person, day, event and hour of arrival: the
events summed, the first time the least, the last the greatest; a row of an
event dated past the hour it arrived in stays apart, by its time, as ingest
keeps it; a sampled person's rows keep their weighted events, summed, and
their least weight. Every hour of arrival keeps exactly its events and its people, which
is what reconciliation
compares; a day still arriving, or already compact, is left alone; and a day
changed after the run read it is not overwritten, so an erasure committed
meanwhile is not undone. A deployment that never made the rollup's table has
nothing to compact, and the run says so rather than failing the daily job.
"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import compact_rollup
from spark_testing import check, create, insert, session

NS = "ns"
TABLE = f"r2.{NS}.{compact_rollup.TABLE}"
NOW = dt.datetime(2026, 9, 22, 12, 0)  # noqa: DTZ001 - UTC without a zone, as the tables keep time


def row(
    person: str,
    event: str,
    arrived: str,
    events: int,
    first: str,
    last: str,
    weight: int | None = None,
) -> dict:
    """A row as ingest writes it: one request's events of one person and name, at `arrived`."""
    return {
        "__ingest_ts": arrived,
        "project_id": "p",
        "day": f"{first[:10]} 00:00:00",
        "person_key": person,
        "event": event,
        "events": events,
        "first_ts": first,
        "last_ts": last,
        "slice": arrived,
        "sample_interval": weight,
    }


# fmt: off
ROWS = [
    # 2026-09-20, settled: k1's pageviews in three requests at 10:xx, one at 11:xx.
    row("k1", "$pageview", "2026-09-20 10:05:00", 2, "2026-09-20 10:04:00", "2026-09-20 10:04:30"),
    row("k1", "$pageview", "2026-09-20 10:20:00", 1, "2026-09-20 10:19:00", "2026-09-20 10:19:00"),
    row("k1", "$pageview", "2026-09-20 10:55:00", 3, "2026-09-20 10:50:00", "2026-09-20 10:54:00"),
    row("k1", "$pageview", "2026-09-20 11:10:00", 1, "2026-09-20 11:09:00", "2026-09-20 11:09:00"),
    # k1's click, and k2's pageviews in the same hour: their own rows. k2 is
    # sampled one in two, each of their events counted twice.
    row("k1", "click", "2026-09-20 10:30:00", 1, "2026-09-20 10:29:00", "2026-09-20 10:29:00"),
    row("k2", "$pageview", "2026-09-20 10:06:00", 2, "2026-09-20 10:05:00", "2026-09-20 10:05:00", 2),
    row("k2", "$pageview", "2026-09-20 10:40:00", 8, "2026-09-20 10:30:00", "2026-09-20 10:39:00", 2),
    # k2's pageviews dated past the hour they arrived in, each a row of its own
    # (ROLLUP_SCHEMA): two dated 14:00 from two requests, one dated 16:00.
    row("k2", "$pageview", "2026-09-20 10:41:00", 2, "2026-09-20 14:00:00", "2026-09-20 14:00:00", 2),
    row("k2", "$pageview", "2026-09-20 10:50:00", 2, "2026-09-20 14:00:00", "2026-09-20 14:00:00", 2),
    row("k2", "$pageview", "2026-09-20 10:52:00", 2, "2026-09-20 16:00:00", "2026-09-20 16:00:00", 2),
    # An event that happened the day before it arrived: the day it happened.
    row("k3", "signup", "2026-09-20 00:10:00", 1, "2026-09-19 23:59:00", "2026-09-19 23:59:00"),
    row("k3", "signup", "2026-09-20 00:30:00", 1, "2026-09-19 23:58:00", "2026-09-19 23:58:00"),
    # 2026-09-21, settled, already a row per group: nothing to gain.
    row("k1", "$pageview", "2026-09-21 09:00:00", 5, "2026-09-21 08:00:00", "2026-09-21 08:59:00"),
    # 2026-09-22, today, still arriving: left alone, however many rows.
    row("k1", "$pageview", "2026-09-22 09:05:00", 1, "2026-09-22 09:04:00", "2026-09-22 09:04:00"),
    row("k1", "$pageview", "2026-09-22 09:15:00", 1, "2026-09-22 09:14:00", "2026-09-22 09:14:00"),
]
# fmt: on

# (person, event, day, hour of arrival, events, first, last, __ingest_ts, sample_interval)
# fmt: off
COMPACTED = {
    ("k1", "$pageview", "2026-09-20", "2026-09-20 10:00:00", 6, "2026-09-20 10:04:00", "2026-09-20 10:54:00", "2026-09-20 10:05:00", None),
    ("k1", "$pageview", "2026-09-20", "2026-09-20 11:00:00", 1, "2026-09-20 11:09:00", "2026-09-20 11:09:00", "2026-09-20 11:10:00", None),
    ("k1", "click", "2026-09-20", "2026-09-20 10:00:00", 1, "2026-09-20 10:29:00", "2026-09-20 10:29:00", "2026-09-20 10:30:00", None),
    ("k2", "$pageview", "2026-09-20", "2026-09-20 10:00:00", 10, "2026-09-20 10:05:00", "2026-09-20 10:39:00", "2026-09-20 10:06:00", 2),
    ("k2", "$pageview", "2026-09-20", "2026-09-20 10:00:00", 4, "2026-09-20 14:00:00", "2026-09-20 14:00:00", "2026-09-20 10:41:00", 2),
    ("k2", "$pageview", "2026-09-20", "2026-09-20 10:00:00", 2, "2026-09-20 16:00:00", "2026-09-20 16:00:00", "2026-09-20 10:52:00", 2),
    ("k3", "signup", "2026-09-19", "2026-09-20 00:00:00", 2, "2026-09-19 23:58:00", "2026-09-19 23:59:00", "2026-09-20 00:10:00", None),
}
# fmt: on


def day_rows(spark, day: str) -> set[tuple]:
    fmt = "yyyy-MM-dd HH:mm:ss"
    return {
        tuple(r)
        for r in spark.sql(
            f"""SELECT person_key, event, date_format(day, 'yyyy-MM-dd'), date_format(slice, '{fmt}'), events,
                       date_format(first_ts, '{fmt}'), date_format(last_ts, '{fmt}'), date_format(__ingest_ts, '{fmt}'),
                       sample_interval
                FROM {TABLE} WHERE to_date(__ingest_ts) = DATE '{day}'"""
        ).collect()
    }


def by_hour(spark) -> list[tuple]:
    """What reconciliation compares: each hour of arrival's events and people."""
    return [
        tuple(r)
        for r in spark.sql(
            f"""SELECT date_format(date_trunc('HOUR', slice), 'yyyy-MM-dd HH') AS h, sum(events),
                       count(DISTINCT person_key) FROM {TABLE} GROUP BY 1 ORDER BY 1"""
        ).collect()
    ]


class Racing:
    """A session whose first read of the table's snapshots lets another writer commit right after it."""

    def __init__(self, spark, race):
        self.spark, self.race, self.raced = spark, race, False

    def sql(self, text: str):
        if self.raced or ".snapshots" not in text:
            return self.spark.sql(text)
        rows = self.spark.sql(text).collect()
        self.raced = True
        self.race()

        class Collected:
            def collect(self):
                return rows

        return Collected()


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="compact-rollup-") as warehouse:
        spark = session(warehouse, "test-compact-rollup")
        create(spark, NS, compact_rollup.TABLE)
        insert(spark, NS, compact_rollup.TABLE, ROWS)
        hours = by_hour(spark)

        check(
            "the settled days whose rows would shrink, and to how many",
            [(f"{d}", n, g) for d, n, g in compact_rollup.days_to_compact(spark, TABLE, NOW)],
            [("2026-09-20", 12, 7)],
        )
        done = compact_rollup.compact_day(spark, TABLE, dt.date(2026, 9, 20))
        check(
            "a day compacted",
            (done["rows_before"], done["rows_after"], done["events"]),
            (12, 7, 26),
        )
        check(
            "to a row per person, day, event and hour of arrival, and each time dated past it",
            day_rows(spark, "2026-09-20"),
            COMPACTED,
        )
        check("every hour of arrival keeps its events and its people", by_hour(spark), hours)
        check("and nothing is left to do", compact_rollup.days_to_compact(spark, TABLE, NOW), [])
        check(
            "today is left as it arrived",
            len(day_rows(spark, "2026-09-22")),
            2,
        )

        # A day changed after the run read it — an erasure, say — is not overwritten.
        create(spark, NS, compact_rollup.TABLE)
        insert(spark, NS, compact_rollup.TABLE, ROWS)
        late = row(
            "k9", "click", "2026-09-20 18:00:00", 1, "2026-09-20 17:59:00", "2026-09-20 17:59:00"
        )
        racing = Racing(spark, lambda: insert(spark, NS, compact_rollup.TABLE, [late]))
        try:
            compact_rollup.compact_day(racing, TABLE, dt.date(2026, 9, 20))
            refused = False
        except Exception as error:  # noqa: BLE001
            refused = "conflict" in str(error).lower() or "validation" in str(error).lower()
        check("a day written to after the run read it is not overwritten", refused, True)
        check(
            "and keeps what was written since",
            (
                "k9",
                "click",
                "2026-09-20",
                "2026-09-20 18:00:00",
                1,
                "2026-09-20 17:59:00",
                "2026-09-20 17:59:00",
                "2026-09-20 18:00:00",
                None,
            )
            in day_rows(spark, "2026-09-20"),
            True,
        )

        # As the daily job runs it: a dry run changes nothing, a run compacts
        # every settled day, a second finds nothing. Its clock is the real one,
        # to which every day here is settled.
        create(spark, NS, compact_rollup.TABLE)
        insert(spark, NS, compact_rollup.TABLE, ROWS)
        compact_rollup.session = lambda *args: spark
        token = Path(warehouse) / "token"
        token.write_text("unused")
        argv = [
            "compact_rollup.py",
            "--account",
            "a",
            "--bucket",
            "b",
            "--token-file",
            str(token),
            "--namespace",
            NS,
        ]
        sys.argv = [*argv, "--dry-run"]
        check("a dry run", compact_rollup.main(), 0)
        check("changes nothing", len(day_rows(spark, "2026-09-20")), 12)
        sys.argv = argv
        check("a run", compact_rollup.main(), 0)
        check(
            "compacts every settled day",
            (len(day_rows(spark, "2026-09-20")), len(day_rows(spark, "2026-09-22"))),
            (7, 1),
        )
        check("and a second finds nothing", compact_rollup.main(), 0)

        # A deployment that never made the rollup's stream has no table: nothing to do.
        spark.sql(f"DROP TABLE {TABLE}")
        check("a deployment without the rollup has nothing to compact", compact_rollup.main(), 0)
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
