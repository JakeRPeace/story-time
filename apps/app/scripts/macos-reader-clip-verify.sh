#!/usr/bin/env bash
# One-command macOS verification for the Storytime + ReaderClip native pair.
# Usage:
#   bash apps/app/scripts/macos-reader-clip-verify.sh [--build] [--open]
#
# Always runs Swift + Expo plugin checks using Xcode's real Swift toolchain.
# Pass --build to prebuild ios/, run pod install, build Debug for iPhone, and
# verify codesign + entitlements with scripts/verify-reader-clip-signing.py.
# Pass --open to open ios/Storytime.xcworkspace in Xcode afterwards.
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This script must run on macOS with Xcode installed." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$APP_DIR"

DO_BUILD=0
DO_OPEN=0
for arg in "$@"; do
  case "$arg" in
    --build) DO_BUILD=1 ;;
    --open) DO_OPEN=1 ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: bash apps/app/scripts/macos-reader-clip-verify.sh [--build] [--open]" >&2
      exit 2
      ;;
  esac
done

echo "==> 1. Running Swift & Expo config-plugin verification..."
bash scripts/verify-reader-clip.sh
node scripts/test-reader-clip-handoff.mjs

if [ "$DO_BUILD" -eq 1 ]; then
  echo "==> 2. Prebuilding iOS project with EXPO_PUBLIC_READER_CLIP=on..."
  EXPO_NO_DOTENV=1 EXPO_PUBLIC_READER_CLIP=on pnpm exec expo prebuild --platform ios --clean

  echo "==> 3. Installing CocoaPods..."
  (cd ios && pod install)

  echo "==> 4. Building signed Debug device pair (Storytime + ReaderClip)..."
  DERIVED_DIR="$(mktemp -d "${TMPDIR:-/tmp}/storytime-clip-derived.XXXXXX")"
  trap 'rm -rf "$DERIVED_DIR"' EXIT
  xcodebuild \
    -workspace ios/Storytime.xcworkspace \
    -scheme Storytime \
    -configuration Debug \
    -sdk iphoneos \
    -derivedDataPath "$DERIVED_DIR" \
    -allowProvisioningUpdates \
    build

  APP_BUNDLE="$DERIVED_DIR/Build/Products/Debug-iphoneos/Storytime.app"
  echo "==> 5. Verifying signed bundle, embedded ReaderClip, and entitlements..."
  python3 scripts/verify-reader-clip-signing.py "$APP_BUNDLE"
fi

if [ "$DO_OPEN" -eq 1 ]; then
  if [ ! -d ios/Storytime.xcworkspace ]; then
    echo "==> Generating ios/Storytime.xcworkspace before opening Xcode..."
    EXPO_NO_DOTENV=1 EXPO_PUBLIC_READER_CLIP=on pnpm exec expo prebuild --platform ios --clean
    (cd ios && pod install)
  fi
  open ios/Storytime.xcworkspace
fi

echo "Done."
