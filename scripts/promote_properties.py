# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.4"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Copies a table of events into one whose schema gained columns for properties
ingest now moves out of `properties`, moving them as ingest does.

    uv run scripts/promote_properties.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token --from events_before --to events \\
        --move '$referring_domain=referring_domain' --move utm_source=utm_source [--check]

Needs a JVM (Java 17 or 21). `scripts/test_promote_properties.py` runs it
against a local table.

## Why

A stream's schema is create-only, and a sink cannot write into a table that
exists (DESIGN.md §4). So a column of its own for a property is a new stream,
sink and table, and the old table, renamed aside, is copied into the new one
by this. It runs once per table that holds events: `events`, and
`person_event_first`, whose rows are copies of them.

## What it writes

Every row of `--from`, with each property a `--move` names taken out of
`properties` and put in its column, as `normalize` in
`@plovent/wire-posthog` does at ingest: a string as it was, an empty one
too, a number as its text, anything else not kept. Nothing else changes, and a row
holding none of them keeps its `properties` byte for byte. One that held one
is written again as JavaScript's `JSON.stringify` writes it — each number as
it was sent, since its text is kept rather than parsed — so it reads the same
as an event ingest wrote with the column.

## What it checks

With `--check`, that the rows of `--to` that arrived before the copy's last
are exactly `--from`'s, moved: none missing, none extra, none twice.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


class Number(str):
    """A JSON number as the text it was written as: JavaScript's, for these tables."""


def _number(text: str) -> Number:
    return Number(text)


def _constant(text: str) -> None:
    # `NaN` and `Infinity` are not JSON, and JSON.stringify never writes them.
    raise ValueError(f"not JSON: {text}")


def stringify(value: object) -> str:
    """JSON.stringify's text for a value `json.loads` read with numbers kept as `Number`."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, Number):
        return str(value)
    if isinstance(value, str):
        # A lone surrogate, which JSON.stringify writes as an escape.
        return "".join(
            f"\\u{ord(c):04x}" if 0xD800 <= ord(c) <= 0xDFFF else c
            for c in json.dumps(value, ensure_ascii=False)
        )
    if isinstance(value, list):
        return "[" + ",".join(stringify(item) for item in value) + "]"
    if isinstance(value, dict):
        return (
            "{"
            + ",".join(
                json.dumps(key, ensure_ascii=False) + ":" + stringify(item)
                for key, item in value.items()
            )
            + "}"
        )
    raise TypeError(f"not a JSON value: {value!r}")


def held(value: object) -> str | None:
    """What a column keeps of a property, as `held` in `normalize.ts`: text as sent, a number's text."""
    if isinstance(value, Number):
        return str(value)
    if isinstance(value, str):
        return value
    return None


def split(properties: str, moved: dict[str, str]) -> tuple[str | None, ...]:
    """`properties` less the moved ones, then what each one's column keeps, in `moved`'s order."""
    parsed = json.loads(
        properties, parse_float=_number, parse_int=_number, parse_constant=_constant
    )
    if not isinstance(parsed, dict) or not any(key in parsed for key in moved):
        return (properties, *(None for _ in moved))
    kept = {key: value for key, value in parsed.items() if key not in moved}
    return (stringify(kept), *(held(parsed.get(key)) for key in moved))


def moved_rows(spark, source: str, moved: dict[str, str]):
    """`source`'s rows, each property `moved` names in its column."""
    from pyspark.sql import functions as F
    from pyspark.sql.types import StringType, StructField, StructType

    shape = StructType(
        [StructField("properties", StringType(), False)]
        + [StructField(column, StringType(), True) for column in moved.values()]
    )
    # Spark's Python workers import `split` from this file, which they are sent.
    spark.sparkContext.addPyFile(__file__)
    to_columns = F.udf(lambda properties: split(properties, moved), shape)
    rows = spark.table(source).withColumn("__moved", to_columns(F.col("properties")))
    rows = rows.withColumn("properties", F.col("__moved.properties"))
    for column in moved.values():
        rows = rows.withColumn(column, F.col(f"__moved.{column}"))
    return rows.drop("__moved")


def copy(spark, source: str, target: str, moved: dict[str, str]) -> int:
    columns = spark.table(target).columns
    missing = [column for column in moved.values() if column not in columns]
    if missing:
        print(f"promote: {target} has no column {', '.join(missing)}: is it the new table?")
        return 1
    rows = moved_rows(spark, source, moved).select(*columns)
    rows.writeTo(target).append()
    print(f"promote: copied {spark.table(source).count()} rows of {source} into {target}")
    return 0


def check(spark, source: str, target: str, moved: dict[str, str]) -> int:
    from pyspark.sql import functions as F

    columns = spark.table(target).columns
    want = moved_rows(spark, source, moved).select(*columns)
    # The source's newest row, compared inside Spark: brought into Python it is a
    # datetime with no zone, which `lit` reads in the machine's own, hours off UTC.
    last = spark.table(source).agg(F.max("__ingest_ts").alias("__last"))
    got = (
        spark.table(target)
        .crossJoin(last)
        .where(F.col("__ingest_ts") <= F.col("__last"))
        .select(*columns)
    )
    missing = want.exceptAll(got).count()
    extra = got.exceptAll(want).count()
    rows = want.count()
    filled = {column: want.where(F.col(column).isNotNull()).count() for column in moved.values()}
    print(
        f"promote: {target} holds {rows} rows of {source}'s, moved; "
        f"{missing} missing, {extra} extra; kept {filled}"
    )
    return 0 if missing == 0 and extra == 0 else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    parser.add_argument("--from", dest="source", required=True, help="The table renamed aside")
    parser.add_argument("--to", dest="target", required=True, help="The new table")
    parser.add_argument(
        "--move",
        action="append",
        required=True,
        metavar="PROPERTY=COLUMN",
        help="A property ingest now moves into a column, and the column; once for each",
    )
    parser.add_argument(
        "--check", action="store_true", help="Check a copy made before; write nothing"
    )
    args = parser.parse_args()
    moved = dict(move.split("=", 1) for move in args.move)

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-promote-properties")
    source = f"r2.{args.namespace}.{args.source}"
    target = f"r2.{args.namespace}.{args.target}"
    for table in (source, target):
        if not spark.catalog.tableExists(table):
            print(f"promote: no table {table}")
            return 1
    return check(spark, source, target, moved) if args.check else copy(spark, source, target, moved)


if __name__ == "__main__":
    sys.exit(main())
