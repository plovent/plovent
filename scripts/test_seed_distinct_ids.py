# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`seed_distinct_ids.py`, against local Iceberg tables in a temporary directory.

    uv run scripts/test_seed_distinct_ids.py

Needs a JVM (Java 17 or 21). On the daily job's Spark, against tables made
as production's are (`spark_testing.py`). Part of `pnpm verify`.

An id born on its person is seeded at version 0, arrived with its first
event; an id a merge moved, at its latest override's person and version,
arrived with it; one known only by its override, the same. An id the table
has is left alone, as is one whose person the `persons` table never had (a
personless event's). A dry run writes nothing; a run marks the table, and
the next one finds the mark and changes nothing. A deployment without the
tables is passed over.
"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import seed_distinct_ids
from spark_testing import check, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

NOW = dt.datetime(2026, 10, 3, 12, 0)  # noqa: DTZ001 - UTC without a zone, as the tables keep time


def rows(spark) -> list[tuple]:
    return sorted(
        (
            r["distinct_id"],
            r["person_id"],
            r["person_key"],
            r["version"],
            r["__ingest_ts"].isoformat(sep=" "),
        )
        for r in spark.sql("SELECT * FROM r2.ns.person_distinct_ids").collect()
    )


def event(distinct_id: str, person_id: str, at: str) -> dict:
    return {
        "__ingest_ts": at,
        "project_id": "p",
        "distinct_id": distinct_id,
        "person_id": person_id,
        "person_key": f"key-{person_id}",
    }


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="seed-distinct-ids-") as warehouse:
        spark = session(warehouse, "test-seed-distinct-ids")
        check(
            "nothing to do where there are no tables",
            seed_distinct_ids.seed(spark, "ns", NOW),
            0,
        )
        for table in ("events", "person_overrides", "persons", "person_distinct_ids"):
            create_table(spark, "ns", table)

        insert_rows(
            spark,
            "ns",
            "events",
            [
                # Born on alice, two events.
                event("alice-device", "alice", "2026-09-01 08:00:00"),
                event("alice-device", "alice", "2026-09-20 08:00:00"),
                # Bob's anonymous id, stamped with the person born on it, then moved to bob.
                event("bob-anon", "bob-anon-person", "2026-09-02 09:00:00"),
                # Carol's, delivered since the table existed.
                event("carol-device", "carol", "2026-09-03 10:00:00"),
                # Personless: its person never written.
                event("ghost", "ghost-person", "2026-09-04 11:00:00"),
            ],
        )
        insert_rows(
            spark,
            "ns",
            "person_overrides",
            [
                {
                    "__ingest_ts": "2026-09-05 12:00:00",
                    "project_id": "p",
                    "distinct_id": "bob-anon",
                    "from_person_id": "bob-anon-person",
                    "person_id": "bob",
                    "from_person_key": "key-bob-anon-person",
                    "person_key": "key-bob",
                    "version": 1,
                },
                # Known only by its override: moved to dave, twice.
                {
                    "__ingest_ts": "2026-09-06 13:00:00",
                    "project_id": "p",
                    "distinct_id": "dave-old",
                    "from_person_id": "dave-old-person",
                    "person_id": "erin",
                    "from_person_key": "key-dave-old-person",
                    "person_key": "key-erin",
                    "version": 1,
                },
                {
                    "__ingest_ts": "2026-09-07 14:00:00",
                    "project_id": "p",
                    "distinct_id": "dave-old",
                    "from_person_id": "dave-old-person",
                    "person_id": "dave",
                    "from_person_key": "key-dave-old-person",
                    "person_key": "key-dave",
                    "version": 2,
                },
            ],
        )
        insert_rows(
            spark,
            "ns",
            "persons",
            [
                {"__ingest_ts": "2026-09-01 08:00:00", "project_id": "p", "id": person}
                for person in ("alice", "bob", "carol", "dave", "erin")
            ],
        )
        insert_rows(
            spark,
            "ns",
            "person_distinct_ids",
            [
                {
                    "__ingest_ts": "2026-10-01 10:00:00",
                    "project_id": "p",
                    "distinct_id": "carol-device",
                    "person_id": "carol",
                    "person_key": "key-carol",
                    "version": 0,
                }
            ],
        )

        check("a dry run", seed_distinct_ids.seed(spark, "ns", NOW, dry_run=True), 0)
        check("writes nothing", len(rows(spark)), 1)
        check(
            "nor marks the table",
            seed_distinct_ids.seeded(spark, "r2.ns.person_distinct_ids"),
            None,
        )

        check("a run", seed_distinct_ids.seed(spark, "ns", NOW), 0)
        check(
            "seeds each id but those the table has and those of no person, each arrived as its home did",
            rows(spark),
            [
                ("alice-device", "alice", "key-alice", 0, "2026-09-01 08:00:00"),
                ("bob-anon", "bob", "key-bob", 1, "2026-09-05 12:00:00"),
                ("carol-device", "carol", "key-carol", 0, "2026-10-01 10:00:00"),
                ("dave-old", "dave", "key-dave", 2, "2026-09-07 14:00:00"),
            ],
        )
        check(
            "and marks the table",
            seed_distinct_ids.seeded(spark, "r2.ns.person_distinct_ids"),
            "2026-10-03T12:00:00Z",
        )

        # A new id, as if seen after the table existed but never delivered: the mark stands.
        insert_rows(spark, "ns", "events", [event("frank-device", "alice", "2026-10-03 11:00:00")])
        check("the next run", seed_distinct_ids.seed(spark, "ns", NOW), 0)
        check("changes nothing", len(rows(spark)), 4)

        spark.stop()
    print("ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
