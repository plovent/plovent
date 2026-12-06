"""
What the Spark scripts' tests share. Not a test itself.

- **A local Iceberg catalog named `r2`**, as the scripts name R2 Data Catalog,
  so each script runs against it unchanged, on the Spark and Iceberg the daily
  job runs: `r2_spark.ICEBERG` names the runtime, and `pnpm verify` checks it
  is the image's.
- **Tables as production has them**: each from the stream schema
  `scripts/provision.ts` generates into `infra/`, in its order, required
  columns required, with the `__ingest_ts` Pipelines puts first and the day
  partitioning its sinks write. A table here cannot drift from the real one.
- **An equality delete, as the Worker writes one** to hide a person
  (`packages/person/src/hide.ts`): Spark writes only position deletes.
- **`check`**, which stops at the first thing that is not what it should be.
"""

from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

from r2_spark import ICEBERG

ROOT = Path(__file__).resolve().parent.parent

# The runtime alone: a local catalog needs no S3 bundle.
RUNTIME = next(jar for jar in ICEBERG.split(",") if "iceberg-spark-runtime" in jar)

SCHEMAS = {
    "events": "stream-schema.json",
    "person_event_daily": "person-event-daily-schema.json",
    "person_event_first": "person-event-first-schema.json",
    "person_overrides": "person-overrides-schema.json",
    "person_distinct_ids": "person-distinct-ids-schema.json",
    "persons": "persons-schema.json",
    "person_event_revenue": "person-event-revenue-schema.json",
    "event_counts_15m": "event-counts-15m-schema.json",
    "session_replay_events": "session-replay-events-schema.json",
    "console_logs": "console-logs-schema.json",
    "heatmaps": "heatmaps-schema.json",
}
TYPES = {
    "string": "STRING",
    "json": "STRING",
    "int32": "INT",
    "int64": "BIGINT",
    "float32": "FLOAT",
    "float64": "DOUBLE",
    "bool": "BOOLEAN",
    "timestamp": "TIMESTAMP_NTZ",
    "binary": "BINARY",
}
FILLER = {"STRING": "", "INT": 0, "BIGINT": 0, "FLOAT": 0.0, "DOUBLE": 0.0, "BOOLEAN": False}


def session(warehouse: str, name: str):
    from pyspark.sql import SparkSession

    spark = (
        SparkSession.builder.appName(name)
        .master("local[2]")
        .config("spark.jars.packages", RUNTIME)
        .config(
            "spark.sql.extensions",
            "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions",
        )
        .config("spark.sql.catalog.r2", "org.apache.iceberg.spark.SparkCatalog")
        .config("spark.sql.catalog.r2.type", "hadoop")
        .config("spark.sql.catalog.r2.warehouse", f"file://{warehouse}")
        .config("spark.sql.catalog.r2.cache-enabled", "false")
        .config("spark.sql.defaultCatalog", "r2")
        .config("spark.sql.session.timeZone", "UTC")
        .config("spark.ui.enabled", "false")
        .getOrCreate()
    )
    spark.sparkContext.setLogLevel("ERROR")
    return spark


def columns(table: str) -> list[tuple[str, str, bool]]:
    """(name, Spark type, required), in the table's order: `__ingest_ts` first, as Pipelines writes it."""
    fields = json.loads((ROOT / "infra" / SCHEMAS[table]).read_text())["fields"]
    return [("__ingest_ts", "TIMESTAMP_NTZ", True)] + [
        (f["name"], TYPES[f["type"]], bool(f.get("required"))) for f in fields
    ]


def create(spark, namespace: str, table: str, delete_mode: str = "copy-on-write") -> None:
    """The table as production has it, partitioned by the day of `__ingest_ts`."""
    name = f"r2.{namespace}.{table}"
    spark.sql(f"DROP TABLE IF EXISTS {name}")
    ddl = ", ".join(
        f"{n} {t}{' NOT NULL' if required else ''}" for n, t, required in columns(table)
    )
    spark.sql(
        f"""CREATE TABLE {name} ({ddl}) USING iceberg PARTITIONED BY (days(__ingest_ts))
            TBLPROPERTIES ('format-version' = '2', 'write.delete.mode' = '{delete_mode}',
                           'write.update.mode' = '{delete_mode}', 'write.merge.mode' = '{delete_mode}')"""
    )


def at(text: str) -> dt.datetime:
    return dt.datetime.fromisoformat(text)


def insert(spark, namespace: str, table: str, rows: list[dict]) -> None:
    """Rows by column name; a required column not given gets a filler, an optional one null."""
    from pyspark.sql import Row

    shape = columns(table)
    filled = []
    for row in rows:
        values = {}
        for name, kind, required in shape:
            value = row.get(name)
            if value is None and required:
                value = row["__ingest_ts"] if kind == "TIMESTAMP_NTZ" else FILLER[kind]
            values[name] = (
                at(value) if kind == "TIMESTAMP_NTZ" and isinstance(value, str) else value
            )
        filled.append(Row(**values))
    schema = ", ".join(f"{n} {t}" for n, t, _ in shape)
    spark.createDataFrame(filled, schema).writeTo(f"r2.{namespace}.{table}").append()


def hide(spark, namespace: str, table: str, column: str, values: list[str]) -> int:
    """
    What the Worker's erasure writes: an equality delete of `column` in
    `values`, one in each day's partition holding such a row. Returns how
    many delete files it committed.
    """
    jvm = spark._jvm
    gateway = spark.sparkContext._gateway
    name = f"r2.{namespace}.{table}"
    loaded = jvm.org.apache.iceberg.spark.Spark3Util.loadIcebergTable(spark._jsparkSession, name)
    quoted = ", ".join(f"'{v}'" for v in values)
    days = [
        r[0]
        for r in spark.sql(
            f"SELECT DISTINCT datediff(to_date(__ingest_ts), DATE '1970-01-01') FROM {name} "
            f"WHERE {column} IN ({quoted})"
        ).collect()
    ]
    schema = loaded.schema()
    ids = gateway.new_array(gateway.jvm.int, 1)
    ids[0] = schema.findField(column).fieldId()
    wanted = jvm.java.util.ArrayList()
    wanted.add(column)
    delete_schema = schema.select(wanted)
    parquet = jvm.org.apache.iceberg.FileFormat.PARQUET
    # GenericAppenderFactory, which this used, left Iceberg in 1.12. The factory's
    # `builderFor` is not public, so its builder is made directly.
    builder = getattr(jvm.org.apache.iceberg.data, "GenericFileWriterFactory$Builder")
    factory = (
        builder(loaded)
        .deleteFileFormat(parquet)
        .equalityFieldIds(ids)
        .equalityDeleteRowSchema(delete_schema)
        .build()
    )
    row_delta = loaded.newRowDelta()
    for day in days:
        partition = jvm.org.apache.iceberg.PartitionData(loaded.spec().partitionType())
        partition.set(0, day)
        path = loaded.locationProvider().newDataLocation(
            loaded.spec(), partition, f"equality-delete-{day}-{column}.parquet"
        )
        output = jvm.org.apache.iceberg.encryption.EncryptedFiles.plainAsEncryptedOutput(
            loaded.io().newOutputFile(path)
        )
        writer = factory.newEqualityDeleteWriter(output, loaded.spec(), partition)
        try:
            for value in values:
                record = jvm.org.apache.iceberg.data.GenericRecord.create(delete_schema)
                record.setField(column, value)
                writer.write(record)
        finally:
            writer.close()
        row_delta.addDeletes(writer.toDeleteFile())
    if days:
        row_delta.commit()
    return len(days)


def check(name: str, got, want) -> None:
    if got != want:
        print(f"FAIL {name}\n  got  {got}\n  want {want}")
        sys.exit(1)
    print(f"ok   {name}")
