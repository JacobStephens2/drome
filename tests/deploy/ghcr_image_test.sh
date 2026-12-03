#!/usr/bin/env bash
# Seam: the SHA-pinned image CI publishes and the host pulls.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
workflow="$ROOT/.github/workflows/server-deploy.yml"
host_deploy="$ROOT/deploy/drome-deploy"

fail() {
	printf 'FAIL: %s\n' "$1" >&2
	exit 1
}

build=$(sed -n '/^  build:$/,/^  deploy:$/p' "$workflow")
published_image=$(sed -n 's/^[[:blank:]]*run: echo "IMAGE=\([^"]*\)" >> "[$]GITHUB_ENV"$/\1/p' <<<"$build")
owner=$(sed -n 's|^REPO=\([^/]*\)/.*|\1|p' "$host_deploy" | tr '[:upper:]' '[:lower:]')
owner_expression="\${GITHUB_REPOSITORY_OWNER,,}"
published_image=${published_image/"$owner_expression"/"$owner"}
deployed_image=$(sed -n 's/^IMAGE=//p' "$host_deploy")

[[ -n "$deployed_image" && "$published_image" == "$deployed_image" ]] ||
	fail "CI publishes '$published_image' but the host pulls '$deployed_image'"

grep -Fxq '  packages: write' "$workflow" || fail "workflow does not grant packages: write"
grep -Fxq '          push: true' <<<"$build" || fail "build does not push the image"
grep -Fxq "          tags: \${{ env.IMAGE }}:\${{ github.sha }}" <<<"$build" ||
	fail "build must tag the image only with the git SHA"
grep -Fxq "            org.opencontainers.image.source=https://github.com/\${{ github.repository }}" <<<"$build" ||
	fail "build does not set the OCI source label"

printf 'ok\n'
