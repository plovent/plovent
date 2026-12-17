#!/usr/bin/env bash
# Records every SDK in the corpus, one at a time, under PostHog's compliance
# contracts: the first protocol, which every PostHog SDK sends by default, and
# Capture V1 (POST /i/v1/analytics/events), where an SDK speaks it.
#
# Each adapter gets its own port, is started here, is checked to be the SDK we
# expect before anything is recorded, and is stopped by PID — never by pattern.
# An adapter left running from an earlier attempt once answered in place of the
# one meant to be recorded, and its traffic was written under the wrong name.
#
#   ./conformance/record.sh                    # every SDK
#   ./conformance/record.sh posthog-browser    # just one, by id
#
# Afterwards it rewrites the tables COMPATIBILITY.md promises from.
set -euo pipefail
cd "$(dirname "$0")"

(cd adapters && pnpm install --frozen-lockfile --silent)

# id | sdk it must report | adapter command | harness sdk-type | port | mock port | protocol | suites
#
# Every recording is wire: the SDK's own transport sent every byte.
#
# The first protocol, as each SDK sends it by default:
#
# posthog-js is the browser SDK sites run today, driven in headless Chrome by
# our adapter (adapters/chrome/posthog-js.js) with its own transport and gzip.
# posthog-node and posthog-python run under PostHog's own adapters, which
# advertise capture_v0 and capture_ai_v0, so both suites run.
#
# Capture V1:
#
# posthog-node speaks V1 when POSTHOG_CAPTURE_MODE=v1, and its adapter — PostHog's
# own — then advertises capture_v1 and capture_ai_v0, so both suites run.
# posthog-python and posthog-go speak it when their client is told to, which
# their adapters do with CAPTURE_MODE=v1; posthog-python's then advertises
# capture_ai_v0 too. posthog-rs speaks it when built with its capture-v1
# feature, and its adapter then calls itself posthog-rs-v1.
#
# posthog-browser is PostHog's unreleased @posthog/browser, built from source
# (adapters/chrome/build.mjs) and driven in headless Chrome by our adapter.
# plovent-browser is this repository's own client (packages/browser),
# ported from it and driven by the same adapter.
#
# posthog-react-native 5.x speaks Capture V1 by default, and so does
# @plovent/react-native (packages/react-native), built here first; both run
# in Node against a stand-in for React Native (adapters/react-native), in
# UTC, so the time zone the client reads is no one's.
SDKS=(
  "posthog-js|posthog-js|node chrome/posthog-js.js|client|18580|18582|v0|capture"
  "posthog-node-v0|posthog-node|node node/adapter.js|server|18680|18681|v0|capture capture_ai"
  "posthog-python|posthog-python|uv run --quiet python/adapter.py|server|18780|18781|v0|capture capture_ai"
  "posthog-go|posthog-go|go -C go run .|server|18880|8081|v0|capture"
  "posthog-ruby|posthog-ruby-async|env BUNDLE_GEMFILE=ruby/Gemfile bundle exec ruby ruby/adapter.rb|server|18980|18981|v0|capture"
  "posthog-php|posthog-php-lib_curl|env PROXY_PORT=19082 python3 php/server.py|server|19080|19081|v0|capture"
  "posthog-dotnet|posthog-dotnet|env ASPNETCORE_URLS=http://127.0.0.1:19180 dotnet run --project dotnet --no-build|server|19180|19181|v0|capture"
  "posthog-rs|posthog-rs-v0|./rust/target/debug/sdk-adapter|server|8080|19281|v0|capture"
  "posthog-node|posthog-node|env POSTHOG_CAPTURE_MODE=v1 node node/adapter.js|server|18180|18181|v1|capture_v1 capture_ai"
  "posthog-python-v1|posthog-python|env CAPTURE_MODE=v1 uv run --quiet python/adapter.py|server|19380|19381|v1|capture_v1 capture_ai"
  "posthog-go-v1|posthog-go|env CAPTURE_MODE=v1 go -C go run .|server|19480|8081|v1|capture_v1"
  "posthog-rs-v1|posthog-rs-v1|./rust/target/v1/debug/sdk-adapter|server|8080|19581|v1|capture_v1"
  "posthog-browser|posthog-browser|node chrome/adapter.js|client|18380|18382|v1|capture_v1"
  "plovent-browser|plovent-browser|env CLIENT=plovent node chrome/adapter.js|client|18480|18482|v1|capture_v1"
  "posthog-react-native|posthog-react-native|env TZ=UTC node react-native/adapter.js|client|19680|19682|v1|capture_v1"
  "plovent-react-native|plovent-react-native|env TZ=UTC CLIENT=plovent node react-native/adapter.js|client|19780|19782|v1|capture_v1"
)

# Some of PostHog's adapters fix a port, whatever they are told: posthog-go
# allowlists a mock on 8081, and posthog-rs listens on 8080. SDKs are recorded
# one at a time, so a fixed port is safe.

# Init options an SDK has no way to express. A test that sets one is recorded
# as skipped, with the reason, rather than run against a client that would
# ignore the setting; the adapter also refuses them, so nothing slips by.
SKIPS_posthog_browser=(
  "max_retries=the client has no retry-count option, and always makes up to 4 attempts"
  "historical_migration=the client has no historical-migration mode"
  "disable_geoip=the client has no option to disable GeoIP"
)
SKIPS_posthog_rs=(
  "enable_compression=the client takes compression from its own configuration at start-up, not per client"
)
# The same three: Plovent's client keeps @posthog/browser's options here.
SKIPS_plovent_browser=("${SKIPS_posthog_browser[@]}")
# And its React Native client, which is the same client on a device.
SKIPS_plovent_react_native=("${SKIPS_posthog_browser[@]}")
SKIPS_posthog_react_native=(
  "max_retries=the client has no retry-count option for Capture V1, and resends between flushes, backing off"
)

record() {
  local id=$1 name=$2 command=$3 type=$4 port=$5 mock=$6 protocol=$7 suites=$8
  for p in "$port" "$((port + 1))" "$mock"; do
    if lsof -ti "tcp:$p" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "Port $p is already in use; stop whatever holds it first." >&2
      exit 1
    fi
  done

  if [[ $id == posthog-dotnet ]]; then
    (cd adapters/dotnet && dotnet build -v q --nologo >/dev/null)
  fi

  if [[ $id == posthog-rs ]]; then
    (cd adapters/rust && cargo build --quiet)
  elif [[ $id == posthog-rs-v1 ]]; then
    # Its own target directory, so neither build overwrites the other.
    (cd adapters/rust && cargo build --quiet --features capture-v1 --target-dir target/v1)
  fi

  if [[ $id == posthog-browser ]]; then
    (cd adapters && node chrome/build.mjs)
  elif [[ $id == plovent-browser ]]; then
    (cd adapters && node chrome/build.mjs plovent)
  elif [[ $id == plovent-react-native ]]; then
    (cd .. && pnpm --filter @plovent/react-native build >/dev/null)
  fi

  # shellcheck disable=SC2086 # the command is words, deliberately split
  (cd adapters && PORT=$port exec $command) >"adapter-$id.log" 2>&1 &
  adapter_pid=$!
  # On return, and on exit too: under set -e a failed recording exits the
  # script without returning, and the adapter would outlive it. A global, as
  # the exit trap runs after this function's locals are gone.
  trap 'kill "${adapter_pid:-}" 2>/dev/null || true' RETURN EXIT

  for _ in $(seq 1 50); do
    curl -sf "localhost:$port/health" >/dev/null 2>&1 && break
    sleep 0.2
  done

  local args=()
  for suite in $suites; do args+=(--suite "$suite"); done
  local skips="SKIPS_${id//-/_}[@]"
  for skip in ${!skips+"${!skips}"}; do args+=(--skip-if-init "$skip"); done

  uv run --quiet record.py --adapter-url "http://localhost:$port" --mock-port "$mock" \
    --sdk-type "$type" --expect-sdk "$name" --fidelity wire --protocol "$protocol" "${args[@]}" 2>&1 \
    | grep -vE '^127\.0\.0\.1 |^ \* |WARNING: This is a development server|Press CTRL\+C'
}

for entry in "${SDKS[@]}"; do
  IFS='|' read -r id name command type port mock protocol suites <<<"$entry"
  if [[ $# -eq 0 || " $* " == *" $id "* ]]; then
    record "$id" "$name" "$command" "$type" "$port" "$mock" "$protocol" "$suites"
  fi
done

# What COMPATIBILITY.md promises is what was just recorded.
node --experimental-strip-types compatibility.ts --write
