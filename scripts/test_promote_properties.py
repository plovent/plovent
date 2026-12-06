# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.4"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`promote_properties.py`, against local Iceberg tables in a temporary directory.

    uv run scripts/test_promote_properties.py

Needs a JVM (Java 17 or 21). First what a row's `properties` become — each
moved property out, the rest as they were, byte for byte — then the copy:
an events table without the new columns, a person hidden in it as an erasure
hides one, copied into a table with them, and checked; then checks that
must fail.
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import promote_properties as promote
from spark_testing import at, check, columns, hide, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

# What a deployment's tables gained: these, the first time.
MOVED = {"$browser": "browser", "$os": "os", "$device_type": "device_type"}


def splits() -> None:
    def split(text: str):
        return promote.split(text, MOVED)

    # Nothing moved: the text as it was, however it was written.
    for text in ['{"plan":"pro","n":1}', '{ "a" : [1, 2.50] }', "[]", '"x"', "{}"]:
        check(f"left alone: {text}", split(text), (text, None, None, None))
    check(
        "moved, the rest kept, each number as written",
        split(
            '{"a":1,"$browser":"Chrome","b":5e-7,"$os":"Mac OS X","c":1e+21,"$device_type":"Desktop"}'
        ),
        ('{"a":1,"b":5e-7,"c":1e+21}', "Chrome", "Mac OS X", "Desktop"),
    )
    # What a column keeps: text as sent, an empty string too, a number's text, nothing else.
    check("an empty string is kept", split('{"$browser":""}'), ("{}", "", None, None))
    check("a number as its text", split('{"$browser":12.5}'), ("{}", "12.5", None, None))
    check("a boolean, a null", split('{"$browser":true,"$os":null}'), ("{}", None, None, None))
    check("an object", split('{"$browser":{"a":1}}'), ("{}", None, None, None))
    # Text as JSON.stringify writes it: escapes where it escapes, none where it does not.
    sent = r'{"$os":"x","s":"é \n\"q\"\u0001","l":"\ud800"}'
    written = '{"s":"é ' + r'\n\"q\"\u0001","l":"\ud800"}'
    check("escapes as JSON.stringify", split(sent), (written, None, "x", None))


ROWS = [
    {
        "event_id": "e1",
        "__ingest_ts": "2026-09-20 10:00:00",
        "person_key": "k1",
        "properties": '{"$browser":"Chrome","$os":"Mac OS X","$device_type":"Desktop","plan":"pro"}',
    },
    {
        "event_id": "e2",
        "__ingest_ts": "2026-09-20 11:00:00",
        "person_key": "k2",
        "properties": '{"n":1}',
    },
    {
        "event_id": "e3",
        "__ingest_ts": "2026-09-21 09:00:00",
        "person_key": "k3",
        "properties": '{"$browser":"","$os":"iOS"}',
    },
    # A person an erasure hid: not copied.
    {
        "event_id": "e4",
        "__ingest_ts": "2026-09-21 10:00:00",
        "person_key": "gone",
        "properties": '{"$browser":"Safari"}',
    },
]


def copies() -> None:
    from pyspark.sql import Row

    with tempfile.TemporaryDirectory() as warehouse:
        spark = session(warehouse, "test-promote-properties")
        # The table as it was: the events schema less the columns it gained.
        before = [c for c in columns("events") if c[0] not in MOVED.values()]
        ddl = ", ".join(f"{n} {t}{' NOT NULL' if required else ''}" for n, t, required in before)
        spark.sql(
            f"""CREATE TABLE r2.ns.events_before ({ddl}) USING iceberg
                PARTITIONED BY (days(__ingest_ts)) TBLPROPERTIES ('format-version' = '2')"""
        )
        rows = []
        for row in ROWS:
            values = {}
            for name, kind, required in before:
                value = row.get(name)
                if value is None and required:
                    value = row["__ingest_ts"] if kind == "TIMESTAMP_NTZ" else ""
                values[name] = (
                    at(value) if kind == "TIMESTAMP_NTZ" and isinstance(value, str) else value
                )
            rows.append(Row(**values))
        schema = ", ".join(f"{n} {t}" for n, t, _ in before)
        spark.createDataFrame(rows, schema).writeTo("r2.ns.events_before").append()
        check("a person hidden", hide(spark, "ns", "events_before", "person_key", ["gone"]), 1)

        create_table(spark, "ns", "events")
        check(
            "the copy succeeds",
            promote.copy(spark, "r2.ns.events_before", "r2.ns.events", MOVED),
            0,
        )
        got = {
            r.event_id: (r.properties, r.browser, r.os, r.device_type)
            for r in spark.table("r2.ns.events").collect()
        }
        check(
            "each row moved, the hidden one left out",
            got,
            {
                "e1": ('{"plan":"pro"}', "Chrome", "Mac OS X", "Desktop"),
                "e2": ('{"n":1}', None, None, None),
                "e3": ("{}", "", "iOS", None),
            },
        )
        held = lambda: promote.check(spark, "r2.ns.events_before", "r2.ns.events", MOVED)
        check("the check holds", held(), 0)
        # An event that arrives after the copy is the new table's own.
        insert_rows(
            spark, "ns", "events", [{"event_id": "e5", "__ingest_ts": "2026-10-01 10:00:00"}]
        )
        check("a later event is not one missing", held(), 0)
        # A copied row lost, or written twice: the check fails.
        spark.sql("DELETE FROM r2.ns.events WHERE event_id = 'e2'")
        check("a lost row is found", held(), 1)
        twice = {
            "event_id": "e2",
            "__ingest_ts": "2026-09-20 11:00:00",
            "person_key": "k2",
            "properties": '{"n":1}',
        }
        insert_rows(spark, "ns", "events", [twice, twice])
        check("a row twice is found", held(), 1)
        spark.stop()


if __name__ == "__main__":
    splits()
    copies()
