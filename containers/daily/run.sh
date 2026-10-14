#!/bin/bash
# The daily job: erasures owed to the tables, then `person_distinct_ids`
# seeded once where the deployment kept people before it existed, then the
# rollup's settled days compacted, then the first-seen table's, then logs and
# metrics past their retention expired. Erasures first, so compaction never
# rewrites rows about to go, and no erased person is seeded. Each runs
# whatever the others did; the exit says whether any failed.
#
# A parked product's part runs only where PRODUCTS offers it (API.md §3.12):
# the Worker passes the products offered by name, comma-separated, `all`
# spelled out. Run by hand without PRODUCTS, every part runs, as before.
#
# The scripts read their tokens from files. Each gets a pipe instead, fed from
# the environment by bash's own `printf` (`<(...)`), so a token is never on a
# disk, nor in a process's arguments: Cloudflare's 2026-09-24 disclosure showed
# a container's disk could outlive it until 2026-09-19.
set -u
status=0

offered() {
  [ -z "${PRODUCTS+set}" ] && return 0
  case ",${PRODUCTS}," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}

/opt/venv/bin/python -u /opt/erase.py \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") \
  --queue "$QUEUE_URL" --queue-token-file <(printf '%s' "$ERASURE_TOKEN") || status=1

# The table a persons batch export reads.
if offered batch_exports; then
  /opt/venv/bin/python -u /opt/seed_distinct_ids.py \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

/opt/venv/bin/python -u /opt/compact_rollup.py \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1

/opt/venv/bin/python -u /opt/compact_firsts.py \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1

if offered logs; then
  /opt/venv/bin/python -u /opt/expire_signals.py --signal logs --days "${LOGS_RETENTION_DAYS:-14}" \
    --max-days "${LOGS_MAX_RETENTION_DAYS:-30}" \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

if offered metrics; then
  /opt/venv/bin/python -u /opt/expire_signals.py --signal metrics --days "${METRICS_RETENTION_DAYS:-30}" \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

if offered tracing; then
  /opt/venv/bin/python -u /opt/expire_signals.py --signal traces --days "${TRACES_RETENTION_DAYS:-14}" \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

exit $status
