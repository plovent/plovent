"""
A Spark session on R2 Data Catalog, for the scripts that write to its tables:
`erase.py` and `compact_rollup.py`. Not a script itself.
"""

from __future__ import annotations

import os

ICEBERG = (
    "org.apache.iceberg:iceberg-spark-runtime-4.1_2.13:1.11.0,"
    "org.apache.iceberg:iceberg-aws-bundle:1.11.0"
)


def session(account: str, bucket: str, token: str, name: str):
    from pyspark.sql import SparkSession

    builder = SparkSession.builder.appName(name)
    # The daily job's image carries the jars (`ICEBERG_JARS`), so a run
    # fetches nothing from Maven; run by hand, Spark resolves them itself.
    jars = os.environ.get("ICEBERG_JARS")
    builder = (
        builder.config("spark.jars", jars)
        if jars
        else builder.config("spark.jars.packages", ICEBERG)
    )
    spark = (
        builder.config(
            "spark.sql.extensions",
            "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions",
        )
        .config("spark.sql.catalog.r2", "org.apache.iceberg.spark.SparkCatalog")
        .config("spark.sql.catalog.r2.type", "rest")
        .config(
            "spark.sql.catalog.r2.uri", f"https://catalog.cloudflarestorage.com/{account}/{bucket}"
        )
        .config("spark.sql.catalog.r2.warehouse", f"{account}_{bucket}")
        .config("spark.sql.catalog.r2.token", token)
        .config("spark.sql.catalog.r2.io-impl", "org.apache.iceberg.aws.s3.S3FileIO")
        .config("spark.sql.catalog.r2.s3.remote-signing-enabled", "true")
        # Spark caches a table's metadata by default, and a count read through
        # the cache after a delete can still show the rows. That stale read is
        # the likeliest reason an equality delete once looked ignored.
        .config("spark.sql.catalog.r2.cache-enabled", "false")
        .config("spark.sql.defaultCatalog", "r2")
        # Timestamps here are UTC without a zone; so is every day this cuts.
        .config("spark.sql.session.timeZone", "UTC")
        .config("spark.driver.memory", os.environ.get("SPARK_DRIVER_MEMORY", "3g"))
        .getOrCreate()
    )
    spark.sparkContext.setLogLevel("ERROR")
    return spark
