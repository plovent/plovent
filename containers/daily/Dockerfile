# syntax=docker/dockerfile:1.7
#
# The daily job, as a Cloudflare Container: scripts/erase.py,
# scripts/seed_distinct_ids.py, scripts/dedupe_events.py, scripts/compact_rollup.py,
# scripts/compact_firsts.py and scripts/expire_signals.py with a JVM, Spark and
# the Iceberg jars — the Iceberg writes a Worker cannot do, run on the
# deployment's own Cloudflare account and started by its cron.
#
# Built from the repository root (`image_build_context` in wrangler.jsonc), for
# linux/amd64, which is what Cloudflare runs.
#
# Spark 4.1, the newest line a released Iceberg supports: Iceberg 1.11 ships
# runtimes for 3.5, 4.0 and 4.1, and 1.12 leaves 4.2 out on purpose. Move to
# 4.2 when an Iceberg release carries its runtime. 4.1 also moves the
# libraries 3.5 pinned, which carried most of 3.5's CVEs: Hadoop 3.3.4 to
# 3.4.2, Netty 4.1.96 to 4.2.7, Jackson 2.15 to 2.21.
#
# Measured 2026-09-24 (Trivy, HIGH and CRITICAL; size compressed as pushed):
#
#   the first image, Spark 3.5.3, whole         89 findings, 7 critical, 512 MB
#   Spark 3.5.9 trimmed, as below                70 findings, 4 critical, 355 MB
#   this one, Spark 4.1.3 trimmed                51 findings, 2 critical, 383 MB
#
# None in the OS packages. What remains is mostly the libraries Iceberg's own
# jars bundle (14) and Netty 4.2.7 (17); both move with their next releases.
#
# Our own image rather than Apache's official `spark` one, which ships all of
# Spark and is bigger than this whole image (815 MB compressed for
# 4.1.3-java21-python3, measured against Docker Hub 2026-09-24). Kept small and
# closed: the base pinned by digest, the Iceberg jars checked against their
# SHA-256s, no pip or build tools in the final stage, and a user that is not
# root.

ARG BASE=eclipse-temurin:21-jre-noble@sha256:7edbe8532195c8222735caca437e56780e1fc7db08a4b4b4af77fe188cccc15f

FROM ${BASE} AS build

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

# Installed and trimmed in one step, so the full distribution never lands in a
# layer. Spark ships Hive and its metastore, MLlib, Kubernetes, YARN,
# ZooKeeper, DStreams, Spark Connect and its REPL, Declarative Pipelines, a
# Scala compiler, RocksDB, LevelDB, ORC, and Netty's native code for macOS,
# Windows, ARM and RISC-V. A Spark SQL job over an Iceberg REST catalog, on
# linux/amd64, loads none of them: 287 jars and 461 MB become 169 and about
# 190 MB, verified by running both scripts' reads and writes on exactly this
# set. Ivy stays — Spark 4.1's launcher loads it at startup even when nothing
# is fetched.
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir pyspark==4.1.4 \
 && cd /opt/venv/lib/python3*/site-packages/pyspark/jars \
 && rm -rf connect-repl \
 && rm -f hive-* spark-hive* derby* datanucleus-* javax.jdo-* jdo-api-* javolution-* libfb303-* libthrift-* \
      transaction-api-* HikariCP-* commons-dbcp-* jpam-* jta-* ST4-* antlr-runtime-* \
      spark-mllib* breeze* spire* algebra_* cats-kernel* arpack* blas-* lapack-* JLargeArrays-* JTransforms-* \
      spark-graphx* spark-streaming* spark-repl* scala-compiler-* jline-* spark-connect* spark-pipelines* \
      spark-kubernetes* kubernetes-* vertx-* zjsonpatch-* spark-yarn* zookeeper-* curator-* \
      rocksdbjni-* leveldbjni-* orc-* \
      netty-codec-classes-quic-* netty-codec-native-quic-* netty-codec-http3-* \
      *-osx-* *-windows-* *-linux-aarch_64* *-linux-riscv64* \
 && /opt/venv/bin/python -m pip uninstall -y pip

# Baked in, so a run fetches nothing from Maven, and checked, so a changed jar
# fails the build. The versions erase.py was tested against; change both
# together, with their new checksums.
ADD --checksum=sha256:d6ea6c5d099288daeb7d5a92061bd3d7d8f296492632b42378e5f2f0e3066242 \
    https://repo1.maven.org/maven2/org/apache/iceberg/iceberg-spark-runtime-4.1_2.13/1.12.0/iceberg-spark-runtime-4.1_2.13-1.12.0.jar /opt/jars/
ADD --checksum=sha256:38f01da7e96850cdd05e6616d758b77b43314b712a8808e3f9a824d56976162f \
    https://repo1.maven.org/maven2/org/apache/iceberg/iceberg-aws-bundle/1.12.0/iceberg-aws-bundle-1.12.0.jar /opt/jars/
RUN chmod 755 /opt/jars && chmod 444 /opt/jars/*.jar

FROM ${BASE}

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin job

COPY --from=build /opt/venv /opt/venv
COPY --from=build /opt/jars /opt/jars
ENV ICEBERG_JARS=/opt/jars/iceberg-spark-runtime-4.1_2.13-1.12.0.jar,/opt/jars/iceberg-aws-bundle-1.12.0.jar \
    HOME=/tmp

COPY scripts/r2_spark.py scripts/erase.py scripts/seed_distinct_ids.py scripts/dedupe_events.py scripts/compact_rollup.py scripts/compact_firsts.py scripts/expire_signals.py /opt/
COPY containers/daily/run.sh /opt/run.sh
USER job
ENTRYPOINT ["/bin/bash", "/opt/run.sh"]
