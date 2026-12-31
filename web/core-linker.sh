#!/usr/bin/env bash
# The linker build-core.sh uses. drome-core also carries the entry points the
# iPhone and Android apps call (UniFFI) and rustc exports every one of them,
# which would keep 50 KB of code in the browser's download that nothing there
# can reach. This leaves out those exports, so the linker drops the code.
set -euo pipefail
args=()
while (($#)); do
	if [[ $1 == --export && ${2:-} =~ uniffi|UNIFFI|^ffi_drome|^rust_sqlite_wasm_|^sqlite3_ ]]; then
		shift 2
	else
		args+=("$1")
		shift
	fi
done
host="$(rustc -vV | sed -n 's/^host: //p')"
exec "$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld" "${args[@]}"
