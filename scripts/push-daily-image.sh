#!/bin/sh
# Builds the daily job's image (containers/daily/Dockerfile) for linux/amd64,
# pushes it to Cloudflare's registry and names it in
# apps/edge-self/wrangler.jsonc's `containers[0].image`, so the next deploy
# runs it. A deploy that names a pushed image builds nothing and needs no
# Docker; scripts/check-daily-image.ts refuses one older than the scripts.
#
# The image is tagged with the last commit to change what it is built from
# (the Dockerfile and every file it copies), so unchanged scripts keep their
# image, and uncommitted changes to them are refused: the tag would not say
# what is in the image.
#
# Builds with Apple's `container` where it is installed, else Docker. The
# context is staged under ~/.cache with only what the Dockerfile copies:
# Apple's builder fails on the repository root's allow-list ignore file
# ("changes out of order") and reads nothing from /private/tmp.
#
#   set -a; . ./.env; set +a   # CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
#   sh scripts/push-daily-image.sh
set -eu
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID, as .env does}"

check() { node --experimental-strip-types --no-warnings scripts/check-daily-image.ts "$@"; }
inputs=$(check --inputs)
# shellcheck disable=SC2086 # one path a word
if ! git diff --quiet HEAD -- $inputs || [ -n "$(git ls-files --others --exclude-standard -- $inputs)" ]; then
	echo "push-daily-image: commit the daily job's changes first; the image's tag names a commit:" >&2
	# shellcheck disable=SC2086
	git status --short -- $inputs >&2
	exit 1
fi
image="registry.cloudflare.com/$CLOUDFLARE_ACCOUNT_ID/plovent-daily:$(check --commit)"

context="$HOME/.cache/plovent/daily-context"
rm -rf "$context"
for input in $inputs; do
	mkdir -p "$context/$(dirname "$input")"
	cp "$input" "$context/$input"
done

if command -v container >/dev/null 2>&1; then
	tool=container
else
	tool=docker
fi
(cd "$context" && "$tool" build --platform linux/amd64 -t "$image" -f containers/daily/Dockerfile .)

# A password good for 15 minutes, from wrangler, straight to the login: never printed.
credentials=$(pnpm exec wrangler containers registries credentials registry.cloudflare.com --push --json)
field() { printf '%s' "$credentials" | node -e "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>process.stdout.write(JSON.parse(s).$1))"; }
username=$(field username)
if [ "$tool" = container ]; then
	field password | container registry login --username "$username" --password-stdin registry.cloudflare.com >/dev/null
	container image push --platform linux/amd64 "$image" >/dev/null
else
	field password | docker login --username "$username" --password-stdin registry.cloudflare.com >/dev/null
	docker push "$image" >/dev/null
fi
unset credentials
rm -rf "$context"

check --set-image "$image"
echo "push-daily-image: pushed $image; deploy apps/edge-self to run it"
