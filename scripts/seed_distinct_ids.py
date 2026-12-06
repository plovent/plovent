# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.4"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Seeds `person_distinct_ids` with the distinct ids a deployment knew before
the table existed: once, then never again.

    uv run scripts/seed_distinct_ids.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token [--namespace plovent] [--dry-run]

Needs a JVM (Java 17 or 21). The daily job runs it after erasures, in the
container (`containers/daily/`), so an erased person is never seeded.
`scripts/test_seed_distinct_ids.py` runs it against local tables.

## Why

Each distinct id's object delivers its home — which person it belongs to,
at which version — to `person_distinct_ids` when it is next written, so a
deployment that kept people before the table existed has rows only for the
ids active since. A persons batch export reads the table to name each
person's ids (API.md §5.26): without the rest, a backfill from the
beginning of time, or a person's change, would leave out every id that has
sent nothing since. A deployment made with the table never needs this.

## What it writes

Each id's home as the questions read a person (`coalesce(ov.person_key,
e.person_key)` in `packages/query/src/common.ts`): its latest override,
which a move writes with the id's new version, or else the person ingest
stamped on its events, at version 0 — the person born on it, or the one it
was attached to at birth. Each row arrived as its mapping did: the
override's arrival, or the id's first event's, so no export's window that
has passed takes it as new, and a backfill over the past finds it where it
began. Only ids whose person the `persons` table has, and none the table
already has: an id delivered while this runs is written twice, at most,
the same row or a newer version, and the highest version wins.

Done once: the table's `plovent.seeded-distinct-ids` property says when,
and a run that finds it changes nothing.
"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
from pathlib import Path

SEEDED = "plovent.seeded-distinct-ids"

# The table's columns in order, `__ingest_ts` first, as Pipelines writes it.
COLUMNS = ["__ingest_ts", "project_id", "distinct_id", "person_id", "person_key", "version"]


def homes(namespace: str) -> str:
    """Each id's home, as the questions read a person, but those the table has or whose person is gone."""
    t = f"r2.{namespace}"
    return f"""
WITH ev AS (
  SELECT project_id, distinct_id,
         max_by(person_id, __ingest_ts) AS person_id,
         max_by(person_key, __ingest_ts) AS person_key,
         min(__ingest_ts) AS first_at
  FROM {t}.events
  GROUP BY project_id, distinct_id
),
ov AS (
  SELECT project_id, distinct_id,
         max_by(person_id, version) AS person_id,
         max_by(person_key, version) AS person_key,
         max(version) AS version,
         max_by(__ingest_ts, version) AS at
  FROM {t}.person_overrides
  GROUP BY project_id, distinct_id
),
home AS (
  SELECT coalesce(ov.project_id, ev.project_id) AS project_id,
         coalesce(ov.distinct_id, ev.distinct_id) AS distinct_id,
         coalesce(ov.person_id, ev.person_id) AS person_id,
         coalesce(ov.person_key, ev.person_key) AS person_key,
         coalesce(ov.version, 0) AS version,
         coalesce(ov.at, ev.first_at) AS __ingest_ts
  FROM ev FULL OUTER JOIN ov
    ON ov.project_id = ev.project_id AND ov.distinct_id = ev.distinct_id
),
people AS (SELECT DISTINCT project_id, id FROM {t}.persons)
SELECT {", ".join(f"h.{column}" for column in COLUMNS)}
FROM home h
JOIN people p ON p.project_id = h.project_id AND p.id = h.person_id
LEFT ANTI JOIN {t}.person_distinct_ids d
  ON d.project_id = h.project_id AND d.distinct_id = h.distinct_id
"""


def seeded(spark, name: str) -> str | None:
    """When the table was seeded, or None."""
    rows = spark.sql(f"SHOW TBLPROPERTIES {name} ('{SEEDED}')").collect()
    value = rows[0]["value"] if rows else None
    return None if value is None or "does not have property" in value else value


def seed(spark, namespace: str, now: dt.datetime, dry_run: bool = False) -> int:
    """Seeds the table once. Returns the exit status."""
    name = f"r2.{namespace}.person_distinct_ids"
    for table in ("person_distinct_ids", "events", "person_overrides", "persons"):
        if not spark.catalog.tableExists(f"r2.{namespace}.{table}"):
            print(f"{table}: no such table here, nothing to seed")
            return 0
    done = seeded(spark, name)
    if done is not None:
        print(f"person_distinct_ids: seeded {done}, nothing to do")
        return 0
    rows = spark.sql(homes(namespace))
    count = rows.count()
    if dry_run:
        print(f"person_distinct_ids: {count} distinct ids would be seeded")
        return 0
    if count > 0:
        rows.writeTo(name).append()
    spark.sql(f"ALTER TABLE {name} SET TBLPROPERTIES ('{SEEDED}' = '{now.isoformat()}Z')")
    print(f"person_distinct_ids: {count} distinct ids seeded")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    parser.add_argument(
        "--dry-run", action="store_true", help="Say what would be written; write nothing"
    )
    args = parser.parse_args()

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-seed-distinct-ids")
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None, microsecond=0)
    return seed(spark, args.namespace, now, args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
