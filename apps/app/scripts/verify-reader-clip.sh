#!/usr/bin/env bash
# Local fixtures only. Does not run prebuild, install apps or contact Apple.
set -eu
cd "$(dirname "$0")/.."
node scripts/test-reader-clip-project.cjs
clip=native/ReaderClip
handoff=modules/reader-clip-handoff/ios
probe=modules/reader-clip-probe/ios
if [ "$(uname -s)" = Darwin ]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  run_swift_test() {
    xcrun swiftc -D DEBUG -parse-as-library "$@" -o "$work/check"
    "$work/check"
  }
  xcrun swiftc -frontend -parse -D DEBUG "$clip"/*.swift "$handoff"/*.swift "$probe"/*.swift
  xcrun swiftc -frontend -parse "$clip"/*.swift "$handoff"/*.swift "$probe"/*.swift
else
  run_swift_test() {
    swift-frontend -interpret -parse-as-library -D DEBUG "$@"
  }
  swift-frontend -parse -D DEBUG "$clip"/*.swift "$handoff"/*.swift "$probe"/*.swift
  swift-frontend -parse "$clip"/*.swift "$handoff"/*.swift "$probe"/*.swift
fi
run_swift_test scripts/reader-clip-invocation-tests.swift "$clip/ReaderClipInvocation.swift" "$clip/ReaderClipKeychainPayload.swift"
run_swift_test scripts/reader-clip-handoff-tests.swift "$handoff/HandoffKeychainLogic.swift"
run_swift_test scripts/reader-clip-import-tests.swift "$clip/ReaderClipInvocation.swift" "$probe/ProbeImport.swift"
