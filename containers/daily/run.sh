#!/bin/bash
# The daily job: erasures owed to the tables, then `person_distinct_ids`
# seeded once where the deployment kept people before it existed, then events
# stored twice dropped from settled days, then the rollup's settled days
# compacted, then the first-seen table's, then logs and
# metrics past their retention expired, then recordings' rows, heatmaps'
# points and, where a project keeps them for a time, events. Erasures first,
# so compaction never rewrites rows about to go, and no erased person is
# seeded. Copies right after, so they never rewrite a day an erasure is about
# to, and nothing after them reads a day they are about to change; they come
# before the compactions only for that, as nothing the job compacts is made
# from the events table. Each runs whatever the others did; the exit says
# whether any failed.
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

# A run a token on some projects started (API.md §7.5) is their erasures
# alone, ERASURES_ONLY: their requests, ERASURE_PROJECTS, or every project's
# where that is empty. The rest waits for the next whole run.
projects=()
if [ -n "${ERASURE_PROJECTS:-}" ]; then
  projects=(--projects "$ERASURE_PROJECTS")
fi

/opt/venv/bin/python -u /opt/erase.py \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") \
  --queue "$QUEUE_URL" --queue-token-file <(printf '%s' "$ERASURE_TOKEN") \
  ${projects[@]+"${projects[@]}"} || status=1

if [ -n "${ERASURES_ONLY:-}" ]; then
  exit $status
fi

# The table a persons batch export reads.
if offered batch_exports; then
  /opt/venv/bin/python -u /opt/seed_distinct_ids.py \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

# Each event once, over the settled days of DEDUPE_LOOKBACK_DAYS (7 unless
# set), rewriting a day where its copies are more than DEDUPE_THRESHOLD of its
# rows (any copy unless set). The script reads both from the environment, and
# reports the hours it took copies from to COPIES_URL, for the rollup and the
# 15-minute counts to be checked again.
/opt/venv/bin/python -u /opt/dedupe_events.py \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") \
  --report "$COPIES_URL" --report-token-file <(printf '%s' "$ERASURE_TOKEN") || status=1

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

# The loop's own, whatever is offered (API.md §3.10, §5.8, §5.17): recordings'
# rows and console lines past their recording's days, each row stamped with
# them; heatmaps' points past their days, 90 unless set, PostHog's.
/opt/venv/bin/python -u /opt/expire_signals.py --signal recordings \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1

/opt/venv/bin/python -u /opt/expire_signals.py --signal heatmaps --days "${HEATMAPS_RETENTION_DAYS:-90}" \
  --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1

# Each project's events past its days, and what was made from them, where any
# project keeps them for a time: EVENTS_RETENTION, every project's days, JSON,
# which the Worker reads from PROJECTS and EVENTS_RETENTION_DAYS. Unset, every
# project keeps them until they are deleted, as before there was a setting.
if [ -n "${EVENTS_RETENTION:-}" ]; then
  /opt/venv/bin/python -u /opt/expire_signals.py --signal events --retention "$EVENTS_RETENTION" \
    --account "$ACCOUNT_ID" --bucket "$BUCKET" --token-file <(printf '%s' "$CATALOG_TOKEN") || status=1
fi

exit $status
