#!/bin/sh
# ruff, at the version .ruff.toml requires, which uv fetches only once it is
# as old as the project's release age (`minimumReleaseAge` in
# pnpm-workspace.yaml): pnpm's rule, for the one tool that comes from PyPI.
#
#   sh scripts/ruff.sh          lint, and check the formatting   (pnpm check)
#   sh scripts/ruff.sh --fix    fix what it safely can, and format (pnpm fix)
set -eu
cd "$(dirname "$0")/.."
version=$(sed -n 's/^required-version = "==\(.*\)"$/\1/p' .ruff.toml)
minutes=$(sed -n 's/^minimumReleaseAge: *\([0-9]*\)$/\1/p' pnpm-workspace.yaml)
ruff() {
	uvx --quiet --exclude-newer "$((minutes / 1440)) days" "ruff@$version" "$@"
}
if [ "${1:-}" = "--fix" ]; then
	ruff check --fix
	ruff format
else
	ruff check
	ruff format --check
fi
