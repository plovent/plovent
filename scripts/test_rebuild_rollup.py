# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`rebuild_rollup.py`, against local events and rollup tables made as
production's are, on the daily job's Spark (`spark_testing.py`).

    uv run scripts/test_rebuild_rollup.py

Needs a JVM (Java 17 or 21). Part of `pnpm verify`.

The rollup is wrong for an hour of arrivals — a send lost, another landed
twice — and right either side. Rebuilt for that hour, it holds exactly what
the events that arrived in it add up to, in the rollup's own columns and
order — a sampled person's events each as many as it stands for, the row
their least — and the hours either side are as they were. A dry run changes
nothing, and a range that is not whole hours, or runs backwards, or says no
offset, is refused before anything is read.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import io
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import rebuild_rollup
from spark_testing import check, create, insert, session

NS = "ns"
ROLLUP, EVENTS = f"r2.{NS}.person_event_daily", f"r2.{NS}.events"

# (event_id, person_key, event, happened, arrived[, sample_interval])
ARRIVALS = [
    ("e1", "k1", "$pageview", "2026-09-20 10:01:00", "2026-09-20 10:02:00"),
    ("e2", "k1", "$pageview", "2026-09-20 10:30:00", "2026-09-20 10:31:00"),
    # The hour to rebuild: 11:00 to 12:00.
    ("e3", "k1", "$pageview", "2026-09-20 11:05:00", "2026-09-20 11:06:00"),
    ("e4", "k1", "$pageview", "2026-09-20 11:40:00", "2026-09-20 11:41:00"),
    ("e5", "k1", "click", "2026-09-20 11:10:00", "2026-09-20 11:12:00"),
    # k2 sampled one in three: each event stands for three.
    ("e6", "k2", "$pageview", "2026-09-20 11:20:00", "2026-09-20 11:21:00", 3),
    # Happened the day before, arrived in the hour: the day it happened.
    ("e7", "k3", "signup", "2026-09-19 23:59:00", "2026-09-20 11:00:30"),
    # Dated past the hour they arrived in: a row for each time (ROLLUP_SCHEMA).
    ("e9", "k1", "$pageview", "2026-09-20 15:00:00", "2026-09-20 11:30:00"),
    ("e10", "k1", "$pageview", "2026-09-20 15:00:00", "2026-09-20 11:31:00"),
    ("e11", "k1", "$pageview", "2026-09-20 19:00:00", "2026-09-20 11:32:00"),
    ("e8", "k2", "$pageview", "2026-09-20 12:10:00", "2026-09-20 12:11:00", 3),
]


def event(
    event_id: str, key: str, name: str, happened: str, arrived: str, weight: int | None = None
) -> dict:
    # Pipelines stamps a row a few seconds after the Worker received it.
    stamped = dt.datetime.fromisoformat(arrived) + dt.timedelta(seconds=20)
    return {
        "__ingest_ts": f"{stamped:%Y-%m-%d %H:%M:%S}",
        "event_id": event_id,
        "project_id": "p",
        "event": name,
        "timestamp": happened,
        "ingested_at": arrived,
        "distinct_id": f"d-{key}",
        "person_id": f"p-{key}",
        "person_key": key,
        "properties": "{}",
        "person_properties": "{}",
        "person_mode": "full",
        "groups": "{}",
        "sample_interval": weight,
    }


def cell(
    key: str,
    name: str,
    day: str,
    events: int,
    first: str,
    last: str,
    hour: str,
    arrived: str,
    weight: int | None = None,
) -> dict:
    return {
        "__ingest_ts": arrived,
        "project_id": "p",
        "day": f"{day} 00:00:00",
        "person_key": key,
        "event": name,
        "events": events,
        "first_ts": first,
        "last_ts": last,
        "slice": hour,
        "sample_interval": weight,
    }


# Right for 10:00 and 12:00; for 11:00, k1's click never landed and k2's pageview landed twice.
# fmt: off
ROLLUP_ROWS = [
    cell("k1", "$pageview", "2026-09-20", 2, "2026-09-20 10:01:00", "2026-09-20 10:30:00", "2026-09-20 10:00:00", "2026-09-20 10:02:00"),
    cell("k1", "$pageview", "2026-09-20", 2, "2026-09-20 11:05:00", "2026-09-20 11:40:00", "2026-09-20 11:00:00", "2026-09-20 11:06:00"),
    cell("k2", "$pageview", "2026-09-20", 3, "2026-09-20 11:20:00", "2026-09-20 11:20:00", "2026-09-20 11:00:00", "2026-09-20 11:21:00", 3),
    cell("k2", "$pageview", "2026-09-20", 3, "2026-09-20 11:20:00", "2026-09-20 11:20:00", "2026-09-20 11:00:00", "2026-09-20 11:21:00", 3),
    cell("k3", "signup", "2026-09-19", 1, "2026-09-19 23:59:00", "2026-09-19 23:59:00", "2026-09-20 11:00:00", "2026-09-20 11:00:30"),
    cell("k2", "$pageview", "2026-09-20", 3, "2026-09-20 12:10:00", "2026-09-20 12:10:00", "2026-09-20 12:00:00", "2026-09-20 12:11:00", 3),
]
# fmt: on

# (person, event, day, events, first, last, slice, __ingest_ts, sample_interval): the 11:00 hour, from its events.
# fmt: off
REBUILT = [
    ("k1", "$pageview", "2026-09-20", 1, "2026-09-20 19:00:00", "2026-09-20 19:00:00", "2026-09-20 11:00:00", "2026-09-20 11:32:00", None),
    ("k1", "$pageview", "2026-09-20", 2, "2026-09-20 11:05:00", "2026-09-20 11:40:00", "2026-09-20 11:00:00", "2026-09-20 11:06:00", None),
    ("k1", "$pageview", "2026-09-20", 2, "2026-09-20 15:00:00", "2026-09-20 15:00:00", "2026-09-20 11:00:00", "2026-09-20 11:30:00", None),
    ("k1", "click", "2026-09-20", 1, "2026-09-20 11:10:00", "2026-09-20 11:10:00", "2026-09-20 11:00:00", "2026-09-20 11:12:00", None),
    ("k2", "$pageview", "2026-09-20", 3, "2026-09-20 11:20:00", "2026-09-20 11:20:00", "2026-09-20 11:00:00", "2026-09-20 11:21:00", 3),
    ("k3", "signup", "2026-09-19", 1, "2026-09-19 23:59:00", "2026-09-19 23:59:00", "2026-09-20 11:00:00", "2026-09-20 11:00:30", None),
]
# fmt: on


def rollup(spark, hour: str | None = None) -> list[tuple]:
    fmt = "yyyy-MM-dd HH:mm:ss"
    where = f"WHERE date_format(slice, '{fmt}') = '{hour}'" if hour else ""
    return sorted(
        tuple(r)
        for r in spark.sql(
            f"""SELECT person_key, event, date_format(day, 'yyyy-MM-dd'), events, date_format(first_ts, '{fmt}'),
                       date_format(last_ts, '{fmt}'), date_format(slice, '{fmt}'), date_format(__ingest_ts, '{fmt}'),
                       sample_interval
                FROM {ROLLUP} {where}"""
        ).collect()
    )


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="rebuild-rollup-") as warehouse:
        spark = session(warehouse, "test-rebuild-rollup")
        create(spark, NS, "events")
        create(spark, NS, "person_event_daily")
        insert(spark, NS, "events", [event(*e) for e in ARRIVALS])
        insert(spark, NS, "person_event_daily", ROLLUP_ROWS)
        either_side = [r for r in rollup(spark) if r[6] != "2026-09-20 11:00:00"]

        rebuild_rollup.session = lambda *args: spark
        token = Path(warehouse) / "token"
        token.write_text("unused")
        argv = [
            "rebuild_rollup.py",
            "--account",
            "a",
            "--bucket",
            "b",
            "--token-file",
            str(token),
            "--namespace",
            NS,
        ]
        hour = ["--from", "2026-09-20T11:00Z", "--to", "2026-09-20T12:00Z"]

        sys.argv = [*argv, *hour, "--dry-run"]
        check("a dry run", rebuild_rollup.main(), 0)
        check("changes nothing", len(rollup(spark, "2026-09-20 11:00:00")), 4)

        sys.argv = [*argv, *hour]
        check("a rebuild", rebuild_rollup.main(), 0)
        check(
            "holds exactly what the hour's events add up to",
            rollup(spark, "2026-09-20 11:00:00"),
            REBUILT,
        )
        check(
            "and the hours either side are as they were",
            [r for r in rollup(spark) if r[6] != "2026-09-20 11:00:00"],
            either_side,
        )

        # Refused before anything is read.
        def untouched(*args):
            raise AssertionError("Spark was started for a range that is not one")

        rebuild_rollup.session = untouched
        for label, times in [
            (
                "a range that is not whole hours",
                ["--from", "2026-09-20T11:30Z", "--to", "2026-09-20T12:00Z"],
            ),
            (
                "a range that runs backwards",
                ["--from", "2026-09-20T12:00Z", "--to", "2026-09-20T11:00Z"],
            ),
        ]:
            sys.argv = [*argv, *times]
            check(f"refuses {label}", rebuild_rollup.main(), 2)
        sys.argv = [*argv, "--from", "2026-09-20T11:00", "--to", "2026-09-20T12:00Z"]
        said = io.StringIO()
        try:
            # argparse says why on stderr: kept out of the run's output.
            with contextlib.redirect_stderr(said):
                rebuild_rollup.main()
            refused = None
        except SystemExit as exit_:
            refused = exit_.code
        check(
            "refuses a time without its offset",
            (refused, "say the offset" in said.getvalue()),
            (2, True),
        )
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
