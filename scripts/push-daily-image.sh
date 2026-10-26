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
#
# `--hub <namespace>` pushes it to Docker Hub instead, public, for the
# installer's releases (another account can't pull from Cloudflare's registry
# of ours): logged in there beforehand, it prints the image pinned by its
# digest, for `pnpm release --image`, and leaves wrangler.jsonc alone.
#
#   container registry login --username <namespace> docker.io   # or docker login
#   sh scripts/push-daily-image.sh --hub <namespace>
set -eu
cd "$(dirname "$0")/.."
hub=""
if [ "${1:-}" = "--hub" ]; then
	hub="${2:?--hub takes a Docker Hub namespace}"
	hub="${hub#docker.io/}"
else
	: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID, as .env does}"
fi

check() { node --experimental-strip-types --no-warnings scripts/check-daily-image.ts "$@"; }
inputs=$(check --inputs)
# shellcheck disable=SC2086 # one path a word
if ! git diff --quiet HEAD -- $inputs || [ -n "$(git ls-files --others --exclude-standard -- $inputs)" ]; then
	echo "push-daily-image: commit the daily job's changes first; the image's tag names a commit:" >&2
	# shellcheck disable=SC2086
	git status --short -- $inputs >&2
	exit 1
fi
tag=$(check --commit)
if [ -n "$hub" ]; then
	image="docker.io/$hub/plovent-daily:$tag"
else
	image="registry.cloudflare.com/$CLOUDFLARE_ACCOUNT_ID/plovent-daily:$tag"
fi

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

if [ -n "$hub" ]; then
	if [ "$tool" = container ]; then
		container image push --platform linux/amd64 "$image" >/dev/null
	else
		docker push "$image" >/dev/null
	fi
	rm -rf "$context"
	# The digest the tag now names, as Docker Hub serves it to anyone.
	repo="$hub/plovent-daily"
	token=$(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$repo:pull" |
		node -e "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>process.stdout.write(JSON.parse(s).token))")
	digest=$(curl -fsSI -H "Authorization: Bearer $token" \
		-H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" \
		"https://registry-1.docker.io/v2/$repo/manifests/$tag" | tr -d '\r' |
		awk -F': ' 'tolower($1) == "docker-content-digest" { print $2 }')
	[ -n "$digest" ] || { echo "push-daily-image: Docker Hub didn't say $image's digest; is the repository public?" >&2; exit 1; }
	echo "push-daily-image: pushed $image; for a release:"
	echo "  pnpm release --image docker.io/$repo@$digest"
	exit 0
fi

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
