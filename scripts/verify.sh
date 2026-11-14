#!/bin/sh
# Everything a change must pass before it is done: the lockfile current and
# every version in line (scripts/check-versions.ts), lint and format —
# TypeScript's with oxc, Python's with ruff (scripts/ruff.sh) — types,
# the type-aware lint, every TypeScript test, and every test of the Spark
# scripts the daily job runs.
#
# Its tools first, and a missing one is a failure, not a skip: without DuckDB
# the tests that check answers against their definitions — trends, funnels,
# retention, lists, SQL, exports — skip themselves; and the Spark scripts'
# tests need a JVM, as the job does, and uv, which fetches their Spark, and ruff.
set -eu
missing=""
command -v duckdb >/dev/null 2>&1 || missing="$missing\n  the DuckDB CLI (macOS: brew install duckdb)"
command -v uv >/dev/null 2>&1 || missing="$missing\n  uv (macOS: brew install uv)"
java_major=$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n 1)
if [ -z "$java_major" ] || [ "$java_major" -lt 17 ]; then
	missing="$missing\n  Java 17 or later, for Spark 4.1 (macOS: brew install openjdk@21)"
fi
if [ -n "$missing" ]; then
	printf "verify: missing, so tests would skip or fail:%b\n" "$missing" >&2
	exit 1
fi

pnpm install --frozen-lockfile --prefer-offline --silent
# The site-facing packages' dist/: their dependents, apps/site among them, typecheck
# against its declarations, as a site that installs them does.
pnpm --filter=@plovent/browser --filter=@plovent/worker --filter=@plovent/vite --filter=@plovent/astro --filter=@plovent/openfeature run build
# What they import, a site has: none of the deployment's own packages, nor the Workers' types
# (scripts/check-packages.ts).
pnpm run check:packages
node --experimental-strip-types scripts/check-versions.ts
# The daily job's pushed image against the scripts it runs: a warning here,
# a refusal in edge-self's deploy (scripts/check-daily-image.ts).
node --experimental-strip-types --no-warnings scripts/check-daily-image.ts --warn
pnpm run check
pnpm -r typecheck
pnpm run check:types
pnpm test
for test in scripts/test_*.py; do
	echo "verify: $test"
	uv run --quiet "$test"
done
