#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/drome-account-platform.XXXXXX")
cleanup() {
  find "$test_dir" -depth -mindepth 1 -delete
  rmdir "$test_dir"
}
trap cleanup EXIT

# Link the production model and storage code against the test platform adapters.
sed '/^import WidgetKit$/d' ios/Drome/AppModel.swift > "$test_dir/AppModel.swift"
sed '/^import Security$/d' ios/Drome/KeychainSessionStore.swift > "$test_dir/KeychainSessionStore.swift"
if [[ $(uname -s) == Linux ]]; then
  awk '/^import Foundation$/ { print; print "import FoundationNetworking"; next }
       { sub(/session\.data\(for: req\)/, "unexpectedNetworkRequest(for: req)"); print }' \
    ios/DromeShared/DromeAPI.swift > "$test_dir/DromeAPI.swift"
else
  cp ios/DromeShared/DromeAPI.swift "$test_dir/DromeAPI.swift"
fi

swiftc -swift-version 5 -warnings-as-errors -parse-as-library \
  ios/Drome/{AccountSession,SyncEngine}.swift \
  ios/DromeShared/{DromeCoreClient,MockDromeCore,Models}.swift \
  tests/ios/AccountPlatformTests.swift "$test_dir/"*.swift \
  -o "$test_dir/${test_dir##*/}"
"$test_dir/${test_dir##*/}"
