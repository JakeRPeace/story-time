#!/usr/bin/env bash
# Local fixtures only. Does not run prebuild, install apps or contact Apple.
set -eu
cd "$(dirname "$0")/.."
node scripts/test-reader-clip-project.cjs
clip=native/ReaderClip
receiver=modules/reader-clip-probe/ios
if [ "$(uname -s)" = Darwin ]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  run_swift_test() {
    xcrun swiftc -D DEBUG -parse-as-library "$@" -o "$work/check"
    "$work/check"
  }
  xcrun swiftc -frontend -parse -D DEBUG "$clip"/*.swift "$receiver"/*.swift
  xcrun swiftc -frontend -parse "$receiver"/*.swift
else
  run_swift_test() {
    swift-frontend -interpret -parse-as-library -D DEBUG "$@"
  }
  swift-frontend -parse -D DEBUG "$clip"/*.swift "$receiver"/*.swift
  swift-frontend -parse "$receiver"/*.swift
fi
run_swift_test scripts/reader-clip-invocation-tests.swift "$clip/ReaderClipInvocation.swift"
run_swift_test scripts/reader-clip-import-tests.swift "$clip/ReaderClipInvocation.swift" "$receiver/ProbeImport.swift"
