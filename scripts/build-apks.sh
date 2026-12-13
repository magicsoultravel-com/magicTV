#!/usr/bin/env bash
# Build both magicTV Android APKs (display + remote), debug by default.
# Usage: scripts/build-apks.sh [debug|release]
set -euo pipefail

cd "$(dirname "$0")/.."
BUILD_TYPE="${1:-debug}"

if ! command -v java >/dev/null 2>&1; then
  echo "error: JDK 17 is required (java not found)" >&2
  exit 1
fi

SDK_ROOT="${ANDROID_HOME:-$HOME/Android/Sdk}"
if [ ! -d "$SDK_ROOT/platforms/android-35" ]; then
  echo "error: Android SDK platform 35 not found under $SDK_ROOT" >&2
  echo "Install with:" >&2
  echo "  sdkmanager --sdk_root=$SDK_ROOT \"platform-tools\" \"platforms;android-35\" \"build-tools;35.0.0\"" >&2
  exit 1
fi
echo "sdk.dir=$SDK_ROOT" > android/local.properties

GRADLE_BIN=""
if [ -x android/gradlew ]; then
  GRADLE_BIN="./gradlew"
elif ls "$HOME"/.gradle/wrapper/dists/gradle-*/**/gradle-*/bin/gradle >/dev/null 2>&1; then
  GRADLE_BIN="$(ls "$HOME"/.gradle/wrapper/dists/gradle-*/**/gradle-*/bin/gradle 2>/dev/null | head -1)"
fi
if [ -z "$GRADLE_BIN" ]; then
  echo "error: no gradle found; run the wrapper task once or install Gradle 8.14+" >&2
  exit 1
fi

cd android
ANDROID_HOME="$SDK_ROOT" "$GRADLE_BIN" :app:assembleDisplay/"$BUILD_TYPE" :app:assembleRemote/"$BUILD_TYPE" --console=plain

echo
echo "Built:"
find app/build/outputs/apk -name "*.apk" -path "*${BUILD_TYPE}*" | sort
