# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
The restore from the daily backup, against local Iceberg tables, on the daily
job's Spark (docs/recovery.md §6).

    uv run scripts/test_restore_from_backup.py

Needs a JVM (Java 17 or 21), Node 24 for `restore-from-backup.ts`, and the
DuckDB CLI. Part of `pnpm verify`.

The events table, made as production's is, written in four commits: two days
of events, a person hidden by an equality delete as the Worker writes one,
and a third day. Backed up as the Worker backs up: every file, under the same
key, in a second directory. Then the days after: a fourth day arrives, and a
bug deletes the first day's events and garbles the second's. Snapshots
expire, as the catalog's maintenance expires them: the files of the state
before the bug leave the bucket, its metadata with them, and time travel back
to it goes too.

From the backup: the state before the bug found by its time, its files copied
back, read through a catalog of its own, with the hidden person still hidden;
the two days put back into the table, the third and fourth kept as they are;
DuckDB's `iceberg_scan`, a reader that is not Spark, reading the same; what
was copied back deleted again, and the table still whole. And the restore is
a commit like any other: rolled back, the table is as the bug left it.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import restore_table
from spark_testing import check, create, hide, insert, session

ROOT = Path(__file__).resolve().parent.parent
TABLE = "plovent.events"
LIVE = f"r2.{TABLE}"


def restore_script(*args: str) -> str:
    """`restore-from-backup.ts`, run as an operator runs it: what it printed."""
    done = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--no-warnings",
            str(ROOT / "scripts" / "restore-from-backup.ts"),
            *args,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode != 0:
        print(f"FAIL restore-from-backup.ts {' '.join(args)}\n{done.stdout}{done.stderr}")
        sys.exit(1)
    return done.stdout


def rows(spark, table: str) -> dict[str, set[tuple[str, str]]]:
    """Each day of arrival's events, by id and name."""
    found: dict[str, set[tuple[str, str]]] = {}
    for row in spark.sql(
        f"SELECT CAST(to_date(__ingest_ts) AS STRING) AS day, event_id, event FROM {table}"
    ).collect():
        found.setdefault(row["day"], set()).add((row["event_id"], row["event"]))
    return found


def duck(table_dir: Path) -> list[tuple[str, str]]:
    """The table as DuckDB's `iceberg_scan` reads it from its directory: no Spark, no catalog."""
    scan = f"iceberg_scan('{table_dir}', allow_moved_paths := true)"
    done = subprocess.run(
        ["duckdb", "-json", "-c", f"LOAD iceberg; SELECT event_id, event FROM {scan} ORDER BY 1"],
        capture_output=True,
        text=True,
        check=True,
    )
    return [(row["event_id"], row["event"]) for row in json.loads(done.stdout or "[]")]


def snapshot_ids(spark) -> list[int]:
    return [r[0] for r in spark.sql(f"SELECT snapshot_id FROM {LIVE}.snapshots").collect()]


def current_metadata(table_dir: Path) -> str:
    """The table's current metadata file, as a key under the live directory."""
    version = (table_dir / "metadata" / "version-hint.text").read_text().strip()
    return f"plovent/events/metadata/v{version}.metadata.json"


def main() -> None:
    work = Path(os.path.realpath(tempfile.mkdtemp()))
    live, backup, scratch = work / "live", work / "backup", work / "scratch"
    table_dir = live / "plovent" / "events"
    spark = session(str(live), "test-restore-from-backup")
    spark.sql("CREATE NAMESPACE IF NOT EXISTS r2.plovent")
    create(spark, "plovent", "events")

    def event(day: str, event_id: str, person: str, name: str = "$pageview") -> dict:
        return {
            "__ingest_ts": f"{day} 10:00:00",
            "event_id": event_id,
            "event": name,
            "person_id": person,
            "distinct_id": person,
        }

    insert(
        spark,
        "plovent",
        "events",
        [event("2026-10-01", "e1", "alice"), event("2026-10-01", "e2", "bob")]
        + [event("2026-10-01", "e3", "carol")],
    )
    insert(
        spark,
        "plovent",
        "events",
        [event("2026-10-02", "e4", "alice", "$identify"), event("2026-10-02", "e5", "dave")],
    )
    check(
        "an erasure hides carol, as the Worker does",
        hide(spark, "plovent", "events", "person_id", ["carol"]),
        1,
    )
    insert(spark, "plovent", "events", [event("2026-10-03", "e6", "erin")])
    good = rows(spark, LIVE)
    check(
        "the state before the bug: three days, carol hidden",
        good,
        {
            "2026-10-01": {("e1", "$pageview"), ("e2", "$pageview")},
            "2026-10-02": {("e4", "$identify"), ("e5", "$pageview")},
            "2026-10-03": {("e6", "$pageview")},
        },
    )
    good_at = int(time.time() * 1000)
    good_snapshot = snapshot_ids(spark)[-1]
    time.sleep(0.05)

    # The backup, as the Worker makes it: every file, to the same key in another bucket.
    shutil.copytree(live, backup)

    # The days after: a fourth day arrives, and a bug deletes the first day and garbles the second.
    insert(spark, "plovent", "events", [event("2026-10-04", "e7", "frank")])
    spark.sql(f"DELETE FROM {LIVE} WHERE __ingest_ts < TIMESTAMP_NTZ '2026-10-02 00:00:00'")
    spark.sql(
        f"UPDATE {LIVE} SET event = 'garbled' WHERE __ingest_ts >= TIMESTAMP_NTZ '2026-10-02 00:00:00' "
        "AND __ingest_ts < TIMESTAMP_NTZ '2026-10-03 00:00:00'"
    )
    # The catalog's maintenance: every snapshot but the last expires, and the files only they read go.
    spark.sql(
        f"CALL r2.system.expire_snapshots(table => '{TABLE}', "
        "older_than => TIMESTAMP '2100-01-01 00:00:00', retain_last => 1)"
    )
    # And the old metadata files with them, as a catalog that keeps few versions drops them.
    for old in (table_dir / "metadata").glob("v*.metadata.json"):
        if old.name != Path(current_metadata(table_dir)).name:
            old.unlink()
    damaged = rows(spark, LIVE)
    check(
        "the bug's work: day one gone, day two garbled",
        sorted(damaged),
        ["2026-10-02", "2026-10-03", "2026-10-04"],
    )
    check("day two garbled", {name for _, name in damaged["2026-10-02"]}, {"garbled"})
    check(
        "time travel back is gone with the snapshots", good_snapshot in snapshot_ids(spark), False
    )
    try:
        spark.sql(f"CALL r2.system.rollback_to_snapshot('{TABLE}', {good_snapshot})")
        rolled = True
    except Exception:  # noqa: BLE001 - Spark's own error, whichever it is
        rolled = False
    check("a rollback to the state before the bug is refused", rolled, False)
    day_one = table_dir / "data" / "__ingest_ts_day=2026-10-01"
    check(
        "nothing is left of day one's events",
        [p.name for p in day_one.glob("*.parquet") if not p.name.startswith("equality-delete")],
        [],
    )
    damaged_snapshot = snapshot_ids(spark)[-1]

    # The restore: the state by its time, its files copied back from the backup.
    stores = ["--live-dir", str(live), "--backup-dir", str(backup)]
    before = dt.datetime.fromtimestamp(good_at / 1000, dt.UTC).isoformat()
    points = restore_script("points", *stores, "--location", "plovent/events", "--before", before)
    chosen = next(line.split()[-1] for line in points.splitlines() if line.startswith("=>"))
    record = work / "record.json"
    copied = restore_script("copy", *stores, "--metadata", chosen, "--record", str(record))
    check("its metadata, manifests and files are copied back", "copied back" in copied, True)
    copied_keys = json.loads(record.read_text())["copied"]
    check("the state's own metadata among them", chosen in copied_keys, True)

    restored = restore_table.stage(spark, (live / chosen).as_uri(), TABLE, str(scratch), {})
    check("the state reads back as it was, carol still hidden", rows(spark, restored), good)
    differ = restore_table.compare(spark, restored, LIVE)
    check(
        "the days it differs from the table on: the first two, garbled in place too",
        differ,
        ["2026-10-01", "2026-10-02"],
    )

    restore_table.put_back(spark, restored, LIVE, differ)
    after = rows(spark, LIVE)
    check(
        "the two days put back, the third and fourth as they were",
        after,
        {**good, "2026-10-04": {("e7", "$pageview")}},
    )
    check("in one commit", len(snapshot_ids(spark)), 2)
    expected = sorted(pair for day in after.values() for pair in day)
    check("DuckDB reads the same", duck(table_dir), expected)

    # What was copied back is read by nothing now: deleted again, and the table still whole.
    cleaned = restore_script(
        "clean", *stores, "--record", str(record), "--metadata", current_metadata(table_dir)
    )
    check(
        "every copy deleted again, none kept",
        f"Deleted {len(copied_keys)} of the {len(copied_keys)} objects copied back; 0 kept"
        in cleaned,
        True,
    )
    check("the copies are gone", [k for k in copied_keys if (live / k).exists()], [])
    check("the table still whole, to Spark", rows(spark, LIVE), after)
    check("and to DuckDB", duck(table_dir), expected)

    # The restore is a commit like any other: within the week, it can be undone.
    spark.sql(f"CALL r2.system.rollback_to_snapshot('{TABLE}', {damaged_snapshot})")
    check("rolled back, the table is as the bug left it", rows(spark, LIVE), damaged)

    spark.stop()
    shutil.rmtree(work)
    print("ok   the restore from the backup")


if __name__ == "__main__":
    main()
