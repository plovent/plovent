#!/bin/sh
# Builds the daily job's image (containers/daily/Dockerfile) for linux/amd64
# and pushes it to Cloudflare's registry, then prints the image's name for
# apps/edge-self/wrangler.jsonc's `containers[0].image`. A deploy that names
# a pushed image builds nothing, so it needs no Docker.
#
# Builds with Apple's `container` where it is installed, else Docker. The
# context is staged under ~/.cache with only what the Dockerfile copies:
# Apple's builder fails on the repository root's allow-list ignore file
# ("changes out of order") and reads nothing from /private/tmp. run.sh sits at
# the staged context's top, and the staged Dockerfile's COPY says so.
#
#   set -a; . ./.env; set +a   # CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
#   sh scripts/push-daily-image.sh
set -eu
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID, as .env does}"

image="registry.cloudflare.com/$CLOUDFLARE_ACCOUNT_ID/plovent-daily:$(git rev-parse --short HEAD)"
context="$HOME/.cache/plovent/daily-context"
rm -rf "$context"
mkdir -p "$context/scripts"
cp scripts/r2_spark.py scripts/erase.py scripts/seed_distinct_ids.py \
	scripts/compact_rollup.py scripts/compact_firsts.py scripts/expire_signals.py "$context/scripts/"
cp containers/daily/run.sh "$context/run.sh"
sed 's#^COPY containers/daily/run.sh /opt/run.sh#COPY run.sh /opt/run.sh#' \
	containers/daily/Dockerfile >"$context/Dockerfile"
grep -q '^COPY run.sh /opt/run.sh' "$context/Dockerfile" || {
	echo "containers/daily/Dockerfile no longer copies containers/daily/run.sh as this script expects" >&2
	exit 1
}

if command -v container >/dev/null 2>&1; then
	tool=container
else
	tool=docker
fi
(cd "$context" && "$tool" build --platform linux/amd64 -t "$image" -f Dockerfile .)

# A password good for 15 minutes, from wrangler, straight to the login: never printed.
credentials=$(pnpm exec wrangler containers registries credentials registry.cloudflare.com --push --json)
username=$(printf '%s' "$credentials" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>process.stdout.write(JSON.parse(s).username))')
if [ "$tool" = container ]; then
	printf '%s' "$credentials" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>process.stdout.write(JSON.parse(s).password))' |
		container registry login --username "$username" --password-stdin registry.cloudflare.com >/dev/null
	container image push --platform linux/amd64 "$image" >/dev/null
else
	printf '%s' "$credentials" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>process.stdout.write(JSON.parse(s).password))' |
		docker login --username "$username" --password-stdin registry.cloudflare.com >/dev/null
	docker push "$image" >/dev/null
fi
unset credentials
rm -rf "$context"
echo "$image"
