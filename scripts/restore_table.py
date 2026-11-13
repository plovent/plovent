# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Writes a table's past state back into the table: the restore's last step.

    uv run scripts/restore_table.py --account <id> --bucket <live> \\
        --token-file infra/.catalog-token --table plovent.events \\
        --metadata s3://<live>/__r2_data_catalog/.../metadata/<file> \\
        [--days 2026-10-01,2026-10-02 | --all] [--dry-run]

Needs a JVM (Java 17 or 21). Run by hand, after `restore-from-backup.ts copy`
has put the state's files back in the live bucket (docs/recovery.md §6).
`scripts/test_restore_from_backup.py` runs it against local tables.

## How

The state is read through a catalog of its own: its metadata file copied
into a scratch directory as the first version of a table there, a Hadoop
catalog whose files Iceberg's `ResolvingFileIO` reads, over R2's S3 API for
`s3://` and from the disk for `file:`. Then its rows are written into the
live table through R2 Data Catalog, in one commit: the days named, each
whole, or the whole table.

## Why a rewrite, and not a rollback or a pointer moved

A state the backup is needed for has expired from the table's metadata, so
`rollback_to_snapshot` cannot reach it, and Basin Catalog documents no way to
register a metadata file or point a table at one. A commit of the old rows
is a commit like any other: the table keeps its id, the Pipelines sink that
writes to it, its compaction and its snapshot expiration; and the restore is
itself rolled back, within the week, as any commit is.

## What it writes

Nothing, without `--days` or `--all`, or with `--dry-run`: it says, by the
day the rows arrived, how many the state holds and the table holds, so the
days that differ can be put back alone. `--days` replaces those days' rows
with the state's, and leaves every other day, and what arrived since, as it
is. `--all` replaces the whole table with the state: everything since is
gone from it. A column the table has gained since is null in what is put
back.

## Then: the erasures done since

What is written back holds again everyone erased since the state was
written. The deployment kept their tombstones, hashes of the ids it erased
by, for as long as a restore could bring them back; this ends by saying the
command that takes them out again, `scripts/erase.py --reapply`
(docs/recovery.md §1). Run it before anyone reads the table.

R2's S3 keys: `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, or made from the
catalog token as Cloudflare documents, the token's id and the SHA-256 of its
value (developers.cloudflare.com/r2/api/tokens), as `restore-from-backup.ts`
makes them. Nothing secret is printed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

# The scratch catalog the state is read through.
RESTORE = "restore"

# What a restore ends with: the erasures done since its state, applied again (docs/recovery.md §1).
REAPPLY_ERASURES = """
What was put back holds again everyone erased since that state was written.
Before anyone reads it, take them out by the tombstones the deployment kept
(docs/recovery.md §1):
  uv run scripts/erase.py --account {account} --bucket {bucket} --token-file infra/.catalog-token \\
    --reapply https://<worker>/_plovent/erase --queue-token-file <ERASURE_TOKEN file>"""
ARRIVAL = "__ingest_ts"


def s3_properties(account: str, token: str) -> dict[str, str]:
    """FileIO's properties for R2's S3 API, its keys given or made from the token."""
    key_id = os.environ.get("R2_ACCESS_KEY_ID")
    secret = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not (key_id and secret):
        # A user's token is verified at /user, an account's at its account.
        for path in ("/user/tokens/verify", f"/accounts/{account}/tokens/verify"):
            request = urllib.request.Request(
                f"https://api.cloudflare.com/client/v4{path}",
                headers={"Authorization": f"Bearer {token}"},
            )
            try:
                with urllib.request.urlopen(request) as response:
                    answer = json.load(response)
            except urllib.error.HTTPError:
                continue
            if answer.get("success") and (answer.get("result") or {}).get("id"):
                key_id, secret = answer["result"]["id"], hashlib.sha256(token.encode()).hexdigest()
                break
        else:
            sys.exit(
                "the token's id could not be read: set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY"
            )
    return {
        "s3.endpoint": f"https://{account}.r2.cloudflarestorage.com",
        "s3.access-key-id": key_id,
        "s3.secret-access-key": secret,
        "s3.path-style-access": "true",
        "client.region": "auto",
    }


def stage(spark, metadata: str, table: str, scratch: str, io: dict[str, str]) -> str:
    """
    The state a metadata file holds, as `restore.<table>`: the file copied into
    `scratch` as the first version of a table of a Hadoop catalog there. Its
    files are read where they are; nothing is written outside `scratch`.
    """
    settings = {
        "": "org.apache.iceberg.spark.SparkCatalog",
        ".type": "hadoop",
        ".warehouse": Path(scratch).resolve().as_uri(),
        ".io-impl": "org.apache.iceberg.io.ResolvingFileIO",
        ".cache-enabled": "false",
        **{f".{name}": value for name, value in io.items()},
    }
    for name, value in settings.items():
        spark.conf.set(f"spark.sql.catalog.{RESTORE}{name}", value)
    jvm = spark._jvm
    properties = jvm.java.util.HashMap()
    for name, value in io.items():
        properties.put(name, value)
    files = jvm.org.apache.iceberg.CatalogUtil.loadFileIO(
        "org.apache.iceberg.io.ResolvingFileIO", properties, spark._jsc.hadoopConfiguration()
    )
    state = jvm.org.apache.iceberg.TableMetadataParser.read(files, metadata)
    directory = Path(scratch).resolve().joinpath(*table.split("."), "metadata")
    directory.mkdir(parents=True, exist_ok=True)
    jvm.org.apache.iceberg.TableMetadataParser.overwrite(
        state, files.newOutputFile((directory / "v1.metadata.json").as_uri())
    )
    (directory / "version-hint.text").write_text("1")
    return f"{RESTORE}.{table}"


def by_day(spark, table: str, columns: list[str]) -> dict[str, tuple[int, int]]:
    """
    Each day of arrival's rows, counted, and a fingerprint of them whatever
    their order: rows changed in place, as many as before, change it.
    """
    quoted = ", ".join(f"`{column}`" for column in columns)
    rows = spark.sql(
        f"""SELECT CAST(to_date({ARRIVAL}) AS STRING) AS day, count(*) AS n,
                   bit_xor(xxhash64({quoted})) AS print
            FROM {table} GROUP BY 1"""
    ).collect()
    return {row["day"]: (row["n"], row["print"]) for row in rows}


def compare(spark, restored: str, live: str) -> list[str]:
    """
    Each day the state and the table hold, by their rows, and the days to put
    back: those on which they differ, but the days after the state's last,
    which arrived since and which putting back would empty.
    """
    shared = [c for c in spark.table(live).columns if c in spark.table(restored).columns]
    were, are = by_day(spark, restored, shared), by_day(spark, live, shared)
    last = max(were, default=None)
    differ = []
    print(f"{'arrived':<12}{'the state':>12}{'the table':>12}")
    for day in sorted(set(were) | set(are)):
        was, now = were.get(day, (0, None)), are.get(day, (0, None))
        if was == now:
            mark = ""
        elif last is not None and day > last:
            mark = "   arrived since"
        else:
            mark = "   differs"
            differ.append(day)
        print(f"{day:<12}{was[0]:>12}{now[0]:>12}{mark}")
    return differ


def put_back(spark, restored: str, live: str, days: list[str] | None) -> None:
    """
    The state's rows into the table, in one commit: the days given, each
    whole, or every day where none is. In the table's columns now, one it
    has gained since null.
    """
    import pyspark.sql.functions as F

    state = spark.table(restored)
    shape = spark.table(live).schema
    rows = state.select(
        [
            F.col(field.name) if field.name in state.columns else F.lit(None).cast(field.dataType)
            for field in shape.fields
        ]
    ).toDF(*shape.names)
    if days is None:
        rows.writeTo(live).overwrite(F.lit(True))
        return
    arrival = shape[ARRIVAL].dataType
    # Whole days, so each partition the table keeps by `days(__ingest_ts)` is replaced whole.
    within = None
    for day in days:
        start = dt.date.fromisoformat(day)
        that_day = (F.col(ARRIVAL) >= F.lit(f"{start} 00:00:00").cast(arrival)) & (
            F.col(ARRIVAL) < F.lit(f"{start + dt.timedelta(days=1)} 00:00:00").cast(arrival)
        )
        within = that_day if within is None else within | that_day
    rows.filter(within).writeTo(live).overwrite(within)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file",
        default="infra/.catalog-token",
        help="An R2 Data Catalog token that can write",
    )
    parser.add_argument("--table", required=True, help="<namespace>.<table>, plovent.events say")
    parser.add_argument(
        "--metadata", required=True, help="The state's metadata file, as `copy` printed it"
    )
    which = parser.add_mutually_exclusive_group()
    which.add_argument("--days", help="The days of arrival to put back, comma-separated")
    which.add_argument("--all", action="store_true", help="The whole table, whatever arrived since")
    parser.add_argument("--dry-run", action="store_true", help="Compare the days; write nothing")
    args = parser.parse_args()

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-restore")
    live = f"r2.{args.table}"
    with tempfile.TemporaryDirectory() as scratch:
        restored = stage(
            spark, args.metadata, args.table, scratch, s3_properties(args.account, token)
        )
        differ = compare(spark, restored, live)
        days = [day.strip() for day in args.days.split(",")] if args.days else None
        if args.dry_run or (days is None and not args.all):
            print(
                f"\nNothing written. The days that differ: {','.join(differ) or 'none'}."
                " Put them back with --days, or the whole table with --all."
            )
            return 0
        put_back(spark, restored, live, days)
        print(f"\nPut back {'every day' if days is None else ', '.join(days)} into {live}:")
        compare(spark, restored, live)
        print(REAPPLY_ERASURES.format(account=args.account, bucket=args.bucket))
    return 0


if __name__ == "__main__":
    sys.exit(main())
