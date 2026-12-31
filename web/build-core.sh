#!/usr/bin/env bash
# Builds drome-core for the browser into web/src/core/generated/ (committed, so
# working on the interface needs no Rust). Needs the wasm32-unknown-unknown
# target, clang, `npm ci`, and wasm-bindgen CLI 0.2.132:
#   cargo install wasm-bindgen-cli --version 0.2.132 --locked
#
#   ./build-core.sh                build, and note which source it came from
#   OUT=DIR ./build-core.sh        build somewhere else (web-ci does)
#   ./build-core.sh --source       print the fingerprint of the source, and stop
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd .. && pwd)"
out="${OUT:-src/core/generated}"
bindgen="${WASM_BINDGEN:-wasm-bindgen}"

# Everything the core is built from. The compiled file itself differs a little
# between versions of clang, so "is it current?" is asked of the source.
fingerprint() {
	(cd "$root" && LC_ALL=C find core/src core/Cargo.toml web/bridge/src web/bridge/Cargo.toml \
		web/bridge/Cargo.lock web/build-core.sh web/core-linker.sh -type f | LC_ALL=C sort |
		xargs sha256sum | sha256sum | cut -d' ' -f1)
}
if [[ ${1:-} == --source ]]; then
	fingerprint
	exit
fi

# Parts of SQLite that Drome never calls. sqlite-wasm-rs switches the first
# group on; the second is standard. (Not OMIT_ATTACH: VACUUM needs it, and
# starting over must really erase. Not OMIT_ALTERTABLE: a migration may use it.)
flags=""
for f in FTS5 RTREE SESSION PREUPDATE_HOOK DBPAGE_VTAB DBSTAT_VTAB BYTECODE_VTAB STMTVTAB \
	MATH_FUNCTIONS OFFSET_SQL_FUNC COLUMN_METADATA UNKNOWN_SQL_FUNCTION API_ARMOR UNLOCK_NOTIFY; do
	flags+=" -USQLITE_ENABLE_$f"
done
for f in JSON EXPLAIN WAL AUTOVACUUM INCRBLOB UTF16 AUTHORIZATION PROGRESS_CALLBACK TRACE \
	COMPILEOPTION_DIAGS COMPLETE GET_TABLE; do
	flags+=" -DSQLITE_OMIT_$f"
done
export CFLAGS_wasm32_unknown_unknown="$flags -Oz ${CFLAGS_wasm32_unknown_unknown:-}"
export CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER="$PWD/core-linker.sh"
# The same bytes in whatever folder it is built.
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
# What browsers download. Kept as a file because compressors differ between
# machines, and the site's build has to come out the same everywhere. zopfli
# (apt or brew install zopfli) makes it 4% smaller and is as easy to unpack.
if command -v zopfli >/dev/null; then
	zopfli -c "$out/core_bg.wasm" >"$out/core_bg.wasm.gz"
else
	gzip -9 -n -c "$out/core_bg.wasm" >"$out/core_bg.wasm.gz"
fi
fingerprint >"$out/source.sha256"
ls -l "$out"
