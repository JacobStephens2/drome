#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/drome-account-session.XXXXXX")
trap 'rm -rf "$test_dir"' EXIT

swiftc -swift-version 5 -warnings-as-errors -parse-as-library \
  ios/Drome/AccountSession.swift tests/ios/AccountSessionTests.swift \
  -o "$test_dir/account-session-tests"
"$test_dir/account-session-tests"
