#!/usr/bin/env bash
# Builds drome-core for the browser into web/src/core/generated/ (committed, so
# working on the interface needs no Rust). Needs the wasm32-unknown-unknown
# target, clang, and wasm-bindgen CLI 0.2.132:
#   cargo install wasm-bindgen-cli --version 0.2.132 --locked
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd .. && pwd)"
out=src/core/generated
bindgen="${WASM_BINDGEN:-wasm-bindgen}"

# Parts of SQLite that Drome never calls; sqlite-wasm-rs switches them on.
omit=""
for f in FTS5 RTREE SESSION PREUPDATE_HOOK DBPAGE_VTAB DBSTAT_VTAB BYTECODE_VTAB STMTVTAB \
	MATH_FUNCTIONS OFFSET_SQL_FUNC COLUMN_METADATA UNKNOWN_SQL_FUNCTION; do
	omit+=" -USQLITE_ENABLE_$f"
done
export CFLAGS_wasm32_unknown_unknown="$omit -Oz ${CFLAGS_wasm32_unknown_unknown:-}"
# Same bytes wherever it is built.
export RUSTFLAGS="--remap-path-prefix=$root=/drome --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"

(cd bridge && cargo build --release --locked --target wasm32-unknown-unknown)
mkdir -p "$out"
"$bindgen" --target web --no-typescript --remove-name-section --remove-producers-section \
	--out-dir "$out" --out-name core \
	"$root/core/target/wasm32-unknown-unknown/release/drome_web.wasm"
# Only what every supported browser has (Safari 15.4): no newer Wasm features.
npx --no-install wasm-opt -Oz --strip-debug --mvp-features --enable-bulk-memory --enable-mutable-globals \
	--enable-nontrapping-float-to-int --enable-sign-ext --enable-reference-types --enable-multivalue \
	-o "$out/core_bg.wasm" "$out/core_bg.wasm"
ls -l "$out"
echo "compressed: $(gzip -9 -c "$out/core_bg.wasm" | wc -c) bytes"
