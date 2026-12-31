#!/usr/bin/env bash
# build.sh <commit|tree>: a copy of the repo's web build inputs under b/src, built the shipped way into b/site
set -euo pipefail; H="$(cd "$(dirname "$0")" && pwd)"; R="$(git -C "$H" rev-parse --show-toplevel)"; C=${1:-tree}; P="web ios/Drome/Assets.xcassets deploy/web server/Cargo.toml"
rm -rf "$H/src"; mkdir -p "$H/src"
if [ "$C" = tree ]; then (cd $R && tar --exclude=node_modules --exclude=target -cf - $P) | tar -x -C "$H/src"; else git -C $R archive "$C" $P | tar -x -C "$H/src"; fi
git -C $R archive "${C/tree/HEAD}" deploy/web | tar -x -C "$H" && rm -rf "$H/shipped" && mv "$H/deploy/web" "$H/shipped" && rmdir "$H/deploy"
ln -s $R/web/node_modules "$H/src/web/node_modules"
rm -rf "$H/site"; mkdir -p "$H/site"; (cd "$H/src/web" && node build.mjs --out "$H/site"); (cd $R; echo "$C $(git rev-parse --short HEAD)") > "$H/BUILD"; ls "$H/site" "$H/site/app" | head -30
