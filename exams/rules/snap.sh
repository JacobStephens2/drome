#!/usr/bin/env bash
# snap.sh <commit | tree>: pins core + bridge source AND the browser core's bytes exactly as they stand there
# (web/src/core/generated), checks they belong together, and builds the native half from the same source.
set -euo pipefail
H="$(cd "$(dirname "$0")" && pwd)"; S="$H/snap"; R="$(git -C "$H" rev-parse --show-toplevel)"; C="${1:-HEAD}"
rm -rf "$S"; mkdir -p "$S" "$H/core"
P=".cargo core web/bridge web/build-core.sh web/core-linker.sh web/src/core/generated"
if [ "$C" = tree ]; then (cd $R && tar --exclude=target -cf - $P) | tar -x -C "$S"; NAME="tree-$(cd $R && git rev-parse --short HEAD)"; else NAME="$(git -C $R rev-parse "$C")"; git -C $R archive "$NAME" $P | tar -x -C "$S"; fi
have=$(cat "$S/web/src/core/generated/source.sha256"); want=$("$S/web/build-core.sh" --source)
[ "$have" = "$want" ] && echo "bytes were built from this source" || { echo "WARNING: browser core is STALE (built from $have, source is $want); building it here with web/build-core.sh"; ln -sfn $R/web/node_modules "$S/web/node_modules"
  (export WASM_BINDGEN="${WASM_BINDGEN:-wasm-bindgen}" CARGO_BUILD_JOBS=2; nice -n 10 "$S/web/build-core.sh" 2>&1 | tail -3); NAME="$NAME-ownbuild"; }
cp "$S"/web/src/core/generated/{core.js,core_bg.wasm} "$H/core/"; echo '{"type":"module"}' > "$H/core/package.json"
cp "$S/web/bridge/Cargo.lock" "$H/par/Cargo.lock"
(cd "$H/par" && CARGO_BUILD_JOBS=2 nice -n 10 cargo build --release 2>&1 | grep -E "^error|^ *-->|Finished" | head -40)
echo "$NAME" > "$H/core/COMMIT"; (cd "$H/core" && sha256sum core_bg.wasm)
