# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.4"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`dedupe_events.py`, against a local Iceberg table in a temporary directory.

    uv run scripts/test_dedupe_events.py

Needs a JVM (Java 17 or 21). On the daily job's Spark, against a table made
as production's is (`spark_testing.py`). Part of `pnpm verify`.

Each event is one way a copy is stored, and the answer is what must be left:
a copy in the same day, one across midnight, one that arrived first though
its time says later, two exactly alike, a day with too few copies to
rewrite, today's copies still arriving, and two projects sharing an id; and
the hours of arrival it reports, for the rollup and counts to be checked
again, under a user agent Cloudflare's edge lets through. Then the write
it must refuse: a day changed after the snapshot it read.
"""

from __future__ import annotations

import datetime as dt
import io
import sys
import tempfile
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import dedupe_events
from spark_testing import check, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

TABLE = "r2.ns.events"
NOW = dt.datetime(2026, 9, 25, 12, 0)

# (project, event_id, timestamp, __ingest_ts, ingested_at)
ROWS = [
    # A copy in the same day: the first to arrive is kept.
    ("p", "e1", "2026-09-20 10:00:00", "2026-09-20 10:00:01", "2026-09-20 10:00:01"),
    ("p", "e1", "2026-09-20 10:00:00.200", "2026-09-20 10:00:03", "2026-09-20 10:00:03"),
    # Across midnight: the copy sits in the next day's partition, and goes.
    ("p", "e2", "2026-09-20 23:59:58", "2026-09-20 23:59:59", "2026-09-20 23:59:59"),
    ("p", "e2", "2026-09-20 23:59:58.400", "2026-09-21 00:00:01", "2026-09-21 00:00:01"),
    # The first to arrive kept, though its corrected time is the later one.
    ("p", "e3", "2026-09-20 12:00:01", "2026-09-20 12:00:02", "2026-09-20 12:00:02"),
    ("p", "e3", "2026-09-20 12:00:00", "2026-09-20 12:00:05", "2026-09-20 12:00:05"),
    # Two exactly alike, as Pipelines writing a batch twice leaves them: one kept.
    ("p", "e4", "2026-09-20 13:00:00", "2026-09-20 13:00:01", "2026-09-20 13:00:01"),
    ("p", "e4", "2026-09-20 13:00:00", "2026-09-20 13:00:01", "2026-09-20 13:00:01"),
    # The same id in another project is another event: both kept.
    ("q", "e1", "2026-09-20 10:00:00", "2026-09-20 10:00:02", "2026-09-20 10:00:02"),
    # Events alone.
    ("p", "e5", "2026-09-20 14:00:00", "2026-09-20 14:00:01", "2026-09-20 14:00:01"),
    ("p", "e6", "2026-09-21 09:00:00", "2026-09-21 09:00:01", "2026-09-21 09:00:01"),
    # A day with one copy in nine rows, under the run's threshold of 20%: left.
    *[
        ("p", f"f{i}", "2026-09-22 08:00:00", f"2026-09-22 08:00:0{i}", f"2026-09-22 08:00:0{i}")
        for i in range(8)
    ],
    ("p", "f0", "2026-09-22 08:00:00", "2026-09-22 09:00:00", "2026-09-22 09:00:00"),
    # Today's, still arriving: left alone, a copy or not.
    ("p", "e7", "2026-09-25 10:00:00", "2026-09-25 10:00:01", "2026-09-25 10:00:01"),
    ("p", "e7", "2026-09-25 10:00:00", "2026-09-25 10:00:03", "2026-09-25 10:00:03"),
    # A copy today of an event from a settled day: the first kept, today's left until today settles.
    ("p", "e8", "2026-09-20 15:00:00", "2026-09-20 15:00:01", "2026-09-20 15:00:01"),
    ("p", "e8", "2026-09-20 15:00:00", "2026-09-25 11:00:00", "2026-09-25 11:00:00"),
]

LEFT = {
    # (project, event_id, ingested_at, day of __ingest_ts)
    ("p", "e1", "2026-09-20 10:00:01", "2026-09-20"),
    ("p", "e2", "2026-09-20 23:59:59", "2026-09-20"),
    ("p", "e3", "2026-09-20 12:00:02", "2026-09-20"),
    ("p", "e4", "2026-09-20 13:00:01", "2026-09-20"),
    ("q", "e1", "2026-09-20 10:00:02", "2026-09-20"),
    ("p", "e5", "2026-09-20 14:00:01", "2026-09-20"),
    ("p", "e6", "2026-09-21 09:00:01", "2026-09-21"),
    *{("p", f"f{i}", f"2026-09-22 08:00:0{i}", "2026-09-22") for i in range(8)},
    ("p", "f0", "2026-09-22 09:00:00", "2026-09-22"),
    ("p", "e7", "2026-09-25 10:00:01", "2026-09-25"),
    ("p", "e7", "2026-09-25 10:00:03", "2026-09-25"),
    ("p", "e8", "2026-09-20 15:00:01", "2026-09-20"),
    ("p", "e8", "2026-09-25 11:00:00", "2026-09-25"),
}


def create(spark) -> None:
    create_table(spark, "ns", "events")
    insert(spark, ROWS)


def insert(spark, rows) -> None:
    insert_rows(
        spark,
        "ns",
        "events",
        [
            {
                "__ingest_ts": ingest,
                "event_id": e,
                "project_id": project,
                "event": "$pageview",
                "timestamp": ts,
                "ingested_at": arrived,
                "distinct_id": "d",
                "person_id": "person",
                "person_key": "k",
                "properties": "{}",
                "person_properties": "{}",
                "person_mode": "full",
                "groups": "{}",
            }
            for project, e, ts, ingest, arrived in rows
        ],
    )


def left(spark) -> list[tuple[str, str, str, str]]:
    return sorted(
        (r["project_id"], r["event_id"], r["at"], r["d"])
        for r in spark.sql(
            f"""SELECT project_id, event_id, date_format(ingested_at, 'yyyy-MM-dd HH:mm:ss') AS at,
                       date_format(__ingest_ts, 'yyyy-MM-dd') AS d FROM {TABLE}"""
        ).collect()
    )


def hour(ms: int) -> str:
    """An hour reported, as its day and hour, UTC."""
    return f"{dt.datetime.fromtimestamp(ms / 1000, dt.UTC):%d %H}"


def sent_report() -> dict[str, str]:
    """The report's request as `report_to` sends it: its headers, by lowercase name."""
    sent: list[urllib.request.Request] = []

    class Answer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    def urlopen(request, timeout=None):
        sent.append(request)
        return Answer(b'{"hours": 1}')

    kept = dedupe_events.urllib.request.urlopen
    dedupe_events.urllib.request.urlopen = urlopen
    try:
        dedupe_events.report_to("https://worker.example/_plovent/copies", "token")([0])
    finally:
        dedupe_events.urllib.request.urlopen = kept
    return {name.lower(): value for name, value in sent[0].header_items()}


def main() -> int:
    # Cloudflare's edge answers urllib's own user agent 403 before the Worker
    # sees it: the report failed so on plovent-test, 2026-12-19 and -20.
    headers = sent_report()
    check(
        "the report names its own user agent, not urllib's",
        (headers.get("user-agent"), headers.get("authorization")),
        (dedupe_events.USER_AGENT, "Bearer token"),
    )
    with tempfile.TemporaryDirectory(prefix="dedupe-events-") as warehouse:
        spark = session(warehouse, "test-dedupe-events")
        create(spark)

        snapshot = dedupe_events.latest_snapshot(spark, TABLE)
        source = f"{TABLE} VERSION AS OF {snapshot}"
        start, end = dedupe_events.window(NOW, 7)
        repeats = dedupe_events.repeated(spark, source, start, end)
        days = dedupe_events.copies_by_day(spark, source, repeats, start, end)
        check(
            "each settled day's rows and copies, today's left out",
            [(f"{d}", n, c) for d, n, c, _ in days],
            [("2026-09-20", 10, 3), ("2026-09-21", 2, 1), ("2026-09-22", 9, 1)],
        )
        check(
            "and the hours its copies arrived in",
            [(f"{d}", [hour(h) for h in hours]) for d, _, _, hours in days],
            [
                ("2026-09-20", ["20 10", "20 12", "20 13"]),
                ("2026-09-21", ["21 00"]),
                ("2026-09-22", ["22 09"]),
            ],
        )

        reported: list[list[int]] = []
        check(
            "a run drops them",
            dedupe_events.dedupe(spark, TABLE, NOW, threshold=0.2, report=reported.append),
            0,
        )
        check(
            "and reports the hours of the days it rewrote, the one under the threshold left out",
            [[hour(h) for h in hours] for hours in reported],
            [["20 10", "20 12", "20 13", "21 00"]],
        )
        check(
            "and leaves each event once, the copy that arrived first, where there were enough",
            left(spark),
            sorted(LEFT),
        )
        check(
            "a second run rewrites nothing, and reports nothing",
            (
                dedupe_events.dedupe(spark, TABLE, NOW, threshold=0.2, report=reported.append),
                len(reported),
            ),
            (0, 1),
        )
        check(
            "the day under the threshold still has its copy",
            sum(1 for r in left(spark) if r[1] == "f0"),
            2,
        )

        def refuse(hours: list[int]) -> None:
            raise OSError("the Worker is unreachable")

        check(
            "and the default threshold drops it, though the report fails the run",
            (
                dedupe_events.dedupe(spark, TABLE, NOW, report=refuse),
                sum(1 for r in left(spark) if r[1] == "f0"),
            ),
            (1, 1),
        )
        check(
            "today's copies, still arriving, are untouched",
            sorted(r for r in left(spark) if r[3] == "2026-09-25"),
            sorted(r for r in LEFT if r[3] == "2026-09-25"),
        )

        # Tomorrow, today settled: its copy of a settled day's event goes, and its own copy.
        tomorrow = NOW + dt.timedelta(days=1)
        check("a run a day later", dedupe_events.dedupe(spark, TABLE, tomorrow), 0)
        check(
            "drops today's copies once today has settled",
            sorted(r for r in left(spark) if r[3] == "2026-09-25"),
            [("p", "e7", "2026-09-25 10:00:01", "2026-09-25")],
        )

        # A day changed after the snapshot a run read: its write is refused.
        create(spark)
        snapshot = dedupe_events.latest_snapshot(spark, TABLE)
        source = f"{TABLE} VERSION AS OF {snapshot}"
        repeats = dedupe_events.repeated(spark, source, start, end).persist()
        repeats.count()
        insert(
            spark,
            [("p", "e9", "2026-09-20 20:00:00", "2026-09-20 20:00:01", "2026-09-20 20:00:01")],
        )
        try:
            dedupe_events.dedupe_day(spark, TABLE, snapshot, repeats, dt.date(2026, 9, 20), 8)
            refused = False
        except Exception as error:  # noqa: BLE001
            refused = "conflict" in str(error).lower() or "validation" in str(error).lower()
        check("a day written to after the snapshot is not overwritten", refused, True)
        check(
            "and keeps the row written since",
            ("p", "e9", "2026-09-20 20:00:01", "2026-09-20") in left(spark),
            True,
        )

        # A day rows were hidden from by a delete file, and no copies: rewritten,
        # so its readers stop applying the delete.
        create_table(spark, "ns", "events", "merge-on-read")
        # A row beside it, so the delete is a file of its own, not the data file dropped.
        insert(
            spark,
            [
                *(r for r in ROWS if r[1] in ("e5", "e6")),
                ("p", "e10", "2026-09-20 16:00:00", "2026-09-20 16:00:01", "2026-09-20 16:00:01"),
            ],
        )
        spark.sql(f"DELETE FROM {TABLE} WHERE event_id = 'e5'")
        check(
            "a day with a delete that applies is found",
            dedupe_events.deleted_days(spark, TABLE, start, end),
            {dt.date(2026, 9, 20)},
        )
        reported.clear()
        check(
            "and rewritten, its hidden row gone, nothing reported",
            (
                dedupe_events.dedupe(spark, TABLE, NOW, report=reported.append),
                [r[1] for r in left(spark)],
                reported,
            ),
            (0, ["e10", "e6"], []),
        )
        check(
            "after which no delete applies to it",
            dedupe_events.deleted_days(spark, TABLE, start, end),
            set(),
        )
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
